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
 * The most items one array of a tool's arguments may hold, and the longest
 * text one argument may be. The SDK validates arguments before any tool
 * runs and builds one error per bad item: an array of 120 000 numbers made
 * it allocate 147 MB and spend half a second on one request (measured,
 * zod 4.6). No tool takes more than 50 items in a list, and the longest text
 * is zotero_save's abstract (SAVE_LONG_FIELDS in src/mcp/tools/zotero.ts).
 */
export const MAX_ARGUMENT_ITEMS = 100;
export const MAX_ARGUMENT_CHARS = 10_000;

/** The first argument of a tools/call over the bounds, as "sources has 5000 items", or null. Pure. */
function oversized(value: unknown, path: string, depth = 0): string | null {
  if (typeof value === "string") return value.length > MAX_ARGUMENT_CHARS ? `${path} is ${value.length} characters long (at most ${MAX_ARGUMENT_CHARS})` : null;
  if (depth > 8 || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    if (value.length > MAX_ARGUMENT_ITEMS) return `${path} has ${value.length} items (at most ${MAX_ARGUMENT_ITEMS})`;
    for (let i = 0; i < value.length; i++) {
      const found = oversized(value[i], `${path}[${i}]`, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const [key, item] of Object.entries(value)) {
    const found = oversized(item, path ? `${path}.${key}` : key, depth + 1);
    if (found) return found;
  }
  return null;
}

/** The JSON-RPC error for a body whose tools/call arguments are over the bounds, or null (also for a body that is not JSON: the transport answers that). Pure. */
export function argumentsOverBounds(body: string): { id: unknown; message: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!message || typeof message !== "object") continue;
    const { method, params, id } = message as { method?: unknown; params?: { arguments?: unknown }; id?: unknown };
    if (method !== "tools/call") continue;
    const found = oversized(params?.arguments, "");
    if (found) return { id: Array.isArray(parsed) ? null : (id ?? null), message: `Invalid arguments: ${found}.` };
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
