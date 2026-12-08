import { TtlCache } from "@/src/sources/shared/cache";

/**
 * How often this server asks Clerk about a bearer token. Each check is a
 * call to Clerk's Backend API, which allows the instance 1 000 calls per
 * 10 s for every purpose, the web's sign-ins included: random tokens sent in
 * a loop would spend that and lock every user out (the 12/2026 security
 * review).
 *
 * - A token Clerk accepted in the last 24 hours is checked again (auth.ts
 *   keeps an acceptance for a minute) without any limit: there are as many
 *   of those as real sessions, and an attack cannot spend their share.
 * - Any other token draws on two buckets: the server's (200, refilled at 20
 *   a second) and its address's (30, refilled at one every 2 s). A token
 *   Clerk accepts gives the address's draw back, and so does a check Clerk
 *   failed to answer; a rejected one does not. claude.ai calls from a few
 *   shared addresses, so its users' valid tokens do not use up one another's
 *   share, and an address that sent rejected tokens still gets a check
 *   every 2 s. An address is an IPv4 address or an IPv6 /64, the block one
 *   connection usually holds.
 */
export const ADDRESS_BURST = 30;
const ADDRESS_REFILL_PER_MS = 1 / 2_000;
export const SERVER_BURST = 200;
const SERVER_REFILL_PER_MS = 20 / 1_000;
const ACCEPTED_TTL_MS = 24 * 60 * 60 * 1000;
/** Addresses tracked at once; a flood of new ones starts the count afresh, and the server's bucket still holds. */
const MAX_ADDRESSES = 10_000;

interface Bucket {
  tokens: number;
  at: number;
}

function refill(bucket: Bucket, burst: number, perMs: number, now: number): Bucket {
  bucket.tokens = Math.min(burst, bucket.tokens + Math.max(0, now - bucket.at) * perMs);
  bucket.at = now;
  return bucket;
}

let server: Bucket = { tokens: SERVER_BURST, at: 0 };
let addresses = new Map<string, Bucket>();
let accepted = new TtlCache<true>(ACCEPTED_TTL_MS, 20_000);

function addressBucket(address: string, now: number): Bucket {
  const key = addressKey(address);
  if (!addresses.has(key) && addresses.size >= MAX_ADDRESSES) addresses = new Map();
  let bucket = addresses.get(key);
  if (!bucket) addresses.set(key, (bucket = { tokens: ADDRESS_BURST, at: now }));
  return refill(bucket, ADDRESS_BURST, ADDRESS_REFILL_PER_MS, now);
}

/** An IPv4 address as it is, an IPv6 one as its /64 ("2001:db8:1:2::/64"); an IPv4-mapped one as its IPv4. Pure. */
export function addressKey(address: string): string {
  const value = address.trim().toLowerCase();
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

/**
 * Whether the token (by its hash) from `address` may be checked with Clerk:
 * "known" (accepted in the last day, no limit), "drawn" (one taken from both
 * buckets; settle it with settleToken) or "refused".
 */
export function drawForToken(tokenHash: string, address: string, now = Date.now()): "known" | "drawn" | "refused" {
  if (accepted.get(tokenHash)) return "known";
  const own = addressBucket(address, now);
  const all = refill(server, SERVER_BURST, SERVER_REFILL_PER_MS, now);
  if (own.tokens < 1 || all.tokens < 1) return "refused";
  own.tokens -= 1;
  all.tokens -= 1;
  return "drawn";
}

/** What Clerk answered on a drawn token: an accepted token is remembered for a day; an acceptance or Clerk's own failure gives the address its draw back. */
export function settleToken(tokenHash: string, address: string, outcome: "accepted" | "rejected" | "failed", now = Date.now()): void {
  if (outcome === "accepted") accepted.set(tokenHash, true);
  if (outcome === "rejected") return;
  const own = addressBucket(address, now);
  own.tokens = Math.min(ADDRESS_BURST, own.tokens + 1);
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

/** Tests: start every count afresh and forget the accepted tokens. */
export function resetClerkBudget(): void {
  server = { tokens: SERVER_BURST, at: 0 };
  addresses = new Map();
  accepted = new TtlCache<true>(ACCEPTED_TTL_MS, 20_000);
  lastWarning = 0;
  leftOut = 0;
}
