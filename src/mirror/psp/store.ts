import type { Queryable } from "../db/client";
import { foldTitle, type PartRow, type TiskRow } from "./opendata";

/** Writes of `mirror psp sync` (migration 0031): batched through unnest, like the e-Sbírka store. */

export async function upsertTisky(db: Queryable, rows: TiskRow[]): Promise<void> {
  if (!rows.length) return;
  await db.query(
    `INSERT INTO mirror.psp_tisk (id, period, number, kind, kind_name, title, full_title, submitted, distributed, state_id, state, done, acts, meta, mark, title_folded, updated_at)
     SELECT t.id, t.period, t.number, t.kind, t.kind_name, t.title, t.full_title, t.submitted::date, t.distributed::timestamp, t.state_id, t.state, t.done,
            coalesce((SELECT array_agg(a) FROM jsonb_array_elements_text(t.acts) a), '{}'), t.meta, t.mark, t.title_folded, now()
     FROM jsonb_to_recordset($1::jsonb) AS t(id int, period int, number int, kind int, kind_name text, title text, full_title text, submitted text,
          distributed text, state_id int, state text, done boolean, acts jsonb, meta jsonb, mark text, title_folded text)
     ON CONFLICT (id) DO UPDATE SET period = excluded.period, number = excluded.number, kind = excluded.kind, kind_name = excluded.kind_name,
       title = excluded.title, full_title = excluded.full_title, submitted = excluded.submitted, distributed = excluded.distributed,
       state_id = excluded.state_id, state = excluded.state, done = excluded.done, acts = excluded.acts, meta = excluded.meta,
       mark = excluded.mark, title_folded = excluded.title_folded,
       updated_at = CASE WHEN mirror.psp_tisk.mark = excluded.mark THEN mirror.psp_tisk.updated_at ELSE now() END`,
    [
      JSON.stringify(
        rows.map((t) => ({
          id: t.id,
          period: t.period,
          number: t.number,
          kind: t.kind,
          kind_name: t.kindName,
          title: t.title,
          full_title: t.fullTitle,
          submitted: t.submitted,
          distributed: t.distributed,
          state_id: t.stateId,
          state: t.state,
          done: t.done,
          acts: t.acts,
          meta: t.meta,
          mark: t.mark,
          title_folded: foldTitle(`${t.title} ${t.fullTitle ?? ""}`),
        })),
      ),
    ],
  );
}

/** The following tisky of `tiskIds`, replaced whole. */
export async function replaceParts(db: Queryable, tiskIds: number[], rows: PartRow[]): Promise<void> {
  if (!tiskIds.length) return;
  await db.query("DELETE FROM mirror.psp_part WHERE tisk_id = ANY($1::int[])", [tiskIds]);
  if (!rows.length) return;
  await db.query(
    `INSERT INTO mirror.psp_part (tisk_id, part, suffix, kind, kind_name, title, full_title, distributed, result, title_folded)
     SELECT p.tisk_id, p.part, p.suffix, p.kind, p.kind_name, p.title, p.full_title, p.distributed::timestamp, p.result, p.title_folded
     FROM jsonb_to_recordset($1::jsonb) AS p(tisk_id int, part int, suffix text, kind int, kind_name text, title text, full_title text,
          distributed text, result text, title_folded text)
     ON CONFLICT DO NOTHING`,
    [
      JSON.stringify(
        rows.map((p) => ({
          tisk_id: p.tiskId,
          part: p.part,
          suffix: p.suffix,
          kind: p.kind,
          kind_name: p.kindName,
          title: p.title,
          full_title: p.fullTitle,
          distributed: p.distributed,
          result: p.result,
          title_folded: foldTitle(`${p.title} ${p.fullTitle ?? ""}`),
        })),
      ),
    ],
  );
}

/** The tisk_eklep links, replaced whole (some 1 900 rows). */
export async function replaceEklep(db: Queryable, rows: Array<{ pid: string; tiskId: number }>): Promise<void> {
  await db.query("DELETE FROM mirror.psp_eklep");
  if (!rows.length) return;
  await db.query(
    `INSERT INTO mirror.psp_eklep (pid, tisk_id)
     SELECT e.pid, e.tisk_id FROM jsonb_to_recordset($1::jsonb) AS e(pid text, tisk_id int)
     WHERE EXISTS (SELECT 1 FROM mirror.psp_tisk t WHERE t.id = e.tisk_id)
     ON CONFLICT (pid) DO NOTHING`,
    [JSON.stringify(rows.map((e) => ({ pid: e.pid, tisk_id: e.tiskId })))],
  );
}

/** Stored tisk id → its mark. */
export async function storedMarks(db: Queryable): Promise<Map<number, string>> {
  const { rows } = await db.query<{ id: number; mark: string }>("SELECT id, mark FROM mirror.psp_tisk");
  return new Map(rows.map((r) => [Number(r.id), r.mark]));
}

