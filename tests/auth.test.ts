import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clerkConfigured, tokenMatches } from "@/src/mcp/config";
import { authMode, resetVerifiedTokens, verifyRequestAuth } from "@/src/mcp/auth";
import { ADDRESS_BURST, ClerkBusy } from "@/src/mcp/clerk-budget";

/** Clerk's backend, scripted: which tokens it accepts, and how often it was asked. */
const clerk = vi.hoisted(() => ({
  accepted: new Set<string>(),
  asked: [] as string[],
  down: false,
  cookies: [] as string[],
  toAuthUser: (_token: string): string => "user_1",
}));
vi.mock("@clerk/nextjs/server", () => ({
  clerkClient: async () => ({
    authenticateRequest: async (request: Request) => {
      const token = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      clerk.asked.push(token);
      clerk.cookies.push(request.headers.get("cookie") ?? "");
      // Clerk turns its own outage (a 5xx, 429, network error) into a signed-out state; it throws only on a
      // token it cannot parse.
      if (token.startsWith("unparsable")) throw new TypeError("Cannot read properties of null (reading 'sub')");
      if (clerk.down) return { isAuthenticated: false, reason: "unexpected-error", message: "Clerk unreachable", toAuth: () => null };
      const ok = clerk.accepted.has(token);
      return {
        isAuthenticated: ok,
        reason: "token-invalid",
        message: "",
        toAuth: () => ({ isAuthenticated: ok, tokenType: "oauth_token", clientId: "client_1", scopes: ["profile"], userId: clerk.toAuthUser(token) }),
      };
    },
  }),
}));

/**
 * The endpoint's gate (src/mcp/auth.ts): shared token + Clerk OAuth. These
 * assertions pin the pure pieces the route handler relies on — the JWT
 * signature check needs the issuer's JWKS and is exercised against a
 * deployment, as is the fail-closed behaviour (scripts/smoke.mjs).
 */
describe("tokenMatches", () => {
  const token = "dm_" + "a".repeat(40);

  it("accepts the exact token and nothing else", () => {
    expect(tokenMatches(token, token)).toBe(true);
    expect(tokenMatches(token, token.slice(0, -1) + "b")).toBe(false);
    expect(tokenMatches(token, "")).toBe(false);
    expect(tokenMatches(token, token + "x")).toBe(false);
    expect(tokenMatches(token, token.toUpperCase())).toBe(false);
  });

  it("compares bytes, not characters — a multi-byte token still matches itself", () => {
    const utf8 = "tökén-Ω-" + "ř".repeat(20);
    expect(tokenMatches(utf8, utf8)).toBe(true);
    expect(tokenMatches(utf8, utf8.replace("Ω", "O"))).toBe(false);
  });

  it("never throws on length mismatch (timingSafeEqual would)", () => {
    expect(() => tokenMatches("short", "considerably-longer-value")).not.toThrow();
    expect(tokenMatches("short", "considerably-longer-value")).toBe(false);
  });
});

describe("clerkConfigured", () => {
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
  });

  it("requires BOTH keys — a publishable key alone must not advertise OAuth", () => {
    expect(clerkConfigured()).toBe(false);
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "pk_test_x";
    expect(clerkConfigured()).toBe(false);
    process.env.CLERK_SECRET_KEY = "sk_test_x";
    expect(clerkConfigured()).toBe(true);
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "   ";
    expect(clerkConfigured()).toBe(false);
  });
});

describe("verifyRequestAuth + authMode", () => {
  const shared = "dm_" + "s".repeat(40);

  afterEach(() => {
    delete process.env.MCP_BEARER_TOKEN;
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
  });

  it("accepts the shared token from any supported header", async () => {
    process.env.MCP_BEARER_TOKEN = shared;
    const viaApiKey = new Request("http://localhost/api/mcp", {
      headers: { "x-api-key": shared, authorization: "Bearer unrelated-oauth-junk" },
    });
    const info = await verifyRequestAuth(viaApiKey, "unrelated-oauth-junk");
    expect(info?.clientId).toBe("shared-token");
  });

  it("rejects a wrong shared token without touching the network (Clerk unconfigured)", async () => {
    process.env.MCP_BEARER_TOKEN = shared;
    const bad = new Request("http://localhost/api/mcp", {
      headers: { authorization: `Bearer ${shared}x` },
    });
    expect(await verifyRequestAuth(bad, `${shared}x`)).toBeUndefined();
  });

  it("reports the configured methods", () => {
    expect(authMode()).toBe("open");
    process.env.MCP_BEARER_TOKEN = shared;
    expect(authMode()).toBe("token");
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "pk_test_x";
    process.env.CLERK_SECRET_KEY = "sk_test_x";
    expect(authMode()).toBe("oauth+token");
    delete process.env.MCP_BEARER_TOKEN;
    expect(authMode()).toBe("oauth");
  });
});

