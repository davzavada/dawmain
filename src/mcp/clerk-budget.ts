/**
 * How often this server asks Clerk about a token it has not seen. Each such
 * token costs a call to Clerk's Backend API, which allows the instance 1 000
 * calls per 10 s for every purpose, the web's sign-ins included: random
 * tokens sent in a loop would spend that and lock every user out (the
 * 12/2026 security review). The whole server asks at most 200 times per
 * 10 s; a client address whose tokens Clerk rejected 30 times in a minute
 * is not asked about until the minute is over. Only rejections count
 * against an address: claude.ai calls from a few shared addresses, and its
 * users' valid tokens must not use up one another's budget. Tokens Clerk
 * accepted are cached in auth.ts and never count.
 */
/** Rejected tokens per client address and minute. */
export const CLIENT_LIMIT = 30;
const CLIENT_WINDOW_MS = 60_000;
/** Calls to Clerk per server and 10 s. */
export const SERVER_LIMIT = 200;
const SERVER_WINDOW_MS = 10_000;
/** Addresses tracked at once; a flood of new ones starts the count afresh, and the server-wide limit still holds. */
const MAX_CLIENTS = 10_000;

interface Window {
  start: number;
  count: number;
}

let server: Window = { start: 0, count: 0 };
let clients = new Map<string, Window>();

function current(window: Window, length: number, now: number): Window {
  if (now - window.start >= length) {
    window.start = now;
    window.count = 0;
  }
  return window;
}

/** The address a request came from: Cloudflare's header behind the tunnel, else the first forwarded hop. */
export function clientAddress(request: Request): string {
  const cloudflare = request.headers.get("cf-connecting-ip")?.trim();
  if (cloudflare) return cloudflare;
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

function windowOf(client: string, now: number): Window {
  if (!clients.has(client) && clients.size >= MAX_CLIENTS) clients = new Map();
  let own = clients.get(client);
  if (!own) clients.set(client, (own = { start: now, count: 0 }));
  return current(own, CLIENT_WINDOW_MS, now);
}

/** Whether one more unknown token from `client` may be checked with Clerk; counts the call when so. */
export function mayAskClerk(client: string, now = Date.now()): boolean {
  const rejected = windowOf(client, now);
  const all = current(server, SERVER_WINDOW_MS, now);
  if (rejected.count >= CLIENT_LIMIT || all.count >= SERVER_LIMIT) return false;
  all.count += 1;
  return true;
}

/** Clerk rejected a token from `client`. */
export function noteRejected(client: string, now = Date.now()): void {
  windowOf(client, now).count += 1;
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

/** Tests: start every count afresh. */
export function resetClerkBudget(): void {
  server = { start: 0, count: 0 };
  clients = new Map();
  lastWarning = 0;
  leftOut = 0;
}
