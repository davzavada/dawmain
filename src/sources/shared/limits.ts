import { SourceError } from "./errors";

/**
 * Politeness toward the official databases, and the numbers to tune it by.
 *
 * Everything leaves this server from one home IP address. A source listed
 * in SOURCE_CONCURRENCY gets a limiter: at most that many requests open
 * against it at once, the rest wait in a FIFO queue, so a burst of tool
 * calls reaches a court's site as a steady trickle instead of a spike that
 * gets the address blocked. A request that would wait longer than
 * MAX_QUEUE_WAIT_MS is refused with a "busy" error rather than eating the
 * tool call's time budget.
 *
 * A source listed in SOURCE_MIN_INTERVAL_MS is paced as well: its requests
 * START at least that far apart, however many are open. That is the limit
 * e-Sbírka really has — it refuses requests that arrive together, not ones
 * that overlap (see the measurement there). A 429 from a paced source stops
 * everything to it for REFUSAL_PAUSE_MS, the requests already waiting for
 * their turn included, so one refusal is not followed by a row of them.
 *
 * The same chokepoint counts, per source, what came back (ok, 429, 403,
 * other 4xx, 5xx, timeout, network failure), how long it took and how much
 * queueing there was. Nothing here makes a request of its own: the figures
 * come from real traffic only. The web process adds them to the files
 * database once a minute (system_state, one key per UTC day —
 * src/files/db/upstream.ts) and the Správa → Systém page shows the last
 * days: what each source took at once, and whether it ever pushed back.
 *
 * State lives on globalThis: Next compiles route handlers, pages and
 * instrumentation into separate module graphs, and one process must share
 * one limiter and one set of counters.
 */

/**
 * Open requests allowed per source label (the SOURCE constant of each
 * client). Empty for now: nothing is capped, the counters only measure how
 * many requests each source really gets at once (maxInflight) and how it
 * answers. Once the numbers are in, a limit goes here — never below what
 * one tool call of that source opens at once by itself (NALUS 4 "dances",
 * e-Sbírka batches of 5), so a lone user is not slowed down. A label not
 * listed has no limit.
 */
export const SOURCE_CONCURRENCY: Readonly<Record<string, number>> = Object.freeze({
  // The registered e-Sbírka API answers 429 to a burst: of 6 esbirka_search calls sent in one turn 2
  // were lost, of 8 esbirka_get_text / get_act calls 3 ("HTTP 429 even after a retry", pre-release audit
  // 11/2026) — and one turn of parallel reads is exactly what the manual asks of the model. Four at
  // once: a lone read's batch of 5 waits a moment for its fifth, a burst queues instead of failing.
  // The cap alone did not stop the refusals (173 of 759 requests in a week): see SOURCE_MIN_INTERVAL_MS.
  "e-Sbírka": 4,
  // infoSoud's API showed no limit in ~300 paced requests (2026-12-01) and publishes none. One
  // infosoud_get_case sends up to 30 event details at once: two open, paced below, is a courtesy
  // to an undocumented API, not a measured ceiling.
  infoSoud: 2,
});

/**
 * Least time (ms) between the STARTS of two requests to a source. A label not
 * listed is not paced.
 *
 * e-Sbírka, measured from production with the production key on 2026-11-30
 * (the nginx in front of the API answers 429 as an HTML page, with no
 * Retry-After and no rate-limit headers, and answers 200 again within 1 s):
 *   one at a time, back to back (5.9/s; ~900 kB fragment pages 2.6/s)   0 of 60 refused
 *   2 / 4 / 8 at once, unpaced (10 / 20 / 31 per s)                    2 of 40, 6 of 16, 8 of 13
 *   starts 150 / 120 / 100 ms apart, up to 3–4 open (6.7–9.9/s)        0 of 158
 *   starts 80 / 60 ms apart, up to 4 open (12 / 16 per s)              1 of 40 each, among the first five
 * So what it refuses is requests arriving together, not requests overlapping:
 * 120 ms keeps a margin over the 100 ms that passed clean, at 8 requests a second.
 */
export const SOURCE_MIN_INTERVAL_MS: Readonly<Record<string, number>> = Object.freeze({
  "e-Sbírka": 120,
  // No refusal seen at 0.6 s apart nor at three back to back; 250 ms keeps a full read (30 details) under 8 s.
  infoSoud: 250,
});

/** After a 429 from a paced source, nothing is sent to it for this long (e-Sbírka answered again within 1 s). */
export const REFUSAL_PAUSE_MS = 1_000;

/** Longest a request waits for a free slot before it is refused as busy. */
export const MAX_QUEUE_WAIT_MS = 20_000;