describe("verified OAuth tokens are remembered for a minute", () => {
  const oauth = (token: string) => new Request("http://localhost/api/mcp", { headers: { authorization: `Bearer ${token}` } });

  beforeEach(() => {
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "pk_test_x";
    process.env.CLERK_SECRET_KEY = "sk_test_x";
    clerk.accepted = new Set(["oat_good"]);
    clerk.asked = [];
    clerk.cookies = [];
    clerk.down = false;
    clerk.toAuthUser = () => "user_1";
    resetVerifiedTokens();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
  });

  it("asks Clerk once for a token it accepted, and returns the same identity", async () => {
    const first = await verifyRequestAuth(oauth("oat_good"), "oat_good");
    const second = await verifyRequestAuth(oauth("oat_good"), "oat_good");
    expect(first).toMatchObject({ clientId: "client_1", extra: { userId: "user_1" } });
    expect(second).toEqual(first);
    expect(clerk.asked).toEqual(["oat_good"]);
  });

  it("asks again after 60 s — a revoked token stops working within the minute", async () => {
    vi.useFakeTimers();
    await verifyRequestAuth(oauth("oat_good"), "oat_good");
    clerk.accepted.clear();
    vi.advanceTimersByTime(59_000);
    expect(await verifyRequestAuth(oauth("oat_good"), "oat_good")).toBeDefined();
    vi.advanceTimersByTime(2_000);
    expect(await verifyRequestAuth(oauth("oat_good"), "oat_good")).toBeUndefined();
    expect(clerk.asked).toHaveLength(2);
  });

  it("never remembers a rejection, a Clerk failure, or another token", async () => {
    expect(await verifyRequestAuth(oauth("oat_bad"), "oat_bad")).toBeUndefined();
    clerk.accepted.add("oat_bad");
    expect(await verifyRequestAuth(oauth("oat_bad"), "oat_bad")).toBeDefined();

    // Clerk down: the token could not be checked, so ClerkBusy (503); the next request asks again.
    clerk.down = true;
    await expect(verifyRequestAuth(oauth("oat_other"), "oat_other")).rejects.toBeInstanceOf(ClerkBusy);
    clerk.down = false;
    expect(await verifyRequestAuth(oauth("oat_other"), "oat_other")).toBeUndefined();
    expect(clerk.asked).toEqual(["oat_bad", "oat_bad", "oat_other", "oat_other"]);
  });

  it("sends Clerk the token alone, and answers a token Clerk cannot parse with 401, not a pause for everyone", async () => {
    const withCookie = new Request("http://localhost/api/mcp", { headers: { authorization: "Bearer unparsable", cookie: "__session=e30.bnVsbA.AA" } });
    expect(await verifyRequestAuth(withCookie, "unparsable")).toBeUndefined();
    expect(clerk.cookies).toEqual([""]);
    expect(await verifyRequestAuth(oauth("oat_good"), "oat_good")).toBeDefined();
  });

  it("stops asking Clerk for an address whose tokens it rejected too often; valid tokens never count", async () => {
    const from = (token: string, ip: string) =>
      new Request("http://localhost/api/mcp", { headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": ip } });
    clerk.accepted = new Set(Array.from({ length: ADDRESS_BURST + 5 }, (_, i) => `oat_user${i}`));
    // Many users behind one address (claude.ai), each with a valid token: all get in.
    for (let i = 0; i < ADDRESS_BURST + 5; i++) expect(await verifyRequestAuth(from(`oat_user${i}`, "160.79.104.10"), `oat_user${i}`)).toBeDefined();
    // Random tokens from another address: asked until its burst is spent, then not.
    for (let i = 0; i < ADDRESS_BURST; i++) await verifyRequestAuth(from(`oat_random${i}`, "203.0.113.1"), `oat_random${i}`);
    const asked = clerk.asked.length;
    // Refused with ClerkBusy (the route answers 503 and the client keeps its token), not as an invalid token.
    await expect(verifyRequestAuth(from("oat_random_more", "203.0.113.1"), "oat_random_more")).rejects.toBeInstanceOf(ClerkBusy);
    expect(clerk.asked).toHaveLength(asked);
    // The shared address keeps its budget.
    expect(await verifyRequestAuth(from("oat_x", "160.79.104.10"), "oat_x")).toBeUndefined();
    expect(clerk.asked).toHaveLength(asked + 1);
  });

  it("asks Clerk again about a known token once it is past the minute, and forgets it when Clerk rejects it", async () => {
    vi.useFakeTimers();
    const from = (token: string) => new Request("http://localhost/api/mcp", { headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": "203.0.113.30" } });
    clerk.accepted.add("oat_revoked");
    expect(await verifyRequestAuth(from("oat_revoked"), "oat_revoked")).toBeDefined();
    clerk.accepted.delete("oat_revoked");
    vi.advanceTimersByTime(61_000);
    expect(await verifyRequestAuth(from("oat_revoked"), "oat_revoked")).toBeUndefined();
    // Now unknown: spending the address's burst on it ends in ClerkBusy like any random token.
    for (let i = 0; i < ADDRESS_BURST; i++) await verifyRequestAuth(from("oat_revoked"), "oat_revoked");
    await expect(verifyRequestAuth(from("oat_revoked"), "oat_revoked")).rejects.toBeInstanceOf(ClerkBusy);
  });

  it("asks Clerk once for the same token checked by several requests at the same time", async () => {
    clerk.accepted.add("oat_parallel");
    const results = await Promise.all(Array.from({ length: 5 }, () => verifyRequestAuth(oauth("oat_parallel"), "oat_parallel")));
    expect(results.every(Boolean)).toBe(true);
    expect(clerk.asked.filter((t) => t === "oat_parallel")).toHaveLength(1);
  });

  it("does not hold Clerk's own failures against an address it trusts", async () => {
    const from = (token: string) => new Request("http://localhost/api/mcp", { headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": "160.79.104.11" } });
    clerk.toAuthUser = (token: string) => `user_${token}`;
    clerk.accepted = new Set(["oat_a", "oat_b", "oat_c", "oat_good"]);
    for (const token of ["oat_a", "oat_b", "oat_c"]) await verifyRequestAuth(from(token), token);
    clerk.down = true;
    for (let i = 0; i < ADDRESS_BURST + 5; i++) await verifyRequestAuth(from(`oat_during_outage${i}`), `oat_during_outage${i}`).catch(() => undefined);
    clerk.down = false;
    expect(await verifyRequestAuth(from("oat_good"), "oat_good")).toBeDefined();
  });
});
