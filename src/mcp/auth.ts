import { clerkClient } from "@clerk/nextjs/server";
import { verifyClerkToken } from "@clerk/mcp-tools/next";
import {
  fetchClerkAuthorizationServerMetadata,
  generateClerkProtectedResourceMetadata,
} from "@clerk/mcp-tools/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createHash } from "node:crypto";
import { getPublicOrigin } from "mcp-handler";
import { authForced, forwardedHostTrusted, productionOrigin } from "@/src/runtime";
import { TtlCache } from "@/src/sources/shared/cache";
import { ClerkBusy, clientAddress, drawForToken, resetClerkBudget, settleToken, warnSparingly } from "./clerk-budget";
import { clerkConfigured, getBearerToken, getClerkPublishableKey, tokenMatches } from "./config";

/**
 * Endpoint auth: two credentials are accepted, checked in this order.
 *
 * 1. The shared secret (`MCP_BEARER_TOKEN`) — the original access-code scheme,
 *    kept for local development and smoke tests; production does not set
 *    it, so there only signed-in accounts get in.
 * 2. An OAuth 2.1 access token issued by Clerk — verified through Clerk's
 *    backend (which is why `CLERK_SECRET_KEY` must be set alongside the
 *    publishable key). Clerk handles the whole authorization-server side
 *    (dynamic client registration, PKCE, the hosted sign-in page with
 *    whatever methods are enabled in the Clerk dashboard, refresh); this
 *    server only verifies the tokens it is handed.
 */

/**
 * Header names the shared secret is accepted from. `Authorization: Bearer <t>`
 * is the canonical form; the alternatives exist because some connector UIs
 * (e.g. the claude.ai custom-connector dialog) reserve the Authorization name
 * for OAuth and only offer preset header names.
 */
const TOKEN_HEADERS = ["authorization", "x-api-key", "cf-aig-authorization"];

/** Every candidate token the request carries, "Bearer " prefix stripped. */
function extractTokens(request: Request): string[] {
  const candidates: string[] = [];
  for (const name of TOKEN_HEADERS) {
    const raw = request.headers.get(name)?.trim();
    if (!raw) continue;
    // Accept the value with or without a "Bearer " prefix in every header.
    candidates.push(raw.toLowerCase().startsWith("bearer ") ? raw.slice(7).trim() : raw);
  }
  return candidates;
}

/**
 * Whether unauthenticated requests must be rejected. Always on a production
 * server (DAWMAIN_REQUIRE_AUTH, else NODE_ENV=production — src/runtime.ts):
 * a blank or misspelled variable would otherwise silently publish the whole
 * tool surface, with nothing to notice it by. Locally only once an auth
 * method is actually configured, so `npm run dev` stays anonymous.
 */
export function authRequired(): boolean {
  return authForced() || Boolean(getBearerToken() || clerkConfigured());
}

/** What the deployment accepts — surfaced by `dawmain_ping`. */
export type AuthMode = "oauth+token" | "oauth" | "token" | "open";

export function authMode(): AuthMode {
  const oauth = clerkConfigured();
  const token = Boolean(getBearerToken());
  if (oauth && token) return "oauth+token";
  if (oauth) return "oauth";
  if (token) return "token";
  return "open";
}

/**
 * OAuth tokens Clerk accepted in the last minute, by SHA-256 of the token
 * (the token itself is never a key anyone could read out of a heap dump).
 *
 * A Clerk access token is opaque: verifying one is a round trip to Clerk's
 * backend API, and the stateless transport pays it on EVERY HTTP request —
 * initialize, notifications/initialized, tools/list and each tools/call, so
 * a research of thirty calls verified the same token thirty-odd times
 * before any upstream was asked. One verification per token and minute per
 * warm instance takes that off every call after the first.
 *
 * Only acceptances are kept, never a rejection (a token rejected during a
 * Clerk hiccup must work on the next request). The price is that a token
 * revoked or expired at Clerk keeps working here for up to 60 s — the same
 * minute the account's access (Pro, ban, feature switches) is already
 * cached for in src/files/access.ts.
 */
