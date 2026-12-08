import { clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse, type NextMiddleware } from "next/server";

/**
 * Clerk's proxy is what makes `auth()` work on the server: in the Vlastní
 * zdroje and Zotero API routes (web session) and on the operator and admin
 * pages. Not in the MCP route, which verifies its OAuth tokens itself
 * (src/mcp/auth.ts) and never reads auth(). Nowhere else: the pages are static and read the
 * account in the browser (ClerkProvider, app/_zdroje/clerk-bridge.tsx), so
 * the proxy only cost them time — a function call before every page, and
 * for a signed-in user whose one-minute session token had lapsed, Clerk's
 * handshake: two redirects through Clerk before the page even started.
 * clerkMiddleware() without protect() only attaches the auth state — it
 * never blocks — so the routes it covers decide for themselves.
 *
 * Env is checked inline (not via src/mcp/config) so this file stays
 * runtime-agnostic: without keys clerkMiddleware() would throw on every
 * request, so fall back to a no-op — the MCP endpoint then runs on the
 * shared access code alone and still fails closed in production (see
 * src/mcp/auth.ts), and the Vlastní zdroje routes answer "unavailable".
 */
const clerkConfigured = Boolean(
  process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim() && process.env.CLERK_SECRET_KEY?.trim(),
);

/**
 * clerkMiddleware verifies whatever token the Authorization header carries
 * (acceptsToken "any" — Clerk's own source marks it as open to an economic
 * attack): a machine token (oat_, ak_, mt_; with or without "Bearer") is a
 * call to Clerk's Backend API, and a JWT with a key id Clerk has not seen
 * makes it fetch its keys again. The routes here read the web session's
 * cookie and nothing else, so a request with an Authorization header is
 * refused before Clerk is asked: a loop of random tokens could otherwise
 * spend the instance's 1 000 calls per 10 s and lock out every sign-in (the
 * 12/2026 security review). Clerk's own proxy path (/__clerk/) is passed on
 * to Clerk's Frontend API as it is, without verifying anything here.
 */
function withClerk(): NextMiddleware {
  const clerk = clerkMiddleware();
  return (request, event) => {
    if (request.headers.has("authorization") && !request.nextUrl.pathname.startsWith("/__clerk/")) {
      return NextResponse.json({ error: "unauthorized", message: "This route takes the web session, not a token." }, { status: 401 });
    }
    return clerk(request, event);
  };
}

export default clerkConfigured ? withClerk() : () => NextResponse.next();

export const config = {
  matcher: [
    // The API routes that read the web session (/api/files/*, /api/zotero/*, /api/operator) —
    // not /api/status: public, static and served from Next's cache, which a proxy in front
    // would turn into a function call per request (app/api/status/route.ts); not /api/mcp,
    // which verifies its tokens itself and bounds its own body (app/api/mcp/route.ts); not
    // /api/cron (its own bearer secret) and /api/webhooks (signed by the sender), which never read auth().
    "/((?!api/(?:status|mcp|cron|webhooks)(?:/|$))(?:api|trpc).*)",
    // The admin pages with their Server Functions (auth() on the server); :path* includes the page itself.
    "/sprava/:path*",
    // Clerk's own auto-proxy path.
    "/__clerk/:path*",
  ],
};
