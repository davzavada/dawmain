import type { Queryable } from "./db/client";
import type { CoverageGap } from "./db/store";
import type { MirrorSource } from "./types";

/**
 * Per-source state of the mirror: what `mirror status` prints and
 * `GET /v1/status` returns. "Short" texts (< 500 characters) are suspicious:
 * a parser that took a header instead of the body shows up here first.
 */

export const SHORT_TEXT_CHARS = 500;

export interface SourceStatus {
  source: MirrorSource;
  decisions: number;
  withText: number;
  withoutText: number;
  shortText: number;
  withLegalSentence: number;
  withDissent: number;
  /** All odlišná stanoviska (a decision can carry several). */
  dissents: number;
  images: number;
  /** decision_type → count; "?" = unknown. */
  types: Record<string, number>;
  chunks: number;
  queued: number;
  newestDecidedOn: string | null;
  lastRun: {
    mode: string;
    startedAt: string;
    finishedAt: string | null;
    fetched: number;
    changed: number;
    failed: number;
    error: string | null;
    /** Listing units that came back short in this run. */
    gaps: CoverageGap[];
  } | null;
  /**
   * The nightly sync by itself: how its last run ended, and when one last ran
   * to its end without an error. lastRun cannot tell — the reindex runs after
   * a sync the source refused are fine and hide it.
   */
  lastSync: { finishedAt: string | null; error: string | null; completeAt: string | null } | null;
  /** The newest run of the last GAP_DAYS days that left gaps, when it is not lastRun itself. */
  lastGapRun: { mode: string; startedAt: string; gaps: CoverageGap[] } | null;
}

/** How far back `mirror status` looks for a run that left gaps. */
export const GAP_DAYS = 30;

function gapList(value: unknown): CoverageGap[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((g) => (g && typeof g === "object" && typeof (g as CoverageGap).unit === "string" ? [{ unit: (g as CoverageGap).unit, reason: String((g as CoverageGap).reason ?? "") }] : []));
}

