import { TtlCache } from "@/src/sources/shared/cache";

/**
 * How often this server lets Clerk's Backend API be called on a request's
 * say-so. The instance has 1 000 calls per 10 s for every purpose, the web's
 * sign-ins included: random tokens, handshakes or refreshes sent in a loop
 * would spend that and lock every user out (the 12/2026 security review).
 *
 * Bearer tokens on /api/mcp (auth.ts):
 * - A token Clerk accepted in the last 24 hours is checked again (auth.ts
 *   keeps an acceptance for a minute) without any limit: there are as many
 *   of those as real sessions. One Clerk rejects is forgotten at once.
 * - Any other token draws on its address's bucket (30, one more every 2 s)
 *   and on a server bucket: addresses Clerk accepted a token from in the
 *   last day (claude.ai's few, the users' own) share one (100, +10 a
 *   second), every other address another (200, +20 a second), so random
 *   tokens from fresh addresses cannot spend the share of the clients that
 *   already proved themselves. A token Clerk accepts gives the address's
 *   draw back, and so does a check Clerk failed to answer; a rejected one
 *   does not. An address is an IPv4 address or an IPv6 /64.
 *
 * Requests on the web's cookie routes that make clerkMiddleware call Clerk
 * whatever the answer (a handshake, a session refresh — proxy.ts) draw on a
 * bucket of their own: 5 per address and one more every 10 s, 50 per server
 * and one more a second.
 */
export const ADDRESS_BURST = 30;
export const SERVER_BURST = 200;
export const TRUSTED_BURST = 100;
export const HANDSHAKE_BURST = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Keys tracked at once; a flood of new ones starts the count afresh, and the server's buckets still hold. */
const MAX_KEYS = 10_000;

/** Token buckets by key: `burst` at most, refilled at `perMs`. */
class Buckets {
  private store = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly burst: number,
    private readonly perMs: number,
  ) {}

  private bucket(key: string, now: number): { tokens: number; at: number } {
    let bucket = this.store.get(key);
    if (!bucket) {
      if (this.store.size >= MAX_KEYS) this.store = new Map();
      this.store.set(key, (bucket = { tokens: this.burst, at: now }));
    }
    bucket.tokens = Math.min(this.burst, bucket.tokens + Math.max(0, now - bucket.at) * this.perMs);
    bucket.at = now;
    return bucket;
  }

  has(key: string, now: number): boolean {
    return this.bucket(key, now).tokens >= 1;
  }

  take(key: string, now: number): void {
    this.bucket(key, now).tokens -= 1;
  }

  give(key: string, now: number): void {
    const bucket = this.bucket(key, now);
    bucket.tokens = Math.min(this.burst, bucket.tokens + 1);
  }
}

const newState = () => ({
  addresses: new Buckets(ADDRESS_BURST, 1 / 2_000),
  servers: { open: new Buckets(SERVER_BURST, 20 / 1_000), trusted: new Buckets(TRUSTED_BURST, 10 / 1_000) },
  handshakeAddresses: new Buckets(HANDSHAKE_BURST, 1 / 10_000),
  handshakeServer: new Buckets(50, 1 / 1_000),
  accepted: new TtlCache<true>(DAY_MS, 20_000),
  trusted: new TtlCache<true>(DAY_MS, 5_000),
});
let state = newState();

/** An IPv4 address as it is, an IPv6 one as its /64 ("2001:db8:1:2::/64"); an IPv4-mapped one as its IPv4. Pure. */
export function addressKey(address: string): string {
  const value = address.trim().toLowerCase().replace(/%.*$/, "");
  if (!value.includes(":")) return value;
  if (value.includes(".")) return value.slice(value.lastIndexOf(":") + 1);
  const [head, tail] = value.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = tail === undefined ? front : [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** The address a request came from: Cloudflare's header behind the tunnel, else the first forwarded hop. */
export function clientAddress(request: Request): string {
  const cloudflare = request.headers.get("cf-connecting-ip")?.trim();
  if (cloudflare) return cloudflare;
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

/** Thrown when Clerk may not be asked now: the route answers 503 with Retry-After, not 401, so a client keeps its token. */
export class ClerkBusy extends Error {
  constructor() {
    super("Too many token checks right now — try again in a few seconds.");
  }
}

/**
 * Whether the token (by its hash) from `address` may be checked with Clerk:
 * "known" (accepted in the last day, no limit), "drawn" (one taken from its
 * buckets; settle it with settleToken) or "refused".
 */
export function drawForToken(tokenHash: string, address: string, now = Date.now()): "known" | "drawn" | "refused" {
  if (state.accepted.get(tokenHash)) return "known";
  const key = addressKey(address);
  const server = state.trusted.get(key) ? state.servers.trusted : state.servers.open;
  if (!state.addresses.has(key, now) || !server.has("all", now)) return "refused";
  state.addresses.take(key, now);
  server.take("all", now);
  return "drawn";
}

/**
 * What Clerk answered on a drawn token: an accepted token (and its address)
 * is remembered for a day; an acceptance or Clerk's own failure gives the
 * address its draw back.
 */
export function settleToken(tokenHash: string, address: string, outcome: "accepted" | "rejected" | "failed", now = Date.now()): void {
  const key = addressKey(address);
  if (outcome === "accepted") {
    state.accepted.set(tokenHash, true);
    state.trusted.set(key, true);
  }
  if (outcome !== "rejected") state.addresses.give(key, now);
}

/** A known token Clerk now rejects (revoked, expired, its account blocked) is unknown again: its next check draws on the buckets. */
export function forgetToken(tokenHash: string): void {
  state.accepted.delete(tokenHash);
}

/** Whether a request that makes clerkMiddleware call Clerk (a handshake, a refresh) may go on; counts it when so. */
export function mayLetClerkCall(address: string, now = Date.now()): boolean {
  const key = addressKey(address);
  if (!state.handshakeAddresses.has(key, now) || !state.handshakeServer.has("all", now)) return false;
  state.handshakeAddresses.take(key, now);
  state.handshakeServer.take("all", now);
  return true;
}

let lastWarning = 0;
let leftOut = 0;

/** console.warn at most once per 10 s: a loop of bad tokens must not fill the service log. */
export function warnSparingly(message: string, now = Date.now()): void {
  if (now - lastWarning < 10_000) {
    leftOut += 1;
    return;
  }
  console.warn(leftOut ? `${message} (${leftOut} similar warnings left out since the last one)` : message);
  lastWarning = now;
  leftOut = 0;
}

/** Tests: start every count afresh and forget the accepted tokens and trusted addresses. */
export function resetClerkBudget(): void {
  state = newState();
  lastWarning = 0;
  leftOut = 0;
}