export interface ActsChange {
  id: number;
  period: number;
  number: number;
  before: string[];
  after: string[];
}

/**
 * The Sbírka numbers of the stored tisky set to those of `rows` where they
 * differ, nothing else of a row touched: its mark stands, so its pages are
 * not fetched again. `dryRun` only lists what would change. Run twice, the
 * second run changes nothing.
 *
 * A tisk's mark is the hash of its open-data rows, so numbers read anew from
 * the same rows (a corrected reading, a number e-Sbírka's copy now confirms)
 * never reach a stored tisk through upsertTisky alone.
 */
export async function rewriteActs(db: Queryable, rows: Array<Pick<TiskRow, "id" | "acts">>, dryRun = false): Promise<ActsChange[]> {
  if (!rows.length) return [];
  const read = `SELECT n.id, coalesce((SELECT array_agg(a) FROM jsonb_array_elements_text(n.acts) a), '{}') AS acts
                FROM jsonb_to_recordset($1::jsonb) AS n(id int, acts jsonb)`;
  const params = [JSON.stringify(rows.map((t) => ({ id: t.id, acts: t.acts })))];
  const { rows: differing } = await db.query<{ id: number; period: number; number: number; before: string[]; after: string[] }>(
    `WITH n AS (${read})
     SELECT t.id, t.period, t.number, t.acts AS before, n.acts AS after
     FROM mirror.psp_tisk t JOIN n ON n.id = t.id
     WHERE t.acts IS DISTINCT FROM n.acts ORDER BY t.period DESC, t.number`,
    params,
  );
  if (differing.length && !dryRun) {
    await db.query(
      `WITH n AS (${read})
       UPDATE mirror.psp_tisk t SET acts = n.acts FROM n WHERE n.id = t.id AND t.acts IS DISTINCT FROM n.acts`,
      params,
    );
  }
  return differing.map((r) => ({ id: Number(r.id), period: Number(r.period), number: Number(r.number), before: r.before, after: r.after }));
}

/**
 * Of `numbers` ("222/2026"), those e-Sbírka's copy (mirror.esb_act, migration
 * 0030) holds an act under, in the Sbírka zákonů or the Sbírka mezinárodních
 * smluv — the open data do not say which of the two a number is of. null when
 * the copy holds no act at all (a mirror without e-Sbírka): nothing to check against.
 */
export async function actsInEsbirka(db: Queryable, numbers: string[]): Promise<Set<string> | null> {
  const { rows: held } = await db.query("SELECT 1 FROM mirror.esb_act LIMIT 1");
  if (!held.length) return null;
  const ids = numbers.flatMap((n) => {
    const [number, year] = n.split("/");
    return [`sb/${year}/${number}`, `sm/${year}/${number}`];
  });
  const { rows } = await db.query<{ id: string }>("SELECT id FROM mirror.esb_act WHERE id = ANY($1::text[])", [ids]);
  return new Set(
    rows.map((r) => {
      const [, year, number] = r.id.split("/");
      return `${number}/${year}`;
    }),
  );
}

export async function deleteTisky(db: Queryable, ids: number[]): Promise<void> {
  if (ids.length) await db.query("DELETE FROM mirror.psp_tisk WHERE id = ANY($1::int[])", [ids]);
}

export interface DueTisk {
  id: number;
  period: number;
  number: number;
  mark: string;
  parts: number[];
}

/** Tisky whose pages are missing or older than their open-data rows: the newest periods and numbers first. */
export async function dueTisky(db: Queryable, limit: number | null, only?: Array<{ period: number; number: number }>): Promise<DueTisk[]> {
  const select = `SELECT t.id, t.period, t.number, t.mark, (SELECT array_agg(DISTINCT p.part) FROM mirror.psp_part p WHERE p.tisk_id = t.id) AS parts
                  FROM mirror.psp_tisk t`;
  const { rows } = only
    ? await db.query<{ id: number; period: number; number: number; mark: string; parts: number[] | null }>(
        `${select} WHERE (t.period, t.number) IN (SELECT * FROM unnest($1::int[], $2::int[])) ORDER BY t.period DESC, t.number DESC`,
        [only.map((o) => o.period), only.map((o) => o.number)],
      )
    : await db.query<{ id: number; period: number; number: number; mark: string; parts: number[] | null }>(
        `${select} WHERE t.crawled_as IS DISTINCT FROM t.mark ORDER BY t.period DESC, t.number DESC LIMIT $1`,
        [limit ?? 1_000_000],
      );
  return rows.map((r) => ({ id: Number(r.id), period: Number(r.period), number: Number(r.number), mark: r.mark, parts: (r.parts ?? []).map(Number) }));
}

export async function savePage(db: Queryable, page: { url: string; tiskId: number; status: number; html: string | null }): Promise<void> {
  await db.query(
    `INSERT INTO mirror.psp_page (url, tisk_id, status, html, fetched_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (url) DO UPDATE SET tisk_id = excluded.tisk_id, status = excluded.status, html = excluded.html, fetched_at = now()`,
    [page.url, page.tiskId, page.status, page.html],
  );
}

