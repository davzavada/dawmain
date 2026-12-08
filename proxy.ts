import { clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse, type NextMiddleware, type NextRequest } from "next/server";
import { clientAddress, mayLetClerkCall } from "@/src/mcp/clerk-budget";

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
 * 12/2026 security review).
 *
 * Two cookie-route requests make Clerk call its Backend API too, whatever
 * they carry: a handshake (__clerk_handshake_nonce is looked up there,
 * __clerk_handshake is a JWT whose keys may need fetching) and a refresh (a
 * GET with an expired session token and a __refresh cookie). An API route
 * never gets a handshake — Clerk sends only a page's own navigation through
 * one — so there it is refused; on the admin pages a handshake or refresh
 * draws on a budget per address (src/mcp/clerk-budget.ts) and over it gets
 * 429. A session cookie signed with an unknown key id would still make Clerk
 * fetch its keys: CLERK_JWT_KEY in the environment verifies it without
 * calling out.
 */
const HANDSHAKE = ["__clerk_handshake", "__clerk_handshake_nonce"];

function carriesHandshake(request: NextRequest): boolean {
  return (
    HANDSHAKE.some((name) => request.nextUrl.searchParams.has(name)) ||
    request.cookies.getAll().some(({ name }) => name.startsWith("__clerk_handshake"))
  );
}

/** Whether Clerk would refresh the session on this request: a GET with a __refresh cookie and a session token past its exp. */
export function asksForRefresh(request: NextRequest, now = Date.now()): boolean {
  if (request.method !== "GET") return false;
  const cookies = request.cookies.getAll();
  if (!cookies.some(({ name }) => name.startsWith("__refresh"))) return false;
  return cookies.some(({ name, value }) => (name === "__session" || name.startsWith("__session_")) && expired(value, now));
}

/** A JWT's exp in the past (unverified: only to tell whether Clerk would try a refresh). */
function expired(token: string, now: number): boolean {
  const payload = token.split(".")[1];
  if (!payload || payload.length > 4_000) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof exp === "number" && exp * 1000 <= now;
  } catch {
    return false;
  }
}

function withClerk(): NextMiddleware {
  const clerk = clerkMiddleware();
  return (request, event) => {
    if (request.headers.has("authorization")) {
      return NextResponse.json({ error: "unauthorized", message: "This route takes the web session, not a token." }, { status: 401 });
    }
    const api = request.nextUrl.pathname.startsWith("/api/") || request.nextUrl.pathname.startsWith("/trpc");
    const handshake = carriesHandshake(request);
    if (api && handshake) {
      return NextResponse.json({ error: "bad_request", message: "An API route takes no Clerk handshake." }, { status: 400 });
    }
    if ((handshake || asksForRefresh(request)) && !mayLetClerkCall(clientAddress(request))) {
      return new NextResponse("Too many sign-in checks from this address — try again in a few seconds.", {
        status: 429,
        headers: { "retry-after": "10", "content-type": "text/plain; charset=utf-8" },
      });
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
  ],
};
