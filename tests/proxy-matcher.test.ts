import { describe, expect, it, vi } from "vitest";
import { NextRequest, type NextFetchEvent } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { asksForRefresh, config } from "@/proxy";
import nextConfig from "@/next.config";

/**
 * proxy.ts runs Clerk only where auth() is needed. /api/status stays out:
 * it is static and the CDN serves it, which a proxy in front would turn into
 * a function call per badge request. /api/mcp stays out: it verifies its
 * OAuth tokens itself, under a budget, and Clerk's proxy would verify every
 * machine token it is sent once more. Cron and webhooks never read auth().
 */

const runs = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig, url });

describe("proxy matcher", () => {
  it("skips the public source status, the MCP endpoint, cron and webhooks", () => {
    for (const url of ["/api/status", "/api/status/", "/api/mcp", "/api/mcp/", "/api/cron/files", "/api/webhooks/clerk"]) {
      expect(runs(url), url).toBe(false);
    }
  });

  it("still covers every other API route and the admin pages", () => {
    for (const url of [
      "/api/mcpx",
      "/api/files/summary",
      "/api/zotero/status",
      "/api/statusx",
      "/api/operator",
      "/sprava",
      "/sprava/system",
    ]) {
      expect(runs(url), url).toBe(true);
    }
  });

  it("leaves the static pages alone, and Clerk's proxy path (this deployment has none)", () => {
    expect(runs("/")).toBe(false);
    expect(runs("/vlastni-zdroje")).toBe(false);
    expect(runs("/__clerk/v1/client")).toBe(false);
  });
});

describe("proxy with Clerk configured", () => {
  it("refuses any Authorization header on the cookie routes before Clerk is asked", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "pk_test_Y2xlcmsuZXhhbXBsZS5jb20k");
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_placeholder");
    const fetchSpy = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const { default: proxy } = await import("@/proxy");
      // Clerk reads a value without a scheme as the token too, and a JWT with an unknown key id makes it fetch its keys.
      const jwt = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "at+jwt", kid: "ins_random" })).toString("base64url")}.e30.c2ln`;
      for (const value of ["Bearer oat_random", "oat_random", "ak_random", "Bearer mt_random", `Bearer ${jwt}`, jwt, "Basic dXNlcjpwYXNz"]) {
        for (const path of ["/api/files/summary", "/api/zotero/status", "/sprava"]) {
          const request = new NextRequest(`https://dawmain.example${path}`, { headers: { authorization: value } });
          const response = (await proxy(request, {} as NextFetchEvent)) as Response;
          expect(response.status, `${path} ${value}`).toBe(401);
        }
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("refuses a Clerk handshake on an API route, and lets the admin pages have one only within a budget per address", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "pk_test_Y2xlcmsuZXhhbXBsZS5jb20k");
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_placeholder");
    const fetchSpy = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const { default: proxy } = await import("@/proxy");
      const budget = await import("@/src/mcp/clerk-budget");
      const ask = async (path: string, init: { cookie?: string; ip?: string } = {}) =>
        (await proxy(
          new NextRequest(`https://dawmain.example${path}`, {
            headers: { "cf-connecting-ip": init.ip ?? "203.0.113.60", ...(init.cookie ? { cookie: init.cookie } : {}) },
          }),
          {} as NextFetchEvent,
        )) as Response;
      expect((await ask("/api/files/summary?__clerk_handshake_nonce=abc")).status).toBe(400);
      expect((await ask("/api/zotero/status?__clerk_handshake=eyJ")).status).toBe(400);
      expect((await ask("/api/files/summary", { cookie: "__clerk_handshake_nonce=abc" })).status).toBe(400);
      // An address that spent its handshakes gets 429 on the admin pages before Clerk is asked.
      for (let i = 0; i < budget.HANDSHAKE_BURST; i++) budget.mayLetClerkCall("203.0.113.61");
      const refused = await ask("/sprava?__clerk_handshake_nonce=abc", { ip: "203.0.113.61" });
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("10");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("asksForRefresh", () => {
  const jwt = (payload: object) => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.c2ln`;
  const request = (cookie: string, method = "GET") => new NextRequest("https://dawmain.example/sprava", { method, headers: { cookie } });
  const now = 1_800_000_000_000;

  it("is a GET with a __refresh cookie and an expired session token", () => {
    expect(asksForRefresh(request(`__refresh_abc=r; __session=${jwt({ exp: now / 1000 - 5, sid: "sess_1" })}`), now)).toBe(true);
    expect(asksForRefresh(request(`__refresh_abc=r; __session_xyz=${jwt({ exp: now / 1000 - 5 })}`), now)).toBe(true);
  });

  it("is not a fresh session token, a request without __refresh, a POST, or a cookie that is no JWT", () => {
    expect(asksForRefresh(request(`__refresh_abc=r; __session=${jwt({ exp: now / 1000 + 60 })}`), now)).toBe(false);
    expect(asksForRefresh(request(`__session=${jwt({ exp: now / 1000 - 5 })}`), now)).toBe(false);
    expect(asksForRefresh(request(`__refresh_abc=r; __session=${jwt({ exp: now / 1000 - 5 })}`, "POST"), now)).toBe(false);
    expect(asksForRefresh(request("__refresh_abc=r; __session=garbage"), now)).toBe(false);
  });
});
