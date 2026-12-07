import { gunzipSync } from "node:zlib";
import type { Queryable } from "./db/client";
import type { RunCounts } from "./db/store";
import { buildDictionary, judgesOf, JUDGES_VERSION, type Judge, type JudgeDictionary } from "./judges";
import type { ReindexContext } from "./reindex";
import type { Section } from "./structure";
import type { MirrorSource } from "./types";

/**
 * `mirror judges`: decision_judge of every decision of a source whose
 * judge_state is missing, from another text or an older extractor
 * (migration 0023). No request leaves the server. One transaction per batch
 * of decisions, so it can stop and run again.
 *
 * The záhlaví names the bench in the genitive; the names in the nominative
 * come from signatures and the courts' records. So the first run over a
 * source resolves a bench only against the decision's own signature, and a
 * second one (`--pending`, after the names are counted) resolves the rest
 * against every name the mirror has seen (judge_name).
 */

const BATCH = 200;
/** The záhlaví is read at least this far: some are marked shorter than their opening sentence. */
const HEAD_MIN = 600;
/** Without a marked záhlaví the opening sentence is looked for this far. */
const HEAD_FALLBACK = 2500;
/** A signature seen this many times or fewer may be a slip of a known name; `--pending` reads its decision again. */
const RARE_SIGNATURE = 3;

/** The záhlaví and the end of the decision proper (before the odlišná stanoviska), from the stored sections. Pure. */
export function judgeSpans(body: string, sections: Section[] | null): { head: string; mainEnd: number } {
  const zahlavi = sections?.find((s) => s.kind === "zahlavi");
  const head = zahlavi
    ? body.slice(zahlavi.start, Math.max(zahlavi.end, Math.min(body.length, zahlavi.start + HEAD_MIN)))
    : body.slice(0, HEAD_FALLBACK);
  const dissents = (sections ?? []).filter((s) => s.kind === "stanovisko").map((s) => s.start);
  return { head, mainEnd: dissents.length ? Math.min(...dissents) : body.length };
}

/**
 * The court's record of a decision the way metadataJudges reads it. justice.cz
 * names its judge ("solver") in the finaldoc kept in decision_raw; the mirror
 * stores source_meta for few of its decisions. Pure.
 */
export function judgeMeta(source: MirrorSource, sourceMeta: Record<string, unknown> | null, raw: Uint8Array | null): Record<string, unknown> | null {
  if (source !== "justice" || !raw?.length) return sourceMeta;
  try {
    const doc = JSON.parse(Buffer.from(raw).toString("utf8")) as { metadata?: { solver?: unknown } };
    return doc.metadata?.solver ? { document: { solver: doc.metadata.solver } } : sourceMeta;
  } catch {
    return sourceMeta;
  }
}

/** Replace the judges of the given decisions and record what they came from — one statement each for a whole batch. */
export async function writeJudges(tx: Queryable, decisions: Array<{ id: number; textSha: string | null; judges: Judge[] }>): Promise<void> {
  if (!decisions.length) return;
  const ids = decisions.map((d) => d.id);
  await tx.query("DELETE FROM mirror.decision_judge WHERE decision_id = ANY($1::bigint[])", [ids]);
  const rows = decisions.flatMap((d) => d.judges.map((judge, i) => ({ id: d.id, ord: i + 1, judge })));
  if (rows.length) {
    await tx.query(
      `INSERT INTO mirror.decision_judge (decision_id, ord, name, name_key, surname_key, role, rapporteur, via, resolved)
       SELECT * FROM unnest($1::bigint[], $2::smallint[], $3::text[], $4::text[], $5::text[], $6::text[], $7::boolean[], $8::text[], $9::boolean[])`,
      [
        rows.map((r) => r.id),
        rows.map((r) => r.ord),
        rows.map((r) => r.judge.name),
        rows.map((r) => r.judge.key),
        rows.map((r) => r.judge.key.split(" ")[0]),
        rows.map((r) => r.judge.role),
        rows.map((r) => r.judge.rapporteur),
        rows.map((r) => r.judge.via),
        rows.map((r) => r.judge.resolved),
      ],
    );
  }
  await tx.query(
    `INSERT INTO mirror.judge_state (decision_id, text_sha256, version)
     SELECT *, $3::int FROM unnest($1::bigint[], $2::text[])
     ON CONFLICT (decision_id) DO UPDATE SET text_sha256 = EXCLUDED.text_sha256, version = EXCLUDED.version, done_at = now()`,
    [ids, decisions.map((d) => d.textSha), JUDGES_VERSION],
  );
}

