import { afterEach, describe, expect, it, vi } from "vitest";
import { argumentsOverBounds, boundedBody, MAX_ARGUMENT_CHARS, MAX_ARGUMENT_ITEMS, MAX_BATCH, MAX_MCP_BODY_BYTES } from "@/src/mcp/body-limit";
import {
  ADDRESS_BURST,
  addressKey,
  clientAddress,
  drawForToken,
  forgetToken,
  HANDSHAKE_BURST,
  mayLetClerkCall,
  resetClerkBudget,
  SERVER_BURST,
  settleToken,
  TRUSTED_BURST,
  warnSparingly,
} from "@/src/mcp/clerk-budget";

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
    expect(argumentsOverBounds(call({ applies_provision: `1${" ".repeat(MAX_ARGUMENT_CHARS)}x` }))?.message).toContain("applies_provision is 10002 characters long");
    expect(argumentsOverBounds(call({ creators: [{ name: "x".repeat(MAX_ARGUMENT_CHARS + 1) }] }))?.message).toContain("creators[0].name");
  });

  it("checks every message of a batch, and the batch's length", () => {
    const batch = `[${call({ q: "a" }, 1)},${call({ q: "b".repeat(MAX_ARGUMENT_CHARS + 1) }, 2)}]`;
    expect(argumentsOverBounds(batch)).toMatchObject({ id: null });
    expect(argumentsOverBounds(`[${Array.from({ length: MAX_BATCH + 1 }, (_, i) => call({ q: "a" }, i)).join(",")}]`)?.message).toContain(`a batch of ${MAX_BATCH + 1} messages`);
    expect(argumentsOverBounds(`[${Array.from({ length: MAX_BATCH }, (_, i) => call({ q: "a" }, i)).join(",")}]`)).toBeNull();
    expect(argumentsOverBounds("not json")).toBeNull();
  });

  it("checks the envelope of every method too: the SDK validates it with zod as well", () => {
    const icons = Array.from({ length: 5_000 }, () => 1);
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1", icons } } };
    expect(argumentsOverBounds(JSON.stringify(init))).toEqual({ id: 1, message: "Invalid params: params.clientInfo.icons has 5000 items (at most 100)." });
    const meta = { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/clientInfo": { icons } } } };
    expect(argumentsOverBounds(JSON.stringify(meta))?.message).toContain('params._meta.io.modelcontextprotocol/clientInfo.icons has 5000 items');
    const note = { jsonrpc: "2.0", method: "notifications/initialized", params: { x: "y".repeat(MAX_ARGUMENT_CHARS + 1) } };
    expect(argumentsOverBounds(JSON.stringify(note))?.message).toContain("params.x is 10001 characters long");
    const reply = { jsonrpc: "2.0", id: 3, result: { list: icons } };
    expect(argumentsOverBounds(JSON.stringify(reply))?.message).toContain("result.list has 5000 items");
  });

  it("counts an object's keys as it counts an array's items", () => {
    const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 1]));
    expect(argumentsOverBounds(call({ filters: keys(MAX_ARGUMENT_ITEMS) }))).toBeNull();
    expect(argumentsOverBounds(call({ filters: keys(MAX_ARGUMENT_ITEMS + 1) }))?.message).toContain(`filters has ${MAX_ARGUMENT_ITEMS + 1} keys`);
    // An envelope record (the SDK's zod issues one error per bad key) is counted too.
    const envelope = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: keys(5_000) } });
    expect(argumentsOverBounds(envelope)?.message).toContain("keys");
  });

  it("measures a text after trimming, as the schemas do, and refuses deep nesting", () => {
    expect(argumentsOverBounds(call({ abstractNote: ` ${"x".repeat(MAX_ARGUMENT_CHARS)}\n` }))).toBeNull();
    let deep: unknown = 1;
    for (let i = 0; i < 20; i++) deep = [deep];
    expect(argumentsOverBounds(call({ deep }))?.message).toContain("nested more than");
  });
});

