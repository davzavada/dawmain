import { describe, expect, it, vi } from "vitest";
import { NextRequest, type NextFetchEvent } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { generateKeyPairSync } from "node:crypto";
import { asksForRefresh, clerkCookies, clerkJwtKey, config } from "@/proxy";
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
    expect(runs("/soubory")).toBe(false);
    expect(runs("/soubory/tym/org_1")).toBe(false);
    expect(runs("/__clerk/v1/client")).toBe(false);
  });

  it("covers the Server Functions of /soubory (the team dialog reads auth()), not the page itself", () => {
    const action = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig, url, headers: { "next-action": "7f00aa" } });
    expect(action("/soubory")).toBe(true);
    expect(action("/soubory/tym/org_1")).toBe(true);
    expect(action("/vlastni-zdroje")).toBe(false);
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

  it("refuses a Clerk handshake on an API fetch, lets a navigation have one, and keeps both within a budget per address", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "pk_test_Y2xlcmsuZXhhbXBsZS5jb20k");
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_placeholder");
    const fetchSpy = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const { default: proxy } = await import("@/proxy");
      const budget = await import("@/src/mcp/clerk-budget");
      const ask = async (path: string, headers: Record<string, string> = {}) =>
        (await proxy(new NextRequest(`https://dawmain.example${path}`, { headers: { "cf-connecting-ip": "203.0.113.60", ...headers } }), {} as NextFetchEvent)) as Response;
      expect((await ask("/api/files/summary?__clerk_handshake_nonce=abc")).status).toBe(400);
      expect((await ask("/api/zotero/status?__clerk_handshake=eyJ")).status).toBe(400);
      // Read as Clerk reads cookies: a value that does not decode, a tab before the name.
      for (const cookie of ["__clerk_handshake_nonce=abc", "__clerk_handshake_nonce=%ZZ", "a=b;\t__clerk_handshake_nonce=abc", "a=b; __clerk_handshake=x; __clerk_handshake=y"]) {
        expect((await ask("/api/files/summary", { cookie })).status, cookie).toBe(400);
      }
      // An address that spent its handshakes gets 429 on the admin pages and on the Zotero callback.
      for (let i = 0; i < budget.HANDSHAKE_BURST; i++) budget.mayLetClerkCall("203.0.113.61");
      const refused = await ask("/sprava?__clerk_handshake_nonce=abc", { "cf-connecting-ip": "203.0.113.61" });
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("10");
      const callback = await ask("/api/zotero/callback?oauth_token=t&oauth_verifier=v&__clerk_handshake_nonce=abc", {
        "cf-connecting-ip": "203.0.113.61",
        "sec-fetch-dest": "document",
      });
      expect(callback.status).toBe(429);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("passes the Zotero sign-in's return through Clerk's handshake when the address has budget", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "pk_test_Y2xlcmsuZXhhbXBsZS5jb20k");
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_placeholder");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json" } })));
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { default: proxy } = await import("@/proxy");
      const request = new NextRequest("https://dawmain.example/api/zotero/callback?oauth_token=t&oauth_verifier=v&__clerk_handshake_nonce=abc", {
        headers: { "cf-connecting-ip": "203.0.113.62", "sec-fetch-dest": "document" },
      });
      const response = (await proxy(request, {} as NextFetchEvent)) as Response | undefined;
      expect(response?.status ?? 200).not.toBe(400);
      expect(response?.status ?? 200).not.toBe(429);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      vi.resetModules();
    }
  });
});

describe("clerkCookies", () => {
  it("parses the Cookie header as Clerk's cookie@1 does", () => {
    const cookies = clerkCookies("a=1; \tb = 2 ;c=%ZZ; a=3; flag; d=%41");
    expect(cookies.get("a")).toBe("1");
    expect(cookies.get("b")).toBe("2");
    expect(cookies.get("c")).toBe("%ZZ");
    expect(cookies.get("d")).toBe("A");
    expect(cookies.has("flag")).toBe(false);
    expect(clerkCookies("").size).toBe(0);
  });
});

describe("asksForRefresh", () => {
  const jwt = (payload: object) => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.c2ln`;
  const request = (cookie: string, method = "GET") => new NextRequest("https://dawmain.example/sprava", { method, headers: { cookie } });
  const now = 1_800_000_000_000;

  it("counts what Clerk reads: the first of two session cookies, a value that is not a fresh JWT, a refresh cookie that does not decode", () => {
    const expired = jwt({ exp: now / 1000 - 5, sid: "sess_1" });
    const future = jwt({ exp: now / 1000 + 3_600 });
    expect(asksForRefresh(request(`__refresh_abc=r; __session=${expired}; __session=${future}`), now)).toBe(true);
    expect(asksForRefresh(request(`__refresh_abc=%ZZ; __session=${expired}`), now)).toBe(true);
    expect(asksForRefresh(request("__refresh_abc=r; __session=garbage"), now)).toBe(true);
  });

  it("is a GET with a __refresh cookie and an expired session token", () => {
    expect(asksForRefresh(request(`__refresh_abc=r; __session=${jwt({ exp: now / 1000 - 5, sid: "sess_1" })}`), now)).toBe(true);
    expect(asksForRefresh(request(`__refresh_abc=r; __session_xyz=${jwt({ exp: now / 1000 - 5 })}`), now)).toBe(true);
  });

  it("is not a fresh session token, a request without __refresh, a POST, or a cookie that is no JWT", () => {
    expect(asksForRefresh(request(`__refresh_abc=r; __session=${jwt({ exp: now / 1000 + 60 })}`), now)).toBe(false);
    expect(asksForRefresh(request(`__session=${jwt({ exp: now / 1000 - 5 })}`), now)).toBe(false);
    expect(asksForRefresh(request(`__refresh_abc=r; __session=${jwt({ exp: now / 1000 - 5 })}`, "POST"), now)).toBe(false);
    expect(asksForRefresh(request(`__session=${jwt({ exp: now / 1000 - 5 })}; __refresh_abc=`), now)).toBe(false);
  });
});

describe("clerkJwtKey", () => {
  const pem = (bits: number) => generateKeyPairSync("rsa", { modulusLength: bits }).publicKey.export({ type: "spki", format: "pem" }).toString();

  it("passes an RSA-2048 PEM on, its line breaks written as \\n in an env file too", () => {
    const key = pem(2048);
    expect(clerkJwtKey(key)).toBe(key);
    expect(clerkJwtKey(key.trim().replace(/\n/g, "\\n"))).toBe(key);
    expect(clerkJwtKey(undefined)).toBeUndefined();
    expect(clerkJwtKey("  ")).toBeUndefined();
  });

  it("hands Clerk an SPKI public key whatever PEM of the key it is given (its loader misreads PKCS#1)", () => {
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const spki = publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(clerkJwtKey(publicKey.export({ type: "pkcs1", format: "pem" }).toString())).toBe(spki);
  });

  it("leaves out, with an error in the log, what Clerk could not use: every session would read as badly signed", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(clerkJwtKey('{"kty":"RSA","n":"abc","e":"AQAB"}')).toBeUndefined();
    expect(clerkJwtKey(pem(1024))).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});
