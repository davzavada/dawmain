import { withMcpAuth } from "mcp-handler";
import { authRequired, challengeOrigin, verifyRequestAuth } from "@/src/mcp/auth";
import { boundedBody } from "@/src/mcp/body-limit";
import { ClerkBusy } from "@/src/mcp/clerk-budget";
import { withCurrentToolNames } from "@/src/mcp/legacy-tools";
import { mcpHandler } from "@/src/mcp/server";
import { runWithCallClock } from "@/src/mcp/tools";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Auth (see src/mcp/auth.ts): accepts the shared access code and
 * Clerk-issued OAuth tokens; fails closed on a production server even when
 * neither is configured. The 401 challenge carries a WWW-Authenticate header pointing at
 * /.well-known/oauth-protected-resource, which is what lets an MCP client
 * discover the OAuth login on its own.
 */
/** Requests whose token Clerk could not be asked about now (ClerkBusy): withMcpAuth answers any throw with 401. */
const busy = new WeakSet<Request>();

async function verify(request: Request, bearerToken?: string) {
  try {
    return await verifyRequestAuth(request, bearerToken);
  } catch (error) {
    if (!(error instanceof ClerkBusy)) throw error;
    busy.add(request);
    return undefined;
  }
}

const authed = withMcpAuth(mcpHandler, verify, {
  required: authRequired(),
  resourceUrl: challengeOrigin(),
});

/**
 * A 401 would tell the client its token is bad, and it would drop the token
 * or send its user through the sign-in again: when the token could not be
 * checked at all, it hears 503 and when to try again, and keeps the token.
 */
function tryLater(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Too many token checks right now — try again in a few seconds." }, id: null }),
    { status: 503, headers: { "content-type": "application/json", "retry-after": "5" } },
  );
}

/** Each request runs with its arrival time on record: every tool answers in
 * text within the 60 s call ceiling, counted from here (CALL_BUDGET_MS). */
/**
 * A call by a retired tool name becomes the current call BEFORE authentication:
 * withMcpAuth hands the verified caller to the handler on the request object
 * itself, so a request rebuilt after it arrived at the tools as nobody — not
 * counted against the account's daily limit, and refused by the user's own
 * sources (found by the pre-release audit, 11/2026).
 */
const handler = (request: Request): Promise<Response> =>
  runWithCallClock(async () => {
    // The body is read here, before authentication and before anything parses it, and only up to its bound.
    const bounded = await boundedBody(request);
    if (bounded instanceof Response) return bounded;
    const current = await withCurrentToolNames(bounded);
    const response = await authed(current);
    return busy.has(current) ? tryLater() : response;
  });

export { handler as GET, handler as POST, handler as DELETE };