export async function mirrorStatus(db: Queryable): Promise<{ sources: SourceStatus[]; databaseBytes: number }> {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT s.source,
       (SELECT count(*) FROM mirror.decision d WHERE d.source = s.source) AS decisions,
       (SELECT count(*) FROM mirror.decision d WHERE d.source = s.source AND d.text_sha256 IS NOT NULL) AS with_text,
       (SELECT count(*) FROM mirror.decision d JOIN mirror.decision_text t ON t.decision_id = d.id
         WHERE d.source = s.source AND t.char_count < $1) AS short_text,
       (SELECT count(*) FROM mirror.decision d WHERE d.source = s.source AND d.legal_sentence IS NOT NULL) AS with_legal_sentence,
       (SELECT count(DISTINCT x.decision_id) FROM mirror.decision d JOIN mirror.decision_dissent x ON x.decision_id = d.id
         WHERE d.source = s.source) AS with_dissent,
       (SELECT count(*) FROM mirror.decision d JOIN mirror.decision_dissent x ON x.decision_id = d.id
         WHERE d.source = s.source) AS dissents,
       (SELECT count(*) FROM mirror.decision d JOIN mirror.decision_image i ON i.decision_id = d.id
         WHERE d.source = s.source) AS images,
       (SELECT coalesce(jsonb_object_agg(t, n), '{}'::jsonb) FROM (
          SELECT coalesce(decision_type, '?') AS t, count(*) AS n FROM mirror.decision d
          WHERE d.source = s.source GROUP BY 1) x) AS types,
       (SELECT count(*) FROM mirror.decision_chunk c WHERE c.source = s.source) AS chunks,
       (SELECT count(*) FROM mirror.fetch_queue q WHERE q.source = s.source) AS queued,
       (SELECT max(decided_on)::text FROM mirror.decision d WHERE d.source = s.source) AS newest,
       (SELECT row_to_json(r) FROM (
          SELECT id, mode, started_at, finished_at, fetched, changed, failed, error, gaps FROM mirror.sync_run
          WHERE source = s.source ORDER BY started_at DESC, id DESC LIMIT 1) r) AS last_run,
       (SELECT row_to_json(r) FROM (
          SELECT finished_at, error,
                 (SELECT max(finished_at) FROM mirror.sync_run o
                   WHERE o.source = s.source AND o.mode = 'sync' AND o.error IS NULL) AS complete_at
          FROM mirror.sync_run WHERE source = s.source AND mode = 'sync' ORDER BY started_at DESC, id DESC LIMIT 1) r) AS last_sync,
       (SELECT row_to_json(r) FROM (
          SELECT id, mode, started_at, gaps FROM mirror.sync_run
          WHERE source = s.source AND gaps <> '[]'::jsonb AND started_at > now() - make_interval(days => $2::int)
          ORDER BY started_at DESC, id DESC LIMIT 1) r) AS last_gap_run
     FROM unnest(ARRAY['us','ns','nss','justice']) AS s(source)`,
    [SHORT_TEXT_CHARS, GAP_DAYS],
  );
  const size = await db.query<{ bytes: string }>("SELECT pg_database_size(current_database())::text AS bytes");
  const sources = rows.map((r): SourceStatus => {
    const run = r.last_run as Record<string, unknown> | null;
    const sync = r.last_sync as Record<string, unknown> | null;
    const gapRun = r.last_gap_run as Record<string, unknown> | null;
    const decisions = Number(r.decisions);
    const withText = Number(r.with_text);
    return {
      source: r.source as MirrorSource,
      decisions,
      withText,
      withoutText: decisions - withText,
      shortText: Number(r.short_text),
      withLegalSentence: Number(r.with_legal_sentence),
      withDissent: Number(r.with_dissent),
      dissents: Number(r.dissents),
      images: Number(r.images),
      types: Object.fromEntries(Object.entries((r.types as Record<string, unknown>) ?? {}).map(([k, v]) => [k, Number(v)])),
      chunks: Number(r.chunks),
      queued: Number(r.queued),
      newestDecidedOn: (r.newest as string | null) ?? null,
      lastRun: run
        ? {
            mode: String(run.mode),
            startedAt: String(run.started_at),
            finishedAt: run.finished_at ? String(run.finished_at) : null,
            fetched: Number(run.fetched),
            changed: Number(run.changed),
            failed: Number(run.failed),
            error: (run.error as string | null) ?? null,
            gaps: gapList(run.gaps),
          }
        : null,
      lastSync: sync
        ? {
            finishedAt: (sync.finished_at as string | null) ?? null,
            error: (sync.error as string | null) ?? null,
            completeAt: (sync.complete_at as string | null) ?? null,
          }
        : null,
      lastGapRun:
        gapRun && gapRun.id !== run?.id
          ? { mode: String(gapRun.mode), startedAt: String(gapRun.started_at), gaps: gapList(gapRun.gaps) }
          : null,
    };
  });
  return { sources, databaseBytes: Number(size.rows[0].bytes) };
}

/** The first few gaps in full, the rest counted. */
function formatGaps(gaps: CoverageGap[], shown = 5): string {
  const head = gaps.slice(0, shown).map((g) => `${g.unit} — ${g.reason}`).join("; ");
  return gaps.length > shown ? `${head}; a ${gaps.length - shown} dalších` : head;
}

/** Plain-text table for the CLI. */
export function formatStatus(status: { sources: SourceStatus[]; databaseBytes: number }): string {
  const head = ["zdroj", "rozhodnutí", "s textem", "bez textu", "krátké", "práv. věta", "s disentem", "disentů", "obrázky", "chunky", "fronta", "nejnovější"];
  const lines = status.sources.map((s) => [
    s.source,
    s.decisions,
    s.withText,
    s.withoutText,
    s.shortText,
    s.withLegalSentence,
    s.withDissent,
    s.dissents,
    s.images,
    s.chunks,
    s.queued,
    s.newestDecidedOn ?? "–",
  ].map(String));
  const widths = head.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i].length)));
  const row = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  const out = [row(head), ...lines.map(row)];
  for (const s of status.sources) {
    if (s.decisions > 0) {
      const types = Object.entries(s.types).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`);
      out.push(`${s.source}: typy — ${types.join(", ")}`);
    }
    if (!s.lastRun) continue;
    const r = s.lastRun;
    out.push(
      `${s.source}: poslední běh ${r.mode} ${r.startedAt.slice(0, 19)} → ${r.finishedAt?.slice(0, 19) ?? "běží"}: ` +
        `staženo ${r.fetched}, změněno ${r.changed}, chyb ${r.failed}${r.error ? `, zastaveno: ${r.error}` : ""}`,
    );
    if (s.lastSync?.error) out.push(`${s.source}: POSLEDNÍ SYNC SELHAL: ${s.lastSync.error}; naposledy celý ${s.lastSync.completeAt?.slice(0, 19) ?? "nikdy"}`);
    if (r.gaps.length > 0) out.push(`${s.source}: MEZERY VE VÝČTU posledního běhu (${r.gaps.length}): ${formatGaps(r.gaps)}`);
    const g = s.lastGapRun;
    if (g) out.push(`${s.source}: MEZERY VE VÝČTU běhu ${g.mode} ${g.startedAt.slice(0, 19)} (${g.gaps.length}): ${formatGaps(g.gaps)}`);
  }
  out.push(`databáze: ${(status.databaseBytes / 1024 / 1024).toFixed(1)} MB`);
  return out.join("\n");
}
