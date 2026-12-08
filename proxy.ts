import { createPublicKey } from "node:crypto";
import { clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse, type NextMiddleware, type NextRequest, type ProxyConfig } from "next/server";
import { clientAddress, mayLetClerkCall } from "@/src/mcp/clerk-budget";

/**
 * Clerk's proxy is what makes `auth()` work on the server: in the Vlastní
 * zdroje and Zotero API routes (web session), on the operator and admin
 * pages and in the team Server Functions of /soubory. Not in the MCP route, which verifies its OAuth tokens itself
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
 * GET with an expired session token and a __refresh cookie). Clerk sends
 * only a page navigation through a handshake, so an API request that is not
 * one (a fetch) gets 400 for it; a navigation — an admin page, the Zotero
 * sign-in coming back to /api/zotero/callback — and a refresh draw on a
 * budget per address (src/mcp/clerk-budget.ts) and over it get 429. The
 * cookies are read as Clerk reads them (clerkCookies): Next's own parser
 * drops a value that does not decode and keeps the last of two cookies of
 * one name, Clerk keeps the raw value and the first, and a check on Next's
 * reading was bypassed that way.
 *
 * A session cookie signed with an unknown key id makes Clerk fetch its keys
 * (an endpoint without a rate limit, but a call per request): with
 * CLERK_JWT_KEY, the instance's public key, Clerk verifies without calling
 * out. @clerk/nextjs does not read that variable itself, so it is passed.
 */
const HANDSHAKE = ["__clerk_handshake", "__clerk_handshake_nonce"];

/**
 * The Cookie header as Clerk parses it (cookie@1, which @clerk/backend
 * bundles): pairs split at ";", name and value trimmed of spaces and tabs,
 * a pair without "=" skipped, the first of two names kept, a value that does
 * not percent-decode kept raw. Pure.
 */
export function clerkCookies(header: string): Map<string, string> {
  const cookies = new Map<string, string>();
  const length = header.length;
  if (length < 2) return cookies;
  let index = 0;
  do {
    const eq = header.indexOf("=", index);
    if (eq === -1) break;
    const semicolon = header.indexOf(";", index);
    const end = semicolon === -1 ? length : semicolon;
    if (eq > end) {
      index = header.lastIndexOf(";", eq - 1) + 1;
      continue;
    }
    const name = trimmed(header, index, eq);
    if (!cookies.has(name)) cookies.set(name, decoded(trimmed(header, eq + 1, end)));
    index = end + 1;
  } while (index < length);
  return cookies;
}

function trimmed(text: string, from: number, to: number): string {
  let start = from;
  let end = to;
  while (start < end && (text.charCodeAt(start) === 32 || text.charCodeAt(start) === 9)) start++;
  while (end > start && (text.charCodeAt(end - 1) === 32 || text.charCodeAt(end - 1) === 9)) end--;
  return text.slice(start, end);
}

function decoded(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function carriesHandshake(request: NextRequest, cookies: Map<string, string>): boolean {
  return HANDSHAKE.some((name) => Boolean(request.nextUrl.searchParams.get(name)) || Boolean(cookies.get(name)));
}

/** A page load, which Clerk may send through a handshake (its isRequestEligibleForHandshake): not a fetch. */
function navigation(request: NextRequest): boolean {
  if (request.method !== "GET") return false;
  const destination = request.headers.get("sec-fetch-dest");
  if (destination) return destination === "document" || destination === "iframe";
  return (request.headers.get("accept") ?? "").startsWith("text/html");
}

/**
 * Whether Clerk might refresh the session on this request: a GET with a
 * __refresh cookie and a session cookie that is not a JWT valid for a while
 * yet (Clerk counts a token as expired 5 s after its exp; this is stricter).
 */
export function asksForRefresh(request: NextRequest, now = Date.now(), cookies = clerkCookies(request.headers.get("cookie") ?? "")): boolean {
  if (request.method !== "GET") return false;
  const names = [...cookies.keys()];
  if (!names.some((name) => name.startsWith("__refresh") && cookies.get(name))) return false;
  return names.some((name) => (name === "__session" || name.startsWith("__session_")) && !fresh(cookies.get(name) ?? "", now));
}

/** A JWT whose exp is still ahead (unverified: only to tell whether Clerk would try a refresh). */
function fresh(token: string, now: number): boolean {
  const payload = token.split(".")[1];
  if (!payload || payload.length > 8_000) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof exp === "number" && exp * 1000 > now;
  } catch {
    return false;
  }
}

