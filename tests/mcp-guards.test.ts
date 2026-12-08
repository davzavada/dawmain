import { afterEach, describe, expect, it, vi } from "vitest";
import { argumentsOverBounds, boundedBody, MAX_ARGUMENT_CHARS, MAX_ARGUMENT_ITEMS, MAX_MCP_BODY_BYTES } from "@/src/mcp/body-limit";
import { CLIENT_LIMIT, clientAddress, mayAskClerk, noteRejected, resetClerkBudget, SERVER_LIMIT, warnSparingly } from "@/src/mcp/clerk-budget";

const call = (args: unknown, id: unknown = 7) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "caselaw_search", arguments: args } });

function post(body: BodyInit, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/mcp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body, duplex: "half" } as RequestInit);
}

/** A body that streams in chunks and declares no length. */
function chunked(total: number, chunk = 64 * 1024): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= total) return controller.close();
      const size = Math.min(chunk, total - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(0x20));
    },
  });
}

describe("boundedBody", () => {
  it("passes an ordinary call through with its body intact", async () => {
    const body = call({ query: "náhrada škody", sources: ["ns", "us"] });
    const out = await boundedBody(post(body));
    expect(out).toBeInstanceOf(Request);
    expect(await (out as Request).text()).toBe(body);
  });

  it("passes a request without a body as it is", async () => {
    const get = new Request("http://localhost/api/mcp", { method: "GET" });
    expect(await boundedBody(get)).toBe(get);
  });

  it("refuses a body over the bound by its Content-Length, without reading it", async () => {
    const out = await boundedBody(post("{}", { "content-length": String(MAX_MCP_BODY_BYTES + 1) }));
    expect(out).toBeInstanceOf(Response);
    expect((out as Response).status).toBe(413);
  });

  it("refuses a chunked body once it grows over the bound", async () => {
    const out = await boundedBody(post(chunked(MAX_MCP_BODY_BYTES * 4)));
    expect((out as Response).status).toBe(413);
  });

  it("answers a call with a huge array with a JSON-RPC error naming the argument", async () => {
    const out = (await boundedBody(post(call({ sources: Array.from({ length: 5_000 }, (_, i) => i) })))) as Response;
    expect(out.status).toBe(400);
    const body = (await out.json()) as { id: unknown; error: { code: number; message: string } };
    expect(body.id).toBe(7);
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toContain("sources has 5000 items");
  });
});

describe("argumentsOverBounds", () => {
  it("lets through the largest arguments a tool takes", () => {
    expect(argumentsOverBounds(call({ abstractNote: "x".repeat(10_000), creators: Array.from({ length: 50 }, () => ({ name: "Soud" })) }))).toBeNull();
    expect(argumentsOverBounds(call({ list: Array.from({ length: MAX_ARGUMENT_ITEMS }, () => 1) }))).toBeNull();
  });

  it("finds an array or a text over the bounds, nested too", () => {
    expect(argumentsOverBounds(call({ a: Array.from({ length: MAX_ARGUMENT_ITEMS + 1 }, () => 1) }))?.message).toContain("a has 101 items");
    expect(argumentsOverBounds(call({ applies_provision: " ".repeat(MAX_ARGUMENT_CHARS + 1) }))?.message).toContain("applies_provision is 10001 characters long");
    expect(argumentsOverBounds(call({ creators: [{ name: "x".repeat(MAX_ARGUMENT_CHARS + 1) }] }))?.message).toContain("creators[0].name");
  });

  it("checks every call of a batch and leaves other methods and non-JSON alone", () => {
    const batch = `[${call({ q: "a" }, 1)},${call({ q: "b".repeat(MAX_ARGUMENT_CHARS + 1) }, 2)}]`;
    expect(argumentsOverBounds(batch)).toMatchObject({ id: null });
    expect(argumentsOverBounds(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { x: "y".repeat(MAX_ARGUMENT_CHARS + 1) } }))).toBeNull();
    expect(argumentsOverBounds("not json")).toBeNull();
  });
});

describe("Clerk budget", () => {
  afterEach(() => {
    resetClerkBudget();
    vi.restoreAllMocks();
  });

  it("refuses a client whose tokens Clerk rejected too often, until the minute is over", () => {
    const t = 1_000_000;
    for (let i = 0; i < CLIENT_LIMIT; i++) {
      expect(mayAskClerk("203.0.113.1", t)).toBe(true);
      noteRejected("203.0.113.1", t);
    }
    expect(mayAskClerk("203.0.113.1", t + 1)).toBe(false);
    expect(mayAskClerk("203.0.113.2", t + 1)).toBe(true);
    expect(mayAskClerk("203.0.113.1", t + 60_000)).toBe(true);
  });

  it("does not count accepted tokens against an address (claude.ai calls from a few shared ones)", () => {
    const t = 1_500_000;
    for (let i = 0; i < CLIENT_LIMIT * 3; i++) expect(mayAskClerk("160.79.104.10", t)).toBe(true);
  });

  it("caps the whole server over 10 s, whatever the addresses", () => {
    const t = 2_000_000;
    for (let i = 0; i < SERVER_LIMIT; i++) expect(mayAskClerk(`198.51.100.${i}`, t)).toBe(true);
    expect(mayAskClerk("192.0.2.1", t + 1)).toBe(false);
    expect(mayAskClerk("192.0.2.1", t + 10_000)).toBe(true);
  });

  it("reads the client address from Cloudflare's header, else the first forwarded hop", () => {
    const req = (headers: Record<string, string>) => new Request("http://localhost/api/mcp", { headers });
    expect(clientAddress(req({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "10.0.0.1" }))).toBe("203.0.113.9");
    expect(clientAddress(req({ "x-forwarded-for": "198.51.100.4, 10.0.0.1" }))).toBe("198.51.100.4");
    expect(clientAddress(req({}))).toBe("unknown");
  });

  it("writes a warning at most once per 10 s and counts the ones left out", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warnSparingly("bad token", 50_000);
    warnSparingly("bad token", 51_000);
    warnSparingly("bad token", 52_000);
    warnSparingly("bad token", 61_000);
    expect(warn.mock.calls.map((c) => c[0])).toEqual(["bad token", "bad token (2 similar warnings left out since the last one)"]);
  });
});