const VERIFIED_TTL_MS = 60_000;
/** Enough that tokens in use are not pushed out (each push-out is a check with Clerk), a few MB at most. */
const VERIFIED_MAX = 5_000;
let verifiedTokens = new TtlCache<AuthInfo>(VERIFIED_TTL_MS, VERIFIED_MAX);

function tokenKey(token: string): string {
  return createHash("sha256").update(token).digest("base64");
}

/** Tests: forget every verified token, and how many unknown ones were checked. */
export function resetVerifiedTokens(): void {
  verifiedTokens = new TtlCache<AuthInfo>(VERIFIED_TTL_MS, VERIFIED_MAX);
  resetClerkBudget();
}

/** Checks with Clerk still running, by token hash. */
const checking = new Map<string, Promise<AuthInfo | undefined>>();

/**
 * One check of an OAuth token with Clerk, within the budget of
 * ./clerk-budget.ts: every check is a call to Clerk's Backend API, which a
 * loop of random tokens would exhaust. Throws ClerkBusy when the budget
 * says no.
 */
/**
 * authenticateRequest (instead of the middleware-backed auth()) keeps
 * verification self-contained in this route AND surfaces the concrete
 * rejection reason, which auth() swallows — without it a failing
 * deployment logs nothing but "Invalid OAuth access token".
 */
async function askClerk(request: Request, bearerToken: string) {
  const client = await clerkClient();
  // The token alone: the request's cookies would be read too, and a malformed __session made Clerk throw.
  const bare = new Request(request.url, { headers: { authorization: `Bearer ${bearerToken}` } });
  return client.authenticateRequest(bare, { acceptsToken: "oauth_token" });
}