export async function markCrawled(db: Queryable, id: number, mark: string): Promise<void> {
  await db.query("UPDATE mirror.psp_tisk SET crawled_as = $2, crawled_at = now() WHERE id = $1", [id, mark]);
}

/** Of `ids`, the documents not stored yet. */
export async function missingDocs(db: Queryable, ids: number[]): Promise<number[]> {
  if (!ids.length) return [];
  const { rows } = await db.query<{ id: number }>("SELECT id FROM mirror.psp_doc WHERE id = ANY($1::int[])", [ids]);
  const have = new Set(rows.map((r) => Number(r.id)));
  return ids.filter((id) => !have.has(id));
}

export interface DocInput {
  id: number;
  url: string;
  format: string;
  pages: number | null;
  text: string | null;
  error: { kind: string; message: string; hint: string } | null;
  bytes: number | null;
  windows: Array<{ from: number; to: number; text: string; warnings: string[] }>;
}

export async function saveDoc(db: Queryable, doc: DocInput): Promise<void> {
  await db.query(
    `INSERT INTO mirror.psp_doc (id, url, format, pages, text, error, bytes, fetched_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (id) DO UPDATE SET url = excluded.url, format = excluded.format, pages = excluded.pages, text = excluded.text,
       error = excluded.error, bytes = excluded.bytes, fetched_at = now()`,
    [doc.id, doc.url, doc.format, doc.pages, doc.text, doc.error ? JSON.stringify(doc.error) : null, doc.bytes],
  );
  await db.query("DELETE FROM mirror.psp_doc_window WHERE doc_id = $1", [doc.id]);
  for (const w of doc.windows) {
    await db.query("INSERT INTO mirror.psp_doc_window (doc_id, from_page, to_page, text, warnings) VALUES ($1, $2, $3, $4, $5)", [doc.id, w.from, w.to, w.text, w.warnings]);
  }
}

export interface PspRunCounts {
  tisky: number;
  crawled: number;
  pages: number;
  docs: number;
}

export async function startRun(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ id: number }>("INSERT INTO mirror.psp_run DEFAULT VALUES RETURNING id");
  return Number(rows[0].id);
}

export async function finishRun(db: Queryable, id: number, counts: PspRunCounts, error: string | null): Promise<void> {
  await db.query(
    "UPDATE mirror.psp_run SET finished_at = now(), complete = $2, tisky = $3, crawled = $4, pages = $5, docs = $6, error = $7 WHERE id = $1",
    [id, error === null, counts.tisky, counts.crawled, counts.pages, counts.docs, error],
  );
}

export interface PspStatus {
  tisky: number;
  crawled: number;
  due: number;
  pages: number;
  docs: number;
  unreadable: number;
  lastRun: { startedAt: string; finishedAt: string | null; complete: boolean; crawled: number; error: string | null } | null;
  /** When a run last ended whole and without an error. */
  completeAt: string | null;
}

export async function pspStatus(db: Queryable): Promise<PspStatus> {
  const { rows } = await db.query<{ tisky: number; crawled: number; due: number; pages: number; docs: number; unreadable: number }>(
    `SELECT (SELECT count(*)::int FROM mirror.psp_tisk) AS tisky,
            (SELECT count(*)::int FROM mirror.psp_tisk WHERE crawled_as IS NOT NULL) AS crawled,
            (SELECT count(*)::int FROM mirror.psp_tisk WHERE crawled_as IS DISTINCT FROM mark) AS due,
            (SELECT count(*)::int FROM mirror.psp_page) AS pages,
            (SELECT count(*)::int FROM mirror.psp_doc) AS docs,
            (SELECT count(*)::int FROM mirror.psp_doc WHERE error IS NOT NULL) AS unreadable`,
  );
  const run = await db.query<{ started_at: string; finished_at: string | null; complete: boolean; crawled: number; error: string | null }>(
    "SELECT started_at::text, finished_at::text, complete, crawled, error FROM mirror.psp_run ORDER BY id DESC LIMIT 1",
  );
  const c = rows[0];
  const whole = await db.query<{ at: string | null }>("SELECT to_json(max(finished_at)) AS at FROM mirror.psp_run WHERE complete AND error IS NULL");
  const r = run.rows[0];
  return {
    tisky: Number(c.tisky),
    crawled: Number(c.crawled),
    due: Number(c.due),
    pages: Number(c.pages),
    docs: Number(c.docs),
    unreadable: Number(c.unreadable),
    lastRun: r ? { startedAt: r.started_at, finishedAt: r.finished_at, complete: r.complete, crawled: Number(r.crawled), error: r.error } : null,
    completeAt: whole.rows[0]?.at ?? null,
  };
}