/** Upper bounds (ms) of the latency buckets; the last bucket is everything slower. */
export const LATENCY_BOUNDS_MS = [250, 1_000, 3_000, 10_000] as const;

export type UpstreamOutcome = "ok" | "http429" | "http403" | "http4xx" | "http5xx" | "timeout" | "network" | "busy";
export const OUTCOMES: readonly UpstreamOutcome[] = ["ok", "http429", "http403", "http4xx", "http5xx", "timeout", "network", "busy"];

export interface UpstreamCounters {
  /** Requests sent upstream (a retry is a second request). Refused-as-busy ones are not sent and not counted here. */
  requests: number;
  outcomes: Record<UpstreamOutcome, number>;
  /** Sum of the latencies of sent requests, ms. */
  latencyMs: number;
  /** Counts per LATENCY_BOUNDS_MS bucket, plus one for slower. */
  latency: number[];
  /** Requests that had to wait — for a slot, for their turn in the pacing, or both — and how long in total. */
  queued: number;
  queueMs: number;
  maxInflight: number;
  maxQueue: number;
}

interface Waiter {
  wake: () => void;
}

interface SourceState {
  /** Slots taken: requests open upstream plus those waiting for their paced start. */
  inflight: number;
  queue: Waiter[];
  /** Requests really open upstream (past the pacing): what maxInflight reports. */
  open: number;
  /** Epoch ms before which the next paced request may not start. */
  nextStartAt: number;
  /** Epoch ms until which a refusal (429) holds every request back. */
  pausedUntil: number;
  /** Since the last takeUpstreamStats(). */
  delta: UpstreamCounters;
}

interface Store {
  sources: Map<string, SourceState>;
  limits: Record<string, number>;
  intervals: Record<string, number>;
}

const KEY = Symbol.for("dawmain.upstream-limits");

function store(): Store {
  const g = globalThis as { [KEY]?: Store };
  g[KEY] ??= { sources: new Map(), limits: { ...SOURCE_CONCURRENCY }, intervals: { ...SOURCE_MIN_INTERVAL_MS } };
  return g[KEY];
}

export function emptyCounters(): UpstreamCounters {
  return {
    requests: 0,
    outcomes: Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<UpstreamOutcome, number>,
    latencyMs: 0,
    latency: new Array(LATENCY_BOUNDS_MS.length + 1).fill(0),
    queued: 0,
    queueMs: 0,
    maxInflight: 0,
    maxQueue: 0,
  };
}

function state(source: string): SourceState {
  const s = store();
  let one = s.sources.get(source);
  if (!one) {
    one = { inflight: 0, queue: [], open: 0, nextStartAt: 0, pausedUntil: 0, delta: emptyCounters() };
    s.sources.set(source, one);
  }
  return one;
}

export function concurrencyLimit(source: string): number | undefined {
  return store().limits[source];
}

/** The pacing of `source`, ms between starts; undefined = not paced (not listed, or set to 0). */
export function minIntervalMs(source: string): number | undefined {
  const interval = store().intervals[source];
  return interval > 0 ? interval : undefined;
}

/** Tests only: replace the limits and the pacing (each merged over the defaults) and clear all state. */
export function resetUpstreamLimits(limits: Record<string, number> = {}, intervals: Record<string, number> = {}): void {
  const s = store();
  s.sources.clear();
  s.limits = { ...SOURCE_CONCURRENCY, ...limits };
  s.intervals = { ...SOURCE_MIN_INTERVAL_MS, ...intervals };
}

function busy(source: string, maxWaitMs: number): SourceError {
  return new SourceError(
    source,
    "UPSTREAM_ERROR",
    `${source} is busy: Dawmain's queue of requests for it did not get to this one in ${Math.round(maxWaitMs / 1000)} s.`,
    "Many searches are running against this source right now. Wait half a minute and try again, ideally with fewer parallel calls.",
  );
}

/**
 * A paced source answered 429: hold back everything meant for it for
 * REFUSAL_PAUSE_MS — the retry of the refused request too, which then needs
 * no delay of its own. Returns whether the source is paced (false = nothing done).
 */
export function pauseAfterRefusal(source: string): boolean {
  if (minIntervalMs(source) === undefined) return false;
  const one = state(source);
  one.pausedUntil = Math.max(one.pausedUntil, Date.now() + REFUSAL_PAUSE_MS);
  return true;
}

/**
 * Wait for a slot of `source` — and, for a paced source, for this request's
 * turn to start — and return its release function (idempotent). Sources
 * without a limit or pacing get a slot at once.
 */
