import type { Queryable } from "../db/client";
import type { MaterialRow } from "./opendata";

/** Writes of `mirror odok sync` (migration 0032). */

/**
 * Materials written in one statement (jsonb_to_recordset); a stored record
 * changed later than the one given is kept. The number of rows written.
 */
export async function upsertMaterials(db: Queryable, rows: MaterialRow[]): Promise<number> {
  if (!rows.length) return 0;
  const result = await db.query(
    `INSERT INTO mirror.odok_material (pid, ref, ref_author, type, type_name, status, status_name, title, author, author_name, created, modified,
       review_until, reviewers, description, reason, keywords, law_areas, amends, attachments, psp_period, psp_number, government_program, title_folded, text_folded, updated_at)
     SELECT m.pid, m.ref, m.ref_author, m.type, m.type_name, m.status, m.status_name, m.title, m.author, m.author_name, m.created::timestamptz, m.modified::timestamptz,
            m.review_until::timestamptz,
            coalesce((SELECT array_agg(x) FROM jsonb_array_elements_text(m.reviewers) x), '{}'),
            m.description, m.reason,
            coalesce((SELECT array_agg(x) FROM jsonb_array_elements_text(m.keywords) x), '{}'),
            coalesce((SELECT array_agg(x) FROM jsonb_array_elements_text(m.law_areas) x), '{}'),
            coalesce((SELECT array_agg(x) FROM jsonb_array_elements_text(m.amends) x), '{}'),
            m.attachments, m.psp_period, m.psp_number, m.government_program::date, m.title_folded, m.text_folded, now()
     FROM jsonb_to_recordset($1::jsonb) AS m(pid text, ref text, ref_author text, type text, type_name text, status text, status_name text, title text,
          author text, author_name text, created text, modified text, review_until text, reviewers jsonb, description text, reason text, keywords jsonb,
          law_areas jsonb, amends jsonb, attachments jsonb, psp_period int, psp_number int, government_program text, title_folded text, text_folded text)
     ON CONFLICT (pid) DO UPDATE SET ref = excluded.ref, ref_author = excluded.ref_author, type = excluded.type, type_name = excluded.type_name,
       status = excluded.status, status_name = excluded.status_name, title = excluded.title, author = excluded.author, author_name = excluded.author_name,
       created = excluded.created, modified = excluded.modified, review_until = excluded.review_until, reviewers = excluded.reviewers,
       description = excluded.description, reason = excluded.reason, keywords = excluded.keywords, law_areas = excluded.law_areas,
       amends = excluded.amends, attachments = excluded.attachments, psp_period = excluded.psp_period, psp_number = excluded.psp_number,
       government_program = excluded.government_program, title_folded = excluded.title_folded, text_folded = excluded.text_folded, updated_at = now()
     WHERE excluded.modified > mirror.odok_material.modified
     RETURNING 1 AS written`,
    [
      JSON.stringify(
        rows.map((m) => ({
          pid: m.pid,
          ref: m.ref,
          ref_author: m.refAuthor,
          type: m.type,
          type_name: m.typeName,
          status: m.status,
          status_name: m.statusName,
          title: m.title,
          author: m.author,
          author_name: m.authorName,
          created: m.created,
          modified: m.modified,
          review_until: m.reviewUntil,
          reviewers: m.reviewers,
          description: m.description,
          reason: m.reason,
          keywords: m.keywords,
          law_areas: m.lawAreas,
          amends: m.amends,
          attachments: m.attachments.map((a) => ({ pid: a.pid, type: a.type, type_name: a.typeName, name: a.name, size: a.size, modified: a.modified })),
          psp_period: m.pspPeriod,
          psp_number: m.pspNumber,
          government_program: m.governmentProgram,
          title_folded: m.titleFolded,
          text_folded: m.textFolded,
        })),
      ),
    ],
  );
  return result.rows.length;
}

export async function materialCount(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM mirror.odok_material");
  return Number(rows[0].n);
}

export async function startOdokRun(db: Queryable, years: string): Promise<number> {
  const { rows } = await db.query<{ id: number }>("INSERT INTO mirror.odok_run (years) VALUES ($1) RETURNING id", [years]);
  return Number(rows[0].id);
}

export async function finishOdokRun(db: Queryable, id: number, counts: { materials: number; changed: number }, error: string | null): Promise<void> {
  await db.query("UPDATE mirror.odok_run SET finished_at = now(), complete = $2, materials = $3, changed = $4, error = $5 WHERE id = $1", [
    id,
    error === null,
    counts.materials,
    counts.changed,
    error,
  ]);
}

export interface OdokStatus {
  materials: number;
  linked: number;
  newest: string | null;
  lastRun: { startedAt: string; finishedAt: string | null; complete: boolean; years: string | null; changed: number; error: string | null } | null;
  /** When a run last ended whole and without an error. */
  completeAt: string | null;
}

export async function odokStatus(db: Queryable): Promise<OdokStatus> {
  const { rows } = await db.query<{ materials: number; linked: number; newest: string | null }>(
    `SELECT (SELECT count(*)::int FROM mirror.odok_material) AS materials,
            (SELECT count(*)::int FROM mirror.odok_material m
              WHERE EXISTS (SELECT 1 FROM mirror.psp_tisk t WHERE t.period = m.psp_period AND t.number = m.psp_number)
                 OR EXISTS (SELECT 1 FROM mirror.psp_eklep e WHERE e.pid = m.pid)) AS linked,
            (SELECT max(modified)::text FROM mirror.odok_material) AS newest`,
  );
  const run = await db.query<{ started_at: string; finished_at: string | null; complete: boolean; years: string | null; changed: number; error: string | null }>(
    "SELECT started_at::text, finished_at::text, complete, years, changed, error FROM mirror.odok_run ORDER BY id DESC LIMIT 1",
  );
  const whole = await db.query<{ at: string | null }>("SELECT to_json(max(finished_at)) AS at FROM mirror.odok_run WHERE complete AND error IS NULL");
  const r = run.rows[0];
  return {
    materials: Number(rows[0].materials),
    linked: Number(rows[0].linked),
    newest: rows[0].newest,
    lastRun: r ? { startedAt: r.started_at, finishedAt: r.finished_at, complete: r.complete, years: r.years, changed: Number(r.changed), error: r.error } : null,
    completeAt: whole.rows[0]?.at ?? null,
  };
}
