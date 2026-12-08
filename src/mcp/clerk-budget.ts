import { TtlCache } from "@/src/sources/shared/cache";

/**
 * How often this server lets Clerk's Backend API be called on a request's
 * say-so. The instance has 1 000 calls per 10 s for every purpose, the web's
 * sign-ins included: random tokens, handshakes or refreshes sent in a loop
 * would spend that and lock every user out (the 12/2026 security review).
 *
 * Bearer tokens on /api/mcp (auth.ts):
 * - A token Clerk accepted in the last 24 hours is checked again once its
 *   minute in auth.ts runs out. Those checks draw on its account's bucket
 *   (20, one more every 3 s) and a server bucket (100, +15 a second): a real
 *   client's few tokens need one a minute each, and one account's thousand
 *   tokens cannot buy unlimited checks. A token Clerk now rejects is
 *   forgotten.
 * - Any other token draws on its address's bucket (30, one more every 2 s)
 *   and on a server bucket: trusted addresses share one (50, +10 a second),
 *   every other address another (100, +12 a second), so random tokens from
 *   fresh addresses cannot spend the share of the clients that proved
 *   themselves. An address is trusted once Clerk accepted tokens of 3
 *   different accounts from it in a day (claude.ai's few addresses, a
 *   household); one account counts towards at most 3 addresses. A token
 *   Clerk accepts gives the address its draw back, as long as its account
 *   has not had more than 10 new tokens accepted (one more a minute); a
 *   rejected one does not, nor one Clerk failed to answer unless the address
 *   is trusted. An address is an IPv4 address or an IPv6 /64.
 *
 * Requests on the web's cookie routes that make clerkMiddleware call Clerk
 * whatever the answer (a handshake, a session refresh — proxy.ts) draw on a
 * bucket of their own: 5 per address (IPv6 by /48) and one more every 10 s,
 * 50 per server and 5 more a second. The web's own lookups for a signed-in
 * account (is it an admin, the members of a team it asks about) draw on the
 * account (10, one more every 6 s) and the server (30, +3 a second).
 *
 * All together at most 100 + 50 + 100 + 50 + 30 = 330 at once and
 * 12 + 10 + 15 + 5 + 3 = 45 a second after that: 780 in any 10 s, under the
 * instance's 1 000, which also serves the sign-ins themselves.
 */
export const ADDRESS_BURST = 30;
export const SERVER_BURST = 100;
export const TRUSTED_BURST = 50;
export const ACCOUNT_BURST = 20;
export const NEW_TOKENS_BURST = 10;
export const KNOWN_BURST = 100;
export const HANDSHAKE_BURST = 5;
export const HANDSHAKE_SERVER_BURST = 50;
export const LOOKUP_BURST = 10;
export const LOOKUP_SERVER_BURST = 30;
/** Accounts whose accepted tokens make an address trusted, and addresses one account can vouch for. */
export const TRUST_VOTES = 3;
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
  accounts: new Buckets(ACCOUNT_BURST, 1 / 3_000),
  newTokens: new Buckets(NEW_TOKENS_BURST, 1 / 60_000),
  servers: {
    open: new Buckets(SERVER_BURST, 12 / 1_000),
    trusted: new Buckets(TRUSTED_BURST, 10 / 1_000),
    known: new Buckets(KNOWN_BURST, 15 / 1_000),
  },
  handshakeAddresses: new Buckets(HANDSHAKE_BURST, 1 / 10_000),
  handshakeServer: new Buckets(HANDSHAKE_SERVER_BURST, 5 / 1_000),
  lookupAccounts: new Buckets(LOOKUP_BURST, 1 / 6_000),
  lookupServer: new Buckets(LOOKUP_SERVER_BURST, 3 / 1_000),
  /** Tokens Clerk accepted in the last day, by hash: whose they are. */
  accepted: new TtlCache<string>(DAY_MS, 20_000),
  /** Per address, the accounts Clerk accepted a token of from there; per account, the addresses it counts for. */
  voters: new TtlCache<Set<string>>(DAY_MS, 5_000),
  vouched: new TtlCache<Set<string>>(DAY_MS, 20_000),
});
let state = newState();