describe("Clerk budget", () => {
  afterEach(() => {
    resetClerkBudget();
    vi.restoreAllMocks();
  });

  it("lets an address spend its burst of rejected tokens, then one every 2 s", () => {
    const t = 1_000_000;
    for (let i = 0; i < ADDRESS_BURST; i++) {
      expect(drawForToken(`bad${i}`, "203.0.113.1", t)).toBe("drawn");
      settleToken(`bad${i}`, "203.0.113.1", "rejected", t);
    }
    expect(drawForToken("bad-more", "203.0.113.1", t + 1)).toBe("refused");
    expect(drawForToken("other", "203.0.113.2", t + 1)).toBe("drawn");
    expect(drawForToken("bad-later", "203.0.113.1", t + 2_000)).toBe("drawn");
    expect(drawForToken("bad-later2", "203.0.113.1", t + 2_001)).toBe("refused");
  });

  it("gives an address its draw back for an accepted token or Clerk's own failure", () => {
    const t = 1_500_000;
    // Many users behind claude.ai's few addresses, each with a valid token.
    for (let i = 0; i < ADDRESS_BURST * 3; i++) {
      expect(drawForToken(`user${i}`, "160.79.104.10", t)).toBe("drawn");
      settleToken(`user${i}`, "160.79.104.10", i % 2 ? "accepted" : "failed", t);
    }
  });

  it("checks a token accepted in the last day without drawing on any bucket", () => {
    const t = 2_000_000;
    expect(drawForToken("good", "203.0.113.5", t)).toBe("drawn");
    settleToken("good", "203.0.113.5", "accepted", t);
    for (let i = 0; i < ADDRESS_BURST; i++) {
      drawForToken(`bad${i}`, "203.0.113.5", t);
      settleToken(`bad${i}`, "203.0.113.5", "rejected", t);
    }
    expect(drawForToken("bad-more", "203.0.113.5", t)).toBe("refused");
    expect(drawForToken("good", "203.0.113.5", t)).toBe("known");
  });

  it("caps unknown tokens on the whole server, whatever the addresses, and refills at 20 a second", () => {
    const t = 3_000_000;
    for (let i = 0; i < SERVER_BURST; i++) expect(drawForToken(`t${i}`, `198.51.${i >> 8}.${i & 255}`, t)).toBe("drawn");
    expect(drawForToken("t-more", "192.0.2.1", t)).toBe("refused");
    expect(drawForToken("t-later", "192.0.2.1", t + 50)).toBe("drawn");
  });

  it("keeps a reserve for addresses Clerk accepted a token from, which unknown addresses cannot spend", () => {
    const t = 3_500_000;
    expect(drawForToken("claude", "160.79.104.10", t)).toBe("drawn");
    settleToken("claude", "160.79.104.10", "accepted", t);
    // Random tokens from many fresh addresses spend the open bucket…
    for (let i = 0; i < SERVER_BURST; i++) drawForToken(`r${i}`, `198.51.${i >> 8}.${i & 255}`, t);
    expect(drawForToken("r-more", "192.0.2.1", t)).toBe("refused");
    // …while a new user's first token from an address that proved itself still reaches Clerk.
    expect(drawForToken("new-user", "160.79.104.10", t)).toBe("drawn");
    for (let i = 0; i < TRUSTED_BURST - 1; i++) {
      drawForToken(`new${i}`, `160.79.104.10`, t);
      settleToken(`new${i}`, "160.79.104.10", "accepted", t);
    }
    expect(drawForToken("one-too-many", "160.79.104.10", t)).toBe("refused");
  });

  it("forgets a known token Clerk now rejects: its next check draws again", () => {
    const t = 3_700_000;
    drawForToken("revoked", "203.0.113.8", t);
    settleToken("revoked", "203.0.113.8", "accepted", t);
    expect(drawForToken("revoked", "203.0.113.8", t)).toBe("known");
    forgetToken("revoked");
    expect(drawForToken("revoked", "203.0.113.8", t)).toBe("drawn");
  });

  it("lets an address through a handshake or refresh 5 times, then one every 10 s; the server 50 times", () => {
    const t = 3_900_000;
    for (let i = 0; i < HANDSHAKE_BURST; i++) expect(mayLetClerkCall("203.0.113.20", t)).toBe(true);
    expect(mayLetClerkCall("203.0.113.20", t)).toBe(false);
    expect(mayLetClerkCall("203.0.113.20", t + 10_000)).toBe(true);
    // The server's 50 refilled meanwhile (one a second): 49 more addresses spend them.
    for (let i = 0; i < 49; i++) expect(mayLetClerkCall(`198.51.100.${i}`, t + 10_000)).toBe(true);
    expect(mayLetClerkCall("192.0.2.200", t + 10_000)).toBe(false);
  });

  it("counts an IPv6 /64 as one address", () => {
    expect(addressKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
    const t = 4_000_000;
    for (let i = 0; i < ADDRESS_BURST; i++) {
      drawForToken(`v6-${i}`, `2001:db8:1:2::${i.toString(16)}`, t);
      settleToken(`v6-${i}`, `2001:db8:1:2::${i.toString(16)}`, "rejected", t);
    }
    expect(drawForToken("v6-more", "2001:db8:1:2:ffff::9", t)).toBe("refused");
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
