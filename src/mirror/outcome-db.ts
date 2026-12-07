import { gunzipSync } from "node:zlib";
import { courtRecord } from "./court-record";
import type { Queryable } from "./db/client";
import type { RunCounts } from "./db/store";
import { outcomeOf, OUTCOME_VERSION, type Outcome } from "./outcome";
import type { ReindexContext } from "./reindex";
import type { MirrorSource } from "./types";

/**
 * `mirror outcomes`: decision_outcome of every decision of a source that has
 * none, another text or an older extractor (migration 0024). No request
 * leaves the server. One transaction per batch, so it can stop and run again.
 */

const BATCH = 500;

/** Replace the outcomes of the given decisions; a decision with none gets an empty row, so it is not read again. */
export async function writeOutcomes(tx: Queryable, decisions: Array<{ id: number; textSha: string | null; outcome: Outcome | null }>): Promise<void> {
  if (!decisions.length) return;
  await tx.query(
    `INSERT INTO mirror.decision_outcome (decision_id, codes, label, via, text_sha256, version)
     SELECT id, CASE WHEN codes = '' THEN '{}'::text[] ELSE string_to_array(codes, ',') END, label, via, sha, $6::int
     FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[]) AS x (id, codes, label, via, sha)
     ON CONFLICT (decision_id) DO UPDATE SET codes = EXCLUDED.codes, label = EXCLUDED.label, via = EXCLUDED.via,
       text_sha256 = EXCLUDED.text_sha256, version = EXCLUDED.version, done_at = now()`,
    [
      decisions.map((d) => d.id),
      decisions.map((d) => d.outcome?.codes.join(",") ?? ""),
      decisions.map((d) => d.outcome?.label ?? null),
      decisions.map((d) => d.outcome?.via ?? null),
      decisions.map((d) => d.textSha),
      OUTCOME_VERSION,
    ],
  );
}

/** `limit`: at most this many decisions (a pilot). */
export async function outcomesSource(ctx: ReindexContext, source: MirrorSource, counts: RunCounts, limit = Infinity): Promise<void> {
  let lastId = 0;
  const start = counts.fetched + counts.failed;
  for (;;) {
    if (ctx.shouldStop?.()) return;
    const { rows } = await ctx.db.query<{
      id: string;
      text_sha256: string | null;
      verdict: string | null;
      source_meta: Record<string, unknown> | null;
      gz: Uint8Array | null;
    }>(
      `SELECT d.id, d.text_sha256, v.body AS verdict, d.source_meta, ${source === "justice" ? "r.gz" : "NULL::bytea AS gz"}
       FROM mirror.decision d
       LEFT JOIN mirror.decision_verdict v ON v.decision_id = d.id
       LEFT JOIN mirror.decision_outcome o ON o.decision_id = d.id
       ${source === "justice" ? "LEFT JOIN mirror.decision_raw r ON r.decision_id = d.id AND r.status BETWEEN 200 AND 299" : ""}
       WHERE d.source = $1 AND d.id > $2
         AND (o.decision_id IS NULL OR o.version <> $3 OR o.text_sha256 IS DISTINCT FROM d.text_sha256)
       ORDER BY d.id LIMIT $4`,
      [source, lastId, OUTCOME_VERSION, BATCH],
    );
    if (rows.length === 0) return;
    const room = limit - (counts.fetched + counts.failed - start);
    if (room <= 0) return;
    const read: Array<{ id: number; textSha: string | null; outcome: Outcome | null }> = [];
    let failed = 0;
    for (const r of rows.slice(0, room)) {
      const id = Number(r.id);
      lastId = id;
      try {
        const raw = r.gz?.length ? gunzipSync(r.gz) : null;
        read.push({ id, textSha: r.text_sha256, outcome: outcomeOf({ source, verdict: r.verdict, meta: courtRecord(source, r.source_meta, raw) }) });
      } catch (error) {
        failed++;
        ctx.log(`${source}: výsledek ${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await ctx.db.transaction((tx) => writeOutcomes(tx, read));
    counts.fetched += read.length;
    counts.changed += read.filter((d) => d.outcome).length;
    counts.failed += failed;
    await ctx.progress?.(counts);
    ctx.log(`${source}: výsledek řízení — ${counts.fetched} rozhodnutí`);
  }
}