/** An IPv4 address as it is, an IPv6 one as its /64 ("2001:db8:1:2::/64") or, with `groups` 3, its /48; an IPv4-mapped one as its IPv4. Pure. */
export function addressKey(address: string, groups = 4): string {
  const value = address.trim().toLowerCase().replace(/%.*$/, "");
  if (!value.includes(":")) return value;
  if (value.includes(".")) return value.slice(value.lastIndexOf(":") + 1);
  const [head, tail] = value.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const all = tail === undefined ? front : [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return `${all
    .slice(0, groups)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/${groups * 16}`;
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
 * "known" (Clerk accepted it in the last day; one taken from its account's
 * bucket), "drawn" (unknown; one taken from the address's buckets — settle
 * it with settleToken) or "refused".
 */
export function drawForToken(tokenHash: string, address: string, now = Date.now()): "known" | "drawn" | "refused" {
  const account = state.accepted.get(tokenHash);
  if (account !== undefined) {
    if (!state.accounts.has(account, now) || !state.servers.known.has("all", now)) return "refused";
    state.accounts.take(account, now);
    state.servers.known.take("all", now);
    return "known";
  }
  const key = addressKey(address);
  const server = trusted(key) ? state.servers.trusted : state.servers.open;
  if (!state.addresses.has(key, now) || !server.has("all", now)) return "refused";
  state.addresses.take(key, now);
  server.take("all", now);
  return "drawn";
}

/** Whether Clerk accepted tokens of TRUST_VOTES accounts from this address in the last day. */
function trusted(key: string): boolean {
  return (state.voters.get(key)?.size ?? 0) >= TRUST_VOTES;
}

/**
 * What Clerk answered on a token: an accepted one is remembered for a day
 * with its account, which vouches for the address (up to TRUST_VOTES
 * addresses an account). On a drawn token, an acceptance gives the address
 * its draw back while the account's new tokens are within their bucket. A
 * known token Clerk now rejects is unknown again.
 */
export function settleToken(
  tokenHash: string,
  address: string,
  draw: "known" | "drawn",
  outcome: { accepted: string } | "rejected" | "failed",
  now = Date.now(),
): void {
  if (outcome === "rejected" && draw === "known") state.accepted.delete(tokenHash);
  // Clerk's own failure is not held against a trusted address (claude.ai's, during an outage); an untrusted
  // one could provoke failures to check tokens for free.
  if (outcome === "failed" && draw === "drawn" && trusted(addressKey(address))) state.addresses.give(addressKey(address), now);
  if (typeof outcome !== "object") return;
  state.accepted.set(tokenHash, outcome.accepted);
  if (draw !== "drawn") return;
  const key = addressKey(address);
  vouch(outcome.accepted, key);
  if (state.newTokens.has(outcome.accepted, now)) {
    state.newTokens.take(outcome.accepted, now);
    state.addresses.give(key, now);
  }
}

function vouch(account: string, key: string): void {
  const addresses = state.vouched.get(account) ?? new Set<string>();
  if (!addresses.has(key)) {
    if (addresses.size >= TRUST_VOTES) return;
    addresses.add(key);
    state.vouched.set(account, addresses);
  }
  const accounts = state.voters.get(key) ?? new Set<string>();
  if (accounts.has(account)) return;
  accounts.add(account);
  state.voters.set(key, accounts);
}

/** Whether a request that makes clerkMiddleware call Clerk (a handshake, a refresh) may go on; counts it when so. */
export function mayLetClerkCall(address: string, now = Date.now()): boolean {
  const key = addressKey(address, 3);
  if (!state.handshakeAddresses.has(key, now) || !state.handshakeServer.has("all", now)) return false;
  state.handshakeAddresses.take(key, now);
  state.handshakeServer.take("all", now);
  return true;
}

/**
 * Whether the web may ask Clerk about a signed-in account now (is it an
 * admin, the members of a team it asks to manage); counts it when so. A
 * free account looping the admin pages made one call a request.
 */
export function mayLookUpAccount(userId: string, now = Date.now()): boolean {
  if (!state.lookupAccounts.has(userId, now) || !state.lookupServer.has("all", now)) return false;
  state.lookupAccounts.take(userId, now);
  state.lookupServer.take("all", now);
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
