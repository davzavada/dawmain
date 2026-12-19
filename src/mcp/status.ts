import { canaries, runCanary } from "./tools/probe";
import { DATABASES, type DatabaseStatus } from "./databases";

export {
  DATABASE_GROUPS,
  DATABASES,
  formatTime,
  type DatabaseGroup,
  type DatabaseStatus,
} from "./databases";

/**
 * The green/red light next to each database on the home page.
 *
 * One canary per database, all at once, behind GET /api/status - a static
 * Route Handler that Next regenerates in the background at most every 14 minutes
 * (app/api/status/route.ts). Next serves the last answer from its cache to
 * every visitor without running a check, and outside Clerk's proxy, so no
 * visitor ever waits on a canary, and no cron is needed: the first request
 * after the hour is up gets the old answer and triggers the next check.
 *
 * Nobody waits on a regeneration, so the canaries keep the probe tool's
 * full timeout: a slow source gets time to answer instead of being written
 * off as "neověřeno" for a whole hour.
 */

/**
 * One canary. Red means THE SOURCE answered wrong - an HTTP error, or a page
 * the parsers would no longer understand. When the request itself dies (DNS,
 * egress, timeout) we observed nothing about the source, so the answer is
 * ok: null and the row shows "neověřeno" instead of an outage we did not see.
 * Getting that wrong once painted every row red at the same minute a probe
 * from the MCP function saw all sources healthy.
 */
type CanaryOutcome = { ok: true } | { ok: false; detail: string } | { ok: null };

/** One canary's verdict: answered well, answered wrong (with what), or not observed at all. */
async function observe(canaryId: string): Promise<CanaryOutcome> {
  const canary = canaries().find((item) => item.id === canaryId);
  if (!canary) return { ok: false, detail: "neznámý zdroj" };
  // runCanary never throws; error is set exactly when the fetch itself failed.
  // One more try before "neověřeno": a slow gateway (Slov-Lex) often answers the second time.
  let result = await runCanary(canary);
  if (result.error !== null) result = await runCanary(canary);
  if (result.error !== null) return { ok: null };
  if (result.ok) return { ok: true };
  // The source answered: either with an error status, or with a 2xx
  // body missing the marker the parsers rely on (parse drift).
  return {
    ok: false,
    detail: result.http_status && (result.http_status < 200 || result.http_status >= 300) ? `HTTP ${result.http_status}` : "neočekávaná odpověď",
  };
}

/**
 * A row's light from its canary — or canaries: a row read from several
 * sites (alsoCanaryIds) is red as soon as one of them answers wrong, with
 * that site named; unverified when none answered wrong but one could not be
 * observed; green only when all answered well.
 */
async function check(db: (typeof DATABASES)[number]): Promise<DatabaseStatus> {
  const { label, group, href, canaryId, alsoCanaryIds = [] } = db;
  const row = { id: canaryId, label, group, href };
  if (db.unchecked) return { ...row, ok: null, at: null, via: null };
  const ids = [canaryId, ...alsoCanaryIds];
  const outcomes = await Promise.all(ids.map(observe));
  const failed = outcomes.findIndex((outcome) => outcome.ok === false);
  if (failed >= 0) {
    const outcome = outcomes[failed] as { ok: false; detail: string };
    return { ...row, ok: false, at: Date.now(), via: "kontrola", detail: ids.length > 1 ? `${ids[failed]}: ${outcome.detail}` : outcome.detail };
  }
  if (outcomes.some((outcome) => outcome.ok === null)) return { ...row, ok: null, at: null, via: null };
  return { ...row, ok: true, at: Date.now(), via: "kontrola" };
}

/** Every displayed database's status, in DATABASES order. Never throws. */
export function allDatabaseStatuses(): Promise<DatabaseStatus[]> {
  return Promise.all(DATABASES.map(check));
}