/**
 * Count the names the mirror has in the nominative (signatures and court
 * records, every source) into judge_name, and return them as the dictionary.
 * A name resolved from a záhlaví is not counted: it came from the dictionary.
 */
export async function refreshJudgeNames(db: { transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> }): Promise<{ dictionary: JudgeDictionary; names: number }> {
  const rows = await db.transaction(async (tx) => {
    await tx.query("DELETE FROM mirror.judge_name");
    const { rows } = await tx.query<{ name: string; seen: number }>(
      `INSERT INTO mirror.judge_name (name_key, name, seen)
       SELECT name_key, mode() WITHIN GROUP (ORDER BY name), count(*)::int
       FROM mirror.decision_judge WHERE resolved AND via IN ('podpis', 'metadata') GROUP BY name_key
       RETURNING name, seen`,
    );
    return rows;
  });
  return { dictionary: buildDictionary(rows.map((r) => ({ words: r.name.split(" "), count: Number(r.seen) }))), names: rows.length };
}

export interface JudgesOptions {
  /** At most this many decisions (a pilot). */
  limit?: number;
  /**
   * Instead of the new and stale decisions: those a fuller dictionary may
   * read better — a bench member unresolved, or a signature seen so rarely
   * that it may be a slip of a known name.
   */
  pending?: boolean;
}

export async function judgesSource(ctx: ReindexContext, source: MirrorSource, dictionary: JudgeDictionary, counts: RunCounts, options: JudgesOptions = {}): Promise<void> {
  const limit = options.limit ?? Infinity;
  const stale = `(s.decision_id IS NULL OR s.version <> $3 OR s.text_sha256 IS DISTINCT FROM d.text_sha256)`;
  const pending = `s.version = $3 AND EXISTS (
        SELECT 1 FROM mirror.decision_judge j LEFT JOIN mirror.judge_name n ON n.name_key = j.name_key
        WHERE j.decision_id = d.id AND (NOT j.resolved OR (j.via = 'podpis' AND coalesce(n.seen, 0) <= ${RARE_SIGNATURE})))`;
  let lastId = 0;
  const start = counts.fetched + counts.failed;
  for (;;) {
    if (ctx.shouldStop?.()) return;
    const { rows } = await ctx.db.query<{
      id: string;
      text_sha256: string | null;
      body: string;
      sections: Section[] | string | null;
      source_meta: Record<string, unknown> | null;
      gz: Uint8Array | null;
    }>(
      `SELECT d.id, d.text_sha256, t.body, st.sections, d.source_meta, ${source === "justice" ? "r.gz" : "NULL::bytea AS gz"}
       FROM mirror.decision d JOIN mirror.decision_text t ON t.decision_id = d.id
       LEFT JOIN mirror.decision_structure st ON st.decision_id = d.id
       LEFT JOIN mirror.judge_state s ON s.decision_id = d.id
       ${source === "justice" ? "LEFT JOIN mirror.decision_raw r ON r.decision_id = d.id AND r.status BETWEEN 200 AND 299" : ""}
       WHERE d.source = $1 AND d.id > $2 AND ${options.pending ? pending : stale}
       ORDER BY d.id LIMIT $4`,
      [source, lastId, JUDGES_VERSION, BATCH],
    );
    if (rows.length === 0) return;
    const room = limit - (counts.fetched + counts.failed - start);
    if (room <= 0) return;
    const read: Array<{ id: number; textSha: string | null; judges: Judge[] }> = [];
    let failed = 0;
    for (const r of rows.slice(0, room)) {
      const id = Number(r.id);
      lastId = id;
      try {
        const sections = typeof r.sections === "string" ? (JSON.parse(r.sections) as Section[]) : r.sections;
        const raw = r.gz?.length ? gunzipSync(r.gz) : null;
        const { judges } = judgesOf({ source, body: r.body, ...judgeSpans(r.body, sections), meta: judgeMeta(source, r.source_meta, raw), dictionary });
        read.push({ id, textSha: r.text_sha256, judges });
      } catch (error) {
        failed++;
        ctx.log(`${source}: soudci ${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await ctx.db.transaction((tx) => writeJudges(tx, read));
    counts.fetched += read.length;
    counts.changed += read.filter((d) => d.judges.length).length;
    counts.failed += failed;
    await ctx.progress?.(counts);
    ctx.log(`${source}: soudci — ${counts.fetched} rozhodnutí`);
  }
}
