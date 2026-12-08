import { afterEach, describe, expect, it, vi } from "vitest";
import { argumentsOverBounds, boundedBody, MAX_ARGUMENT_CHARS, MAX_ARGUMENT_ITEMS, MAX_BATCH, MAX_MCP_BODY_BYTES, MAX_VALUES } from "@/src/mcp/body-limit";
import {
  ACCOUNT_BURST,
  ADDRESS_BURST,
  addressKey,
  clientAddress,
  drawForToken,
  HANDSHAKE_BURST,
  HANDSHAKE_SERVER_BURST,
  KNOWN_BURST,
  LOOKUP_BURST,
  LOOKUP_SERVER_BURST,
  mayLetClerkCall,
  mayLookUpAccount,
  trackedAddresses,
  NEW_TOKENS_BURST,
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
    // The fullest zotero_save: 37 fields, 50 authors of 4 fields, 20 tags.
    const fields = Object.fromEntries(Array.from({ length: 34 }, (_, i) => [`field${i}`, "hodnota"]));
    const creators = Array.from({ length: 50 }, () => ({ creatorType: "author", firstName: "Jan", lastName: "Novák", name: "" }));
    const tags = Array.from({ length: 20 }, (_, i) => `tag${i}`);
    expect(argumentsOverBounds(call({ ...fields, abstractNote: "x".repeat(10_000), creators, tags }))).toBeNull();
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

  it("refuses a number JSON reads as Infinity, and a body of more values than any call needs", () => {
    // JSON.stringify writes Infinity as null, so the number goes in as text.
    expect(argumentsOverBounds(call({ limit: 0 }).replace('"limit":0', '"limit":1e999'))?.message).toContain("limit is not a finite number");
    const icons = Array.from({ length: 100 }, () => ({ src: "a", sizes: Array.from({ length: 100 }, () => 0) }));
    const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "x", version: "1", icons } } });
    expect(argumentsOverBounds(initialize)?.message).toContain(`more than ${MAX_VALUES} values`);
    // Ten messages share one count.
    const tenth = Array.from({ length: 10 }, (_, i) => call({ sources: Array.from({ length: 100 }, () => "ns"), tags: Array.from({ length: 100 }, () => "t") }, i));
    expect(argumentsOverBounds(`[${tenth.join(",")}]`)?.message).toContain(`more than ${MAX_VALUES} values`);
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

  /** An unknown token checked with Clerk: drawn, then settled with Clerk's answer. */
  const check = (hash: string, address: string, outcome: { accepted: string } | "rejected" | "failed", now: number) => {
    const draw = drawForToken(hash, address, now);
    if (draw !== "refused") settleToken(hash, address, draw, outcome, now);
    return draw;
  };

  it("lets an address spend its burst of rejected tokens, then one every 2 s", () => {
    const t = 1_000_000;
    for (let i = 0; i < ADDRESS_BURST; i++) expect(check(`bad${i}`, "203.0.113.1", "rejected", t)).toBe("drawn");
    expect(drawForToken("bad-more", "203.0.113.1", t + 1)).toBe("refused");
    expect(drawForToken("other", "203.0.113.2", t + 1)).toBe("drawn");
    expect(drawForToken("bad-later", "203.0.113.1", t + 2_000)).toBe("drawn");
    expect(drawForToken("bad-later2", "203.0.113.1", t + 2_001)).toBe("refused");
  });

  it("gives an address its draw back for an accepted token, while its account's new tokens last", () => {
    const t = 1_500_000;
    // Many users behind claude.ai's few addresses, each with a valid token (past the address's burst).
    for (let i = 0; i < ADDRESS_BURST + 10; i++) expect(check(`user${i}`, "160.79.104.10", { accepted: `user_${i}` }, t)).toBe("drawn");
    // One account minting token after token: after NEW_TOKENS_BURST the address pays for them.
    for (let i = 0; i < NEW_TOKENS_BURST + ADDRESS_BURST; i++) check(`mint${i}`, "203.0.113.70", { accepted: "user_mint" }, t);
    expect(drawForToken("mint-more", "203.0.113.70", t)).toBe("refused");
  });

  it("holds Clerk's own failures against an untrusted address only, and never pauses the others", () => {
    const t = 1_700_000;
    for (let i = 0; i < ADDRESS_BURST; i++) expect(check(`z${i}`, "203.0.113.3", "failed", t)).toBe("drawn");
    expect(drawForToken("z-more", "203.0.113.3", t)).toBe("refused");
    expect(drawForToken("y", "203.0.113.4", t)).toBe("drawn");
    for (const user of ["user_1", "user_2", "user_3"]) check(`${user}-t`, "160.79.104.12", { accepted: user }, t);
    for (let i = 0; i < ADDRESS_BURST + 5; i++) expect(check(`outage${i}`, "160.79.104.12", "failed", t)).toBe("drawn");
  });

  it("checks a known token again on its account's bucket, not the address's", () => {
    const t = 2_000_000;
    check("good", "203.0.113.5", { accepted: "user_a" }, t);
    for (let i = 0; i < ADDRESS_BURST; i++) check(`bad${i}`, "203.0.113.5", "rejected", t);
    expect(drawForToken("bad-more", "203.0.113.5", t)).toBe("refused");
    expect(drawForToken("good", "203.0.113.5", t)).toBe("known");
  });

  it("caps the rechecks of one account's many known tokens", () => {
    const t = 2_200_000;
    // One account with more tokens than the route keeps verified: each recheck draws on the account.
    for (let i = 0; i < ACCOUNT_BURST + 5; i++) check(`many${i}`, `198.51.100.${i}`, { accepted: "user_many" }, t);
    let known = 0;
    for (let i = 0; i < ACCOUNT_BURST + 5; i++) if (drawForToken(`many${i}`, "198.51.100.1", t) === "known") known++;
    expect(known).toBe(ACCOUNT_BURST);
    expect(drawForToken("many0", "198.51.100.1", t + 3_000)).toBe("known");
  });

  it("forgets a known token Clerk now rejects: its next check draws on the address again", () => {
    const t = 2_400_000;
    check("revoked", "203.0.113.8", { accepted: "user_r" }, t);
    expect(drawForToken("revoked", "203.0.113.8", t)).toBe("known");
    settleToken("revoked", "203.0.113.8", "known", "rejected", t);
    expect(drawForToken("revoked", "203.0.113.8", t)).toBe("drawn");
  });

  it("caps unknown tokens on the whole server, whatever the addresses, and refills at 12 a second", () => {
    const t = 3_000_000;
    for (let i = 0; i < SERVER_BURST; i++) expect(drawForToken(`t${i}`, `198.51.${i >> 8}.${i & 255}`, t)).toBe("drawn");
    expect(drawForToken("t-more", "192.0.2.1", t)).toBe("refused");
    expect(drawForToken("t-soon", "192.0.2.1", t + 50)).toBe("refused");
    expect(drawForToken("t-later", "192.0.2.1", t + 84)).toBe("drawn");
  });

  it("lets the web look an account up 10 times, then one every 6 s; the server 20 times, then 2 a second", () => {
    const t = 3_200_000;
    for (let i = 0; i < LOOKUP_BURST; i++) expect(mayLookUpAccount("user_loop", t)).toBe(true);
    expect(mayLookUpAccount("user_loop", t)).toBe(false);
    expect(mayLookUpAccount("user_loop", t + 6_000)).toBe(true);
    for (let i = 0; i < LOOKUP_SERVER_BURST; i++) mayLookUpAccount(`user_${i}`, t + 6_000);
    expect(mayLookUpAccount("user_other", t + 6_000)).toBe(false);
    expect(mayLookUpAccount("user_other", t + 6_500)).toBe(true);
  });

  it("keeps team asks off the admin checks, and a proven admin's checks off the server bucket", () => {
    const t = 3_300_000;
    for (let i = 0; i < LOOKUP_SERVER_BURST; i++) mayLookUpAccount(`user_team${i}`, t, { team: true });
    expect(mayLookUpAccount("user_team_more", t, { team: true })).toBe(false);
    expect(mayLookUpAccount("user_admin_check", t)).toBe(true);
    for (let i = 0; i < LOOKUP_SERVER_BURST; i++) mayLookUpAccount(`user_noise${i}`, t);
    expect(mayLookUpAccount("user_new_admin", t)).toBe(false);
    expect(mayLookUpAccount("user_proven", t, { provenAdmin: true })).toBe(true);
  });

  it("stays under the instance's 1 000 calls in any 10 s, bursts included", () => {
    // Every bucket that lets a request call Clerk: its burst plus 10 s of refill.
    const window =
      SERVER_BURST + 120 + TRUSTED_BURST + 100 + KNOWN_BURST + 150 + HANDSHAKE_SERVER_BURST + 50 + 2 * (LOOKUP_SERVER_BURST + 20);
    expect(window).toBeLessThanOrEqual(800);
  });

  it("stores no bucket for a refused draw: a flood of refused addresses leaves the drained ones as they are", () => {
    const t = 3_400_000;
    // One address spends its own bucket…
    for (let i = 0; i < ADDRESS_BURST; i++) drawForToken(`a${i}`, "198.51.100.7", t);
    expect(drawForToken("a-more", "198.51.100.7", t)).toBe("refused");
    // …fresh addresses the server's…
    for (let i = 0; i < SERVER_BURST - ADDRESS_BURST; i++) drawForToken(`s${i}`, `203.0.113.${i}`, t);
    const stored = trackedAddresses();
    // …and 12 000 more addresses, all refused, store nothing: the drained address is not handed back full.
    for (let i = 0; i < 12_000; i++) expect(drawForToken(`flood${i}`, `2001:db8:0:${i.toString(16)}::1`, t)).toBe("refused");
    expect(trackedAddresses()).toBe(stored);
    expect(drawForToken("a-again", "198.51.100.7", t + 100)).toBe("refused");
  });

  it("keeps a reserve for an address trusted by three accounts, which unknown addresses cannot spend", () => {
    const t = 3_500_000;
    for (const user of ["user_1", "user_2", "user_3"]) check(`${user}-token`, "160.79.104.10", { accepted: user }, t);
    // Random tokens from many fresh addresses spend the open bucket…
    for (let i = 0; i < SERVER_BURST; i++) drawForToken(`r${i}`, `198.51.${i >> 8}.${i & 255}`, t);
    expect(drawForToken("r-more", "192.0.2.1", t)).toBe("refused");
    // …while a new user's first token from the trusted address still reaches Clerk.
    expect(drawForToken("new-user", "160.79.104.10", t)).toBe("drawn");
    for (let i = 0; i < TRUSTED_BURST - 1; i++) check(`new${i}`, "160.79.104.10", { accepted: `user_new${i}` }, t);
    expect(drawForToken("one-too-many", "160.79.104.10", t)).toBe("refused");
  });

  it("does not trust an address on one account's word, and an account vouches for 3 addresses at most", () => {
    const t = 3_700_000;
    // One free account's tokens from one address leave it an open address.
    for (let i = 0; i < 5; i++) check(`solo${i}`, "203.0.113.40", { accepted: "user_solo" }, t);
    // Three accounts make addresses trusted, but each counts for its first 3 addresses only.
    for (const address of ["203.0.113.41", "203.0.113.42", "203.0.113.43", "203.0.113.44"])
      for (const user of ["user_x", "user_y", "user_z"]) check(`${user}@${address}`, address, { accepted: user }, t);
    // With the open bucket spent, only the trusted addresses reach Clerk.
    for (let i = 0; i < SERVER_BURST; i++) drawForToken(`r${i}`, `198.51.${i >> 8}.${i & 255}`, t);
    expect(drawForToken("from-solo", "203.0.113.40", t)).toBe("refused");
    expect(drawForToken("from-43", "203.0.113.43", t)).toBe("drawn");
    expect(drawForToken("from-44", "203.0.113.44", t)).toBe("refused");
  });

  it("counts an IPv6 /64 as one address, and a /48 for handshakes", () => {
    expect(addressKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressKey("2001:db8:1:2:aaaa::1", 3)).toBe("2001:db8:1::/48");
    expect(addressKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
    const t = 4_000_000;
    for (let i = 0; i < ADDRESS_BURST; i++) check(`v6-${i}`, `2001:db8:1:2::${i.toString(16)}`, "rejected", t);
    expect(drawForToken("v6-more", "2001:db8:1:2:ffff::9", t)).toBe("refused");
  });

  it("lets an address through a handshake or refresh 5 times, then one every 10 s; the server 100, then 5 a second", () => {
    const t = 4_500_000;
    for (let i = 0; i < HANDSHAKE_BURST; i++) expect(mayLetClerkCall("203.0.113.20", t)).toBe(true);
    expect(mayLetClerkCall("203.0.113.20", t)).toBe(false);
    // Rotating through a /48 is one address.
    for (let i = 0; i < HANDSHAKE_BURST; i++) mayLetClerkCall(`2001:db8:5:${i}::1`, t);
    expect(mayLetClerkCall("2001:db8:5:ff::1", t)).toBe(false);
    expect(mayLetClerkCall("203.0.113.20", t + 10_000)).toBe(true);
    for (let i = 0; i < HANDSHAKE_SERVER_BURST; i++) mayLetClerkCall(`198.51.${i >> 4}.${i & 15}`, t + 10_000);
    expect(mayLetClerkCall("192.0.2.200", t + 10_000)).toBe(false);
    expect(mayLetClerkCall("192.0.2.200", t + 10_200)).toBe(true);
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
