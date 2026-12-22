import { withScope } from "@/src/files/db/client";
import { mirrorApiStatus, mirrorConfigured } from "@/src/sources/mirror";

/**
 * The check behind GET /api/status/health (app/api/status/health/route.ts) → 200 `{ ok: true, … }` when the service can do its
 * work, 503 with the failing checks otherwise. For an uptime monitor.
 *
 * /api/status (the home page's panel) is prerendered and reports the courts'
 * own sites: it stays 200 while this server's database is down or the nightly
 * mirror sync has been failing for days — which is how a failed sync went
 * unnoticed (pre-release audit, 11/2026). This one asks what only this
 * deployment can answer:
 *
 *   database  the files database answers a query (accounts' libraries, limits)
 *   mirror    the case-law mirror API answers
 *   sync      every court, e-Sbírka, the Chamber's tisky and ODok were last
 *             copied whole not longer ago than SYNC_MAX_AGE_HOURS. One night a
 *             source refused is not a failure — the next sync catches it up
 *             (syncWindowDays) — but `failed` says it happened
 *   guidance  the same for every guidance source's weekly reading
 *             (GUIDANCE_MAX_AGE_HOURS); a run that read its source but could
 *             not read a few files is not a failure — the admin page counts them
 *
 * Public and under /api/status, outside proxy.ts's matcher: a monitor carries
 * no credentials. It says which check failed and how old a sync is — never an
 * error text, a count or anything of a user's. One real check a minute at
 * most: the answer is kept for CACHE_MS, so polling it costs nothing.
 */
/** A source not copied whole for this long has missed two nights in a row. */
export const SYNC_MAX_AGE_HOURS = 60;
/** The guidance sources are read once a week: a source without a finished run for this long has missed its week. */
export const GUIDANCE_MAX_AGE_HOURS = 8 * 24;
const CACHE_MS = 60_000;
const DB_TIMEOUT_MS = 3_000;

export interface Health {
  ok: boolean;
  checkedAt: string;
  database: "ok" | "down";
  /** "off" = this deployment has no mirror configured (not a failure). */
  mirror: "ok" | "down" | "off";
  /** Per nightly source: hours since it was last copied whole, and whether its last run failed. */
  sync: Record<string, { ageHours: number | null; failed: boolean; stale: boolean }>;
  /** Per guidance source, the same of its weekly reading. Empty when the mirror does not report it. */
  guidance: Record<string, { ageHours: number | null; failed: boolean; stale: boolean }>;
  failing: string[];
}

let cached: { at: number; health: Health } | null = null;

/** Tests: forget the kept answer. */
export function resetHealthCache(): void {
  cached = null;
}

export async function checkHealth(now = Date.now()): Promise<Health> {
  const failing: string[] = [];
  let database: Health["database"] = "ok";
  try {
    await withScope([], (db) => db.query("SELECT 1"), { statementTimeoutMs: DB_TIMEOUT_MS });
  } catch {
    database = "down";
    failing.push("database");
  }
  let mirror: Health["mirror"] = "off";
  const sync: Health["sync"] = {};
  const guidance: Health["guidance"] = {};
  /** One source's last run against the age it may have. */
  const judge = (run: { finishedAt?: string | null; error?: string | null } | null | undefined, maxAgeHours: number) => {
    const finished = run?.finishedAt ? Date.parse(run.finishedAt) : NaN;
    const ageHours = Number.isFinite(finished) ? Math.round(((now - finished) / 3_600_000) * 10) / 10 : null;
    return { ageHours, failed: Boolean(run?.error), stale: ageHours === null || ageHours > maxAgeHours };
  };
  const nightly = (name: string, error: string | null | undefined, completeAt: string | null | undefined) => {
    const state = { ...judge({ finishedAt: completeAt }, SYNC_MAX_AGE_HOURS), failed: Boolean(error) };
    sync[name] = state;
    if (state.stale) failing.push(`sync:${name}`);
  };
  if (mirrorConfigured()) {
    try {
      const status = await mirrorApiStatus();
      mirror = status ? "ok" : "down";
      for (const source of status?.sources ?? []) {
        // A mirror older than lastSync reports the last run only.
        const last = source.lastSync === undefined ? source.lastRun : source.lastSync;
        nightly(source.source, last?.error, source.lastSync === undefined ? (last?.error ? null : last?.finishedAt) : source.lastSync?.completeAt);
      }
      for (const name of ["esbirka", "psp", "odok"] as const) {
        const copy = status?.[name];
        if (copy?.completeAt !== undefined) nightly(name, copy.lastRun?.error, copy.completeAt);
      }
      for (const source of status?.guidance ?? []) {
        const state = judge(source.lastRun, GUIDANCE_MAX_AGE_HOURS);
        guidance[source.source] = state;
        if (state.failed || state.stale) failing.push(`guidance:${source.source}`);
      }
    } catch {
      mirror = "down";
    }
    if (mirror === "down") failing.push("mirror");
  }
  return { ok: failing.length === 0, checkedAt: new Date(now).toISOString(), database, mirror, sync, guidance, failing };
}

/** The answer for the route: kept for a minute, so a monitor polling it costs one check a minute. */
export async function currentHealth(): Promise<Health> {
  if (!cached || Date.now() - cached.at > CACHE_MS) cached = { at: Date.now(), health: await checkHealth() };
  return cached.health;
}