/**
 * CLERK_JWT_KEY as Clerk needs it, or undefined: an RSA key of 2 048 bits,
 * the only kind Clerk's loader reads, handed over as an SPKI public-key PEM
 * with real line breaks. An env file keeps "\n" as two characters, and
 * Clerk's loader misreads a PKCS#1 "RSA PUBLIC KEY" or a certificate; either
 * way it would reject every session as badly signed (everyone signed out).
 * A key that is not one is logged and left out: Clerk then fetches its keys
 * as before.
 */
export function clerkJwtKey(value = process.env.CLERK_JWT_KEY): string | undefined {
  const pem = value?.trim().replace(/\\n/g, "\n");
  if (!pem) return undefined;
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType === "rsa" && key.asymmetricKeyDetails?.modulusLength === 2048) return key.export({ type: "spki", format: "pem" }).toString();
  } catch {
    // reported below
  }
  console.error("CLERK_JWT_KEY is not an RSA-2048 public key in PEM form (Clerk Dashboard → API keys → JWKS / PEM public key) — left out.");
  return undefined;
}

function withClerk(): NextMiddleware {
  const clerk = clerkMiddleware({ jwtKey: clerkJwtKey() });
  return (request, event) => {
    if (request.headers.has("authorization")) {
      return NextResponse.json({ error: "unauthorized", message: "This route takes the web session, not a token." }, { status: 401 });
    }
    const cookies = clerkCookies(request.headers.get("cookie") ?? "");
    const handshake = carriesHandshake(request, cookies);
    const api = request.nextUrl.pathname.startsWith("/api/") || request.nextUrl.pathname.startsWith("/trpc");
    if (api && handshake && !navigation(request)) {
      return NextResponse.json({ error: "bad_request", message: "An API request takes no Clerk handshake." }, { status: 400 });
    }
    if ((handshake || asksForRefresh(request, Date.now(), cookies)) && !mayLetClerkCall(clientAddress(request))) {
      return new NextResponse("Too many sign-in checks from this address — try again in a few seconds.", {
        status: 429,
        headers: { "retry-after": "10", "content-type": "text/plain; charset=utf-8" },
      });
    }
    return clerk(request, event);
  };
}

export default clerkConfigured ? withClerk() : () => NextResponse.next();

export const config: ProxyConfig = {
  matcher: [
    // The API routes that read the web session (/api/files/*, /api/zotero/*, /api/operator) —
    // not /api/status: public, static and served from Next's cache, which a proxy in front
    // would turn into a function call per request (app/api/status/route.ts); not /api/mcp,
    // which verifies its tokens itself and bounds its own body (app/api/mcp/route.ts); not
    // /api/cron (its own bearer secret) and /api/webhooks (signed by the sender), which never read auth().
    "/((?!api/(?:status|mcp|cron|webhooks)(?:/|$))(?:api|trpc).*)",
    // The admin pages with their Server Functions (auth() on the server); :path* includes the page itself.
    "/sprava/:path*",
    // The team Server Functions of the files page (app/soubory/team-actions.ts): a Server Function is a POST
    // to the page it is used on, and without the proxy auth() there throws (no user, no "Spravovat tým").
    // Only those calls: the page itself stays static.
    { source: "/soubory/:path*", has: [{ type: "header", key: "next-action" }] },
  ],
};