export async function acquireSlot(source: string, maxWaitMs = MAX_QUEUE_WAIT_MS): Promise<() => void> {
  const one = state(source);
  const limit = concurrencyLimit(source);
  const started = Date.now();
  let waited = false;
  const wait = () => {
    if (!waited) one.delta.queued++;
    waited = true;
  };
  if (limit !== undefined && one.inflight >= limit) {
    wait();
    one.delta.maxQueue = Math.max(one.delta.maxQueue, one.queue.length + 1);
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        wake: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        const at = one.queue.indexOf(waiter);
        if (at >= 0) one.queue.splice(at, 1);
        one.delta.queueMs += Date.now() - started;
        one.delta.outcomes.busy++;
        reject(busy(source, maxWaitMs));
      }, maxWaitMs);
      one.queue.push(waiter);
    });
    // The releasing request handed its slot over: inflight was not decremented for us.
  } else {
    one.inflight++;
  }
  /** Give the slot to the next waiter, or back to the pool. */
  const free = () => {
    const next = one.queue.shift();
    if (next) next.wake();
    else one.inflight--;
  };

  // Pacing, the last gate: a start time is reserved the moment the slot is
  // held, so starts stay apart whatever order the slots free up in. A refusal
  // that lands while this request sleeps sends it round again.
  const interval = minIntervalMs(source);
  while (interval !== undefined) {
    const now = Date.now();
    // Neither mark can honestly lie further ahead than the longest wait: if one does, the clock was
    // set back, and waiting for it to catch up would refuse everything as busy in the meantime.
    if (Math.max(one.nextStartAt, one.pausedUntil) - now > MAX_QUEUE_WAIT_MS + REFUSAL_PAUSE_MS + interval) {
      one.nextStartAt = 0;
      one.pausedUntil = 0;
    }
    const startAt = Math.max(now, one.nextStartAt, one.pausedUntil);
    if (startAt - started > maxWaitMs) {
      free();
      one.delta.queueMs += now - started;
      one.delta.outcomes.busy++;
      throw busy(source, maxWaitMs);
    }
    one.nextStartAt = startAt + interval;
    if (startAt === now) break;
    wait();
    await new Promise((resolve) => setTimeout(resolve, startAt - now));
    if (Date.now() >= one.pausedUntil) break;
  }
  if (waited) one.delta.queueMs += Date.now() - started;

  one.open++;
  one.delta.maxInflight = Math.max(one.delta.maxInflight, one.open);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    one.open--;
    free();
  };
}

/** Count one request that was sent upstream. */
export function recordUpstream(source: string, outcome: Exclude<UpstreamOutcome, "busy">, latencyMs: number): void {
  const d = state(source).delta;
  d.requests++;
  d.outcomes[outcome]++;
  const ms = Math.max(0, Math.round(latencyMs));
  d.latencyMs += ms;
  const bucket = LATENCY_BOUNDS_MS.findIndex((bound) => ms < bound);
  d.latency[bucket === -1 ? LATENCY_BOUNDS_MS.length : bucket]++;
}

export function outcomeOfStatus(status: number): Exclude<UpstreamOutcome, "busy" | "timeout" | "network"> {
  if (status === 429) return "http429";
  if (status === 403) return "http403";
  if (status >= 500) return "http5xx";
  if (status >= 400) return "http4xx";
  return "ok";
}

export function outcomeOfError(error: unknown): "timeout" | "network" {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "network";
}

function isEmpty(c: UpstreamCounters): boolean {
  return c.requests === 0 && c.queued === 0 && c.outcomes.busy === 0;
}

/** The counters gathered since the last call, per source (sources with nothing to report left out), and reset them. */
export function takeUpstreamStats(): Map<string, UpstreamCounters> {
  const out = new Map<string, UpstreamCounters>();
  for (const [source, one] of store().sources) {
    if (isEmpty(one.delta)) continue;
    out.set(source, one.delta);
    one.delta = emptyCounters();
  }
  return out;
}

/** Add `c` into `into` (sums add up, maxima keep the larger). Missing fields of a stored record count as 0. */
export function mergeCounters(into: UpstreamCounters, c: Partial<UpstreamCounters>): UpstreamCounters {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  into.requests += n(c.requests);
  for (const o of OUTCOMES) into.outcomes[o] += n(c.outcomes?.[o]);
  into.latencyMs += n(c.latencyMs);
  into.latency.forEach((_, i) => (into.latency[i] += n(c.latency?.[i])));
  into.queued += n(c.queued);
  into.queueMs += n(c.queueMs);
  into.maxInflight = Math.max(into.maxInflight, n(c.maxInflight));
  into.maxQueue = Math.max(into.maxQueue, n(c.maxQueue));
  return into;
}

/** Put counters back after a failed write, so the next flush carries them. */
export function restoreUpstreamStats(stats: Map<string, UpstreamCounters>): void {
  for (const [source, c] of stats) mergeCounters(state(source).delta, c);
}
