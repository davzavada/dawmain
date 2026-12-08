import { gunzipSync } from "node:zlib";
import { contestedOf, CONTESTED_VERSION, type Contested } from "./contested";
import { courtRecord } from "./court-record";
import type { Queryable } from "./db/client";
import type { RunCounts } from "./db/store";
import type { ReindexContext } from "./reindex";
import type { MirrorSource } from "./types";

/**
 * `mirror contested`: decision_contested of every decision of a source that
 * has none, another text or an older extractor (migration 0025). No request
 * leaves the server. One transaction per batch, so it can stop and run again.
 */

const BATCH = 500;
/** The záhlaví (contested.ts reads 8 000 characters of it) and the start of the reasoning, where the first instance is told. */
const HEAD_CHARS = 22_000;
/** Between the keys of one row; no identifier key holds a space. */
const KEY_SEPARATOR = " ";

/** Replace what the given decisions review and record what it was derived from. */
export async function writeContested(tx: Queryable, decisions: Array<{ id: number; textSha: string | null; contested: Contested[] }>): Promise<void> {
  if (!decisions.length) return;
  const ids = decisions.map((d) => d.id);
  await tx.query("DELETE FROM mirror.decision_contested WHERE decision_id = ANY($1::bigint[])", [ids]);
  const rows = decisions.flatMap((d) => d.contested.map((c, i) => ({ id: d.id, ord: i + 1, c })));
  if (rows.length) {
    await tx.query(
      `INSERT INTO mirror.decision_contested (decision_id, ord, keys, reference, court, decided_on, kind, relation, via)
       SELECT id, ord, string_to_array(keys, $10), reference, court, decided_on::date, kind, relation, via
       FROM unnest($1::bigint[], $2::smallint[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[])
         AS x (id, ord, keys, reference, court, decided_on, kind, relation, via)`,
      [
        rows.map((r) => r.id),
        rows.map((r) => r.ord),
        rows.map((r) => r.c.keys.join(KEY_SEPARATOR)),
        rows.map((r) => r.c.reference),
        rows.map((r) => r.c.court),
        rows.map((r) => r.c.decidedOn),
        rows.map((r) => r.c.kind),
        rows.map((r) => r.c.relation),
        rows.map((r) => r.c.via),
        KEY_SEPARATOR,
      ],
    );
  }
  await tx.query(
    `INSERT INTO mirror.contested_state (decision_id, text_sha256, version)
     SELECT id, sha, $3::int FROM unnest($1::bigint[], $2::text[]) AS x (id, sha)
     ON CONFLICT (decision_id) DO UPDATE SET text_sha256 = EXCLUDED.text_sha256, version = EXCLUDED.version, done_at = now()`,
    [ids, decisions.map((d) => d.textSha), CONTESTED_VERSION],
  );
}

/** `limit`: at most this many decisions (a pilot). */
export async function contestedSource(ctx: ReindexContext, source: MirrorSource, counts: RunCounts, limit = Infinity): Promise<void> {
  let lastId = 0;
  const start = counts.fetched + counts.failed;
  for (;;) {
    if (ctx.shouldStop?.()) return;
    const { rows } = await ctx.db.query<{
      id: string;
      text_sha256: string | null;
      head: string | null;
      sections: Array<{ kind: string; start: number; end: number }> | string | null;
      source_meta: Record<string, unknown> | null;
      gz: Uint8Array | null;
    }>(
      `SELECT d.id, d.text_sha256, substr(t.body, 1, $5) AS head, st.sections, d.source_meta, ${source === "justice" ? "r.gz" : "NULL::bytea AS gz"}
       FROM mirror.decision d
       LEFT JOIN mirror.decision_text t ON t.decision_id = d.id
       LEFT JOIN mirror.decision_structure st ON st.decision_id = d.id
       LEFT JOIN mirror.contested_state s ON s.decision_id = d.id
       ${source === "justice" ? "LEFT JOIN mirror.decision_raw r ON r.decision_id = d.id AND r.status BETWEEN 200 AND 299" : ""}
       WHERE d.source = $1 AND d.id > $2
         AND (s.decision_id IS NULL OR s.version <> $3 OR s.text_sha256 IS DISTINCT FROM d.text_sha256)
       ORDER BY d.id LIMIT $4`,
      [source, lastId, CONTESTED_VERSION, BATCH, HEAD_CHARS],
    );
    if (rows.length === 0) return;
    const room = limit - (counts.fetched + counts.failed - start);
    if (room <= 0) return;
    const read: Array<{ id: number; textSha: string | null; contested: Contested[] }> = [];
    let failed = 0;
    for (const r of rows.slice(0, room)) {
      const id = Number(r.id);
      lastId = id;
      try {
        const raw = r.gz?.length ? gunzipSync(r.gz) : null;
        const sections = typeof r.sections === "string" ? (JSON.parse(r.sections) as Array<{ kind: string; start: number; end: number }>) : r.sections;
        read.push({ id, textSha: r.text_sha256, contested: contestedOf({ source, text: r.head, sections, meta: courtRecord(source, r.source_meta, raw) }) });
      } catch (error) {
        failed++;
        ctx.log(`${source}: napadená rozhodnutí ${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await ctx.db.transaction((tx) => writeContested(tx, read));
    counts.fetched += read.length;
    counts.changed += read.filter((d) => d.contested.length).length;
    counts.failed += failed;
    await ctx.progress?.(counts);
    ctx.log(`${source}: napadená rozhodnutí — ${counts.fetched} rozhodnutí`);
  }
}