async function checkWithClerk(request: Request, bearerToken: string, key: string): Promise<AuthInfo | undefined> {
  const address = clientAddress(request);
  const draw = drawForToken(key, address);
  if (draw === "refused") {
    warnSparingly("Clerk not asked: over the budget for this address, account or server, or Clerk just failed — 503.");
    throw new ClerkBusy();
  }
  const settle = (outcome: { accepted: string } | "rejected" | "failed") => settleToken(key, address, draw, outcome);
  let state: Awaited<ReturnType<typeof askClerk>>;
  try {
    state = await askClerk(request, bearerToken);
  } catch (error) {
    // authenticateRequest throws only on what it reads locally (a token it cannot parse): a bad token, 401.
    settle("rejected");
    warnSparingly(`Clerk could not read the OAuth token: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  if (!state.isAuthenticated) {
    // Clerk reports its own trouble (a 5xx, 429 or network error; a wrong secret key) as signed out, not as a
    // throw. The token could not be checked, so 503 for this request: a 401 would make the client drop a token
    // that may be valid and send its user through the sign-in again.
    const failed = state.reason === "unexpected-error" || state.reason === "secret-key-invalid";
    settle(failed ? "failed" : "rejected");
    warnSparingly(`Clerk ${failed ? "could not check" : "rejected"} the OAuth token: ${state.reason ?? "?"} — ${state.message ?? ""}`);
    if (failed) throw new ClerkBusy();
    return undefined;
  }
  const info = verifyClerkToken(state.toAuth(), bearerToken) ?? undefined;
  if (!info) {
    settle("rejected");
    return undefined;
  }
  verifiedTokens.set(key, info);
  // The account the token belongs to: its rechecks share one bucket, and it vouches for the address.
  settle({ accepted: typeof info.extra?.userId === "string" ? info.extra.userId : `client:${info.clientId}` });
  return info;
}

/**
 * The `verifyToken` callback for `withMcpAuth`. Checks EVERY header the
 * shared secret may ride in, not just the first: a client that also sends an
 * unrelated Authorization header must not be locked out when the real token
 * rides in x-api-key (the reason those fallbacks exist). Only the
 * Authorization bearer value is tried against Clerk — that is where OAuth
 * clients put access tokens; the route verifies it itself with
 * authenticateRequest (above), never through the middleware's `auth()`.
 * Throws ClerkBusy when Clerk may not be asked now (the route answers 503).
 */
export async function verifyRequestAuth(
  request: Request,
  bearerToken?: string,
): Promise<AuthInfo | undefined> {
  const expected = getBearerToken();
  if (expected) {
    for (const candidate of extractTokens(request)) {
      if (tokenMatches(expected, candidate)) {
        return { token: candidate, clientId: "shared-token", scopes: [], extra: { method: "shared-token" } };
      }
    }
  }
  if (bearerToken && clerkConfigured()) {
    const key = tokenKey(bearerToken);
    const known = verifiedTokens.get(key);
    if (known) return known;
    // Requests carrying the same token at once (a client's initialize, tools/list and first call) share one check.
    const running = checking.get(key);
    if (running) return running;
    const check = checkWithClerk(request, bearerToken, key).finally(() => checking.delete(key));
    checking.set(key, check);
    return check;
  }
  return undefined;
}

const METADATA_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "*",
};

function notConfigured(): Response {
  return new Response(
    JSON.stringify({ error: "not_configured", message: "OAuth is not enabled on this deployment." }),
    { status: 404, headers: { "content-type": "application/json", ...METADATA_CORS_HEADERS } },
  );
}

/**
 * The origin clients should use to reach this deployment. The server
 * listens on plain http behind the Cloudflare tunnel, so the request URL
 * would say http:// and the OAuth discovery would hand clients an address
 * they cannot use: the fixed PUBLIC_URL is advertised instead. Without
 * PUBLIC_URL (`npm run dev`) the request's own origin. Only where
 * X-Forwarded-* is explicitly trusted (TRUST_FORWARDED_HOST, behind a proxy
 * that sets it) does mcp-handler read the origin from those headers.
 */
export function requestOrigin(request: Request): string {
  if (forwardedHostTrusted()) return getPublicOrigin(request);
  return productionOrigin() ?? new URL(request.url).origin;
}

/** For withMcpAuth's `resourceUrl` (the 401 challenge): the fixed PUBLIC_URL, or per request where X-Forwarded-* is trusted. */
export function challengeOrigin(): string | undefined {
  return forwardedHostTrusted() ? undefined : (productionOrigin() ?? undefined);
}

/**
 * RFC 9728 protected-resource metadata — how an MCP client that got a 401
 * finds the authorization server (Clerk, derived from the publishable key)
 * to log in with. Served at both well-known paths (root and path-inserted
 * /api/mcp variant) because clients derive either. 404 while OAuth is
 * unconfigured, so clients fall back to plain bearer headers instead of
 * attempting a login that cannot work.
 */
export function protectedResourceMetadata(request: Request): Response {
  const publishableKey = getClerkPublishableKey();
  if (!publishableKey || !clerkConfigured()) return notConfigured();
  const metadata = generateClerkProtectedResourceMetadata({
    publishableKey,
    // The resource identifier is the MCP endpoint itself, not the site root —
    // clients compare it against the URL they connected to (RFC 8707).
    resourceUrl: `${requestOrigin(request)}/api/mcp`,
    properties: {
      resource_name: "Dawmain",
      bearer_methods_supported: ["header"],
    },
  });
  return new Response(JSON.stringify(metadata), {
    headers: {
      "content-type": "application/json",
      "cache-control": "max-age=3600",
      ...METADATA_CORS_HEADERS,
    },
  });
}

/**
 * RFC 8414 authorization-server metadata, proxied from Clerk at our origin —
 * a compatibility shim for MCP clients that skip the protected-resource step
 * and look for the authorization server on the resource's own domain.
 */
export async function authorizationServerMetadata(): Promise<Response> {
  const publishableKey = getClerkPublishableKey();
  if (!publishableKey || !clerkConfigured()) return notConfigured();
  const metadata = await fetchClerkAuthorizationServerMetadata({ publishableKey });
  return new Response(JSON.stringify(metadata), {
    headers: {
      "content-type": "application/json",
      "cache-control": "max-age=3600",
      ...METADATA_CORS_HEADERS,
    },
  });
}
