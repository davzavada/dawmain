import { describe, expect, it, vi } from "vitest";
import { NextRequest, type NextFetchEvent } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config } from "@/proxy";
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
      "/__clerk/v1/client",
    ]) {
      expect(runs(url), url).toBe(true);
    }
  });

  it("leaves the static pages alone", () => {
    expect(runs("/")).toBe(false);
    expect(runs("/vlastni-zdroje")).toBe(false);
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
});
