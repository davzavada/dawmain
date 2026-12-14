/**
 * The largest MCP request body read. A tools/call is a few kB (the longest
 * text a tool takes is the abstract zotero_save stores, 10 000 characters);
 * 256 KiB leaves room for any batch a client sends. The route reads the body before
 * authentication (src/mcp/legacy-tools.ts) and the SDK's validation then
 * holds the whole parsed message in memory, so without a bound one
 * anonymous request of hundreds of MB stopped the server (the 12/2026
 * security review).
 */
export const MAX_MCP_BODY_BYTES = 256 * 1024;

/**
 * The most items one array of a message may hold, and the longest text one
 * value may be. The SDK validates every message with zod before anything
 * runs — a tool's arguments, and the envelope of every method too
 * (initialize's clientInfo, the _meta of any request) — and builds one error
 * per bad item: an array of 120 000 numbers made it allocate 147 MB and
 * spend half a second on one request (measured, zod 4.6), in clientInfo.icons
 * 236 MB and 3.6 s; a record of 28 000 keys (capabilities.experimental)
 * 193 MB. No tool takes more than 50 items in a list or 37 arguments, and
 * the longest text is zotero_save's abstract (SAVE_LONG_FIELDS in
 * src/mcp/tools/zotero.ts; measured after trimming, as its schema does).
 */
export const MAX_ARGUMENT_ITEMS = 100;
export const MAX_ARGUMENT_CHARS = 10_000;
/**
 * Messages in one batch. The protocol dropped batches in 2025-06; the
 * clients that still send them send a few, and each message is a whole
 * request's work (a tools/list answer is 90 kB).
 */
export const MAX_BATCH = 10;

/** How deep the walk goes; a value nested deeper is refused (no tool takes more than a few levels). */
const MAX_DEPTH = 12;
/**
 * Values in the whole body, every message of a batch together. The bounds
 * above are per array or object, so two levels of them still allowed 10 000
 * values a message: 100 icons of 100 wrong sizes made the SDK answer
 * initialize with a 2.7 MB error, a batch of ten 27 MB. The largest
 * zotero_save call (37 fields, 50 authors of 4, 20 tags) holds about 330.
 */
export const MAX_VALUES = 2_000;

/** The first value over the bounds, as "arguments.sources has 5000 items", or null; `budget` counts the values seen. Pure. */
function oversized(value: unknown, path: string, budget: { left: number }, depth = 0): string | null {
  if (--budget.left < 0) return `the request holds more than ${MAX_VALUES} values`;
  // JSON.parse reads 1e999 as Infinity, which no schema takes: every such number failed each branch of the
  // SDK's JSON-value union, and a 241 kB initialize came back as an 88 MB error (+660 MB of memory).
  if (typeof value === "number") return Number.isFinite(value) ? null : `${path || "a value"} is not a finite number`;
  if (typeof value === "string") {
    if (value.length <= MAX_ARGUMENT_CHARS) return null;
    const length = value.trim().length;
    return length > MAX_ARGUMENT_CHARS ? `${path} is ${length} characters long (at most ${MAX_ARGUMENT_CHARS})` : null;
  }
  if (value === null || typeof value !== "object") return null;
  if (depth > MAX_DEPTH) return `${path} is nested more than ${MAX_DEPTH} levels deep`;
  // An object's keys count like an array's items: the SDK validates a record key by key, one error each.
  if (!Array.isArray(value)) {
    const keys = Object.keys(value).length;
    if (keys > MAX_ARGUMENT_ITEMS) return `${path || "the message"} has ${keys} keys (at most ${MAX_ARGUMENT_ITEMS})`;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ARGUMENT_ITEMS) return `${path} has ${value.length} items (at most ${MAX_ARGUMENT_ITEMS})`;
    for (let i = 0; i < value.length; i++) {
      const found = oversized(value[i], `${path}[${i}]`, budget, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const [key, item] of Object.entries(value)) {
    const found = oversized(item, path ? `${path}.${key}` : key, budget, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * The JSON-RPC error for a body with a value over the bounds anywhere in a
 * message — params of any method or notification, a client's result or
 * error — or null (also for a body that is not JSON: the transport answers
 * that). Pure.
 */
export function argumentsOverBounds(body: string): { id: unknown; message: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const batch = Array.isArray(parsed);
  if (batch && (parsed as unknown[]).length > MAX_BATCH) {
    return { id: null, message: `Invalid request: a batch of ${(parsed as unknown[]).length} messages (at most ${MAX_BATCH}).` };
  }
  const budget = { left: MAX_VALUES };
  for (const message of batch ? (parsed as unknown[]) : [parsed]) {
    if (!message || typeof message !== "object") continue;
    const { id, ...rest } = message as Record<string, unknown>;
    // A tool's arguments are named as the tool knows them ("sources"), everything else by its place in the
    // message; the arguments are walked twice, so the first walk keeps a count of its own.
    const args = (rest.params as { arguments?: unknown } | undefined)?.arguments;
    const found =
      (rest.method === "tools/call" ? oversized(args, "", { left: MAX_VALUES }) : null) ??
      oversized(rest, "", budget) ??
      (typeof id === "string" && id.length > 200 ? "id is longer than 200 characters" : null);
    if (found) return { id: batch || typeof id === "string" && id.length > 200 ? null : (id ?? null), message: `Invalid params: ${found}.` };
  }
  return null;
}

function tooLarge(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: `Request body over ${MAX_MCP_BODY_BYTES} bytes.` }, id: null }),
    { status: 413, headers: { "content-type": "application/json" } },
  );
}

/**
 * The request with its body read into memory; a 413 when the body is over
 * `max` — by its Content-Length, or counted while it streams in (a chunked
 * body declares none) — and a 400 when a tool call's arguments are over the
 * bounds above. Requests without a body pass as they are.
 */
export async function boundedBody(request: Request, max = MAX_MCP_BODY_BYTES): Promise<Request | Response> {
  if (!request.body) return request;
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) {
    await request.body.cancel().catch(() => {});
    return tooLarge();
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  const over = argumentsOverBounds(text);
  if (over) {
    return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32602, message: over.message }, id: over.id }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  return new Request(request.url, { method: request.method, headers: request.headers, body: text, signal: request.signal });
}
