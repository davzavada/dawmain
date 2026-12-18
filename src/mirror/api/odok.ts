import type { Queryable } from "../db/client";
import { foldTitle } from "../psp/opendata";

/**
 * ODok / eKLEP materials from the mirror (migration 0032): the catalogue the
 * odok_* tools search, and the materials of one sněmovní tisk (psp_get_tisk's
 * "Vládní fáze"). Each material carries the tisk it became, when the
 * record's psp field or the Chamber's tisk_eklep names one that exists.
 */

export const ODOK_PORTAL = "https://odok.gov.cz/portal/veklep/material";
export const odokMaterialUrl = (pid: string) => `${ODOK_PORTAL}/${encodeURIComponent(pid)}/`;

export interface OdokTiskLink {
  period: number;
  number: number;
  title: string;
  acts: string[];
  done: boolean;
}

export interface OdokMaterialSummary {
  pid: string;
  ref: string | null;
  type: string | null;
  typeName: string | null;
  status: string | null;
  statusName: string | null;
  title: string;
  author: string | null;
  authorName: string | null;
  created: string | null;
  modified: string;
  reviewUntil: string | null;
  amends: string[];
  tisk: OdokTiskLink | null;
  /** The record's own psp field when no tisk of the Chamber answers it (a wrong number). */
  pspClaimed: { period: number; number: number } | null;
  url: string;
}

export interface OdokMaterial extends OdokMaterialSummary {
  refAuthor: string | null;
  reviewers: string[];
  description: string | null;
  reason: string | null;
  keywords: string[];
  lawAreas: string[];
  attachments: Array<{ pid: string; type: string | null; type_name: string | null; name: string; size: number | null; modified: string | null }>;
  governmentProgram: string | null;
}

const SUMMARY_COLUMNS = `m.pid, m.ref, m.type, m.type_name, m.status, m.status_name, m.title, m.author, m.author_name,
  m.created::text, m.modified::text, m.review_until::text, m.amends, m.psp_period, m.psp_number,
  t.period AS t_period, t.number AS t_number, t.title AS t_title, t.acts AS t_acts, t.done AS t_done`;

// The tisk a material became: its own psp field, else the Chamber's tisk_eklep.
const TISK_JOIN = `LEFT JOIN LATERAL (
    SELECT t.period, t.number, t.title, t.acts, t.done FROM mirror.psp_tisk t
    WHERE (t.period = m.psp_period AND t.number = m.psp_number)
       OR t.id = (SELECT e.tisk_id FROM mirror.psp_eklep e WHERE e.pid = m.pid)
    ORDER BY (t.period = m.psp_period AND t.number = m.psp_number) DESC NULLS LAST
    LIMIT 1) t ON true`;

type SummaryRow = {
  pid: string;
  ref: string | null;
  type: string | null;
  type_name: string | null;
  status: string | null;
  status_name: string | null;
  title: string;
  author: string | null;
  author_name: string | null;
  created: string | null;
  modified: string;
  review_until: string | null;
  amends: string[];
  psp_period: number | null;
  psp_number: number | null;
  t_period: number | null;
  t_number: number | null;
  t_title: string | null;
  t_acts: string[] | null;
  t_done: boolean | null;
};

const iso = (value: string | null) => (value ? new Date(value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00")).toISOString() : null);

function summary(r: SummaryRow): OdokMaterialSummary {
  const tisk = r.t_period !== null && r.t_number !== null ? { period: Number(r.t_period), number: Number(r.t_number), title: r.t_title ?? "", acts: r.t_acts ?? [], done: Boolean(r.t_done) } : null;
  return {
    pid: r.pid,
    ref: r.ref,
    type: r.type,
    typeName: r.type_name,
    status: r.status,
    statusName: r.status_name,
    title: r.title,
    author: r.author,
    authorName: r.author_name,
    created: iso(r.created),
    modified: iso(r.modified)!,
    reviewUntil: iso(r.review_until),
    amends: r.amends ?? [],
    tisk,
    pspClaimed: !tisk && r.psp_period !== null && r.psp_number !== null ? { period: Number(r.psp_period), number: Number(r.psp_number) } : null,
    url: odokMaterialUrl(r.pid),
  };
}

export interface OdokSearchInput {
  /** Words that must all stand in the title, description, reason or keywords (folded). */
  query?: string;
  /** The material's type: NZ, NNV, NV, PNZ, NVZZ … */
  types?: string[];
  /** The předkladatel: its ODok code (MV, MSP) or words of its name. */
  author?: string;
  /** Status codes (K, CE, D …). */
  statuses?: string[];
  /** "273/2008": materials whose title names this act. */
  act?: string;
  /** The připomínkové řízení still open on this date (YYYY-MM-DD). */
  openOn?: string;
  /** Created from / to (YYYY-MM-DD). */
  from?: string;
  to?: string;
  limit: number;
  offset: number;
}

/** `%word%` for LIKE, its own % _ \\ escaped. Pure. */
const like = (word: string) => `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** The catalogue searched: every criterion given must hold; title matches first, then the newest change. */
export async function searchOdok(db: Queryable, input: OdokSearchInput): Promise<{ total: number; hits: OdokMaterialSummary[] }> {
  const params: unknown[] = [];
  const add = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const where: string[] = [];
  const words = input.query ? foldTitle(input.query).split(" ").filter((w) => w.length > 1).slice(0, 12) : [];
  for (const word of words) where.push(`m.text_folded LIKE ${add(like(word))}`);
  if (input.types?.length) where.push(`m.type = ANY(${add(input.types)}::text[])`);
  if (input.statuses?.length) where.push(`m.status = ANY(${add(input.statuses)}::text[])`);
  if (input.author?.trim()) {
    const a = input.author.trim();
    where.push(`(upper(m.author) = upper(${add(a)}) OR m.author_name ILIKE ${add(like(a))})`);
  }
  if (input.act) {
    const m = /(\d{1,4})\s*\/\s*(\d{4})/.exec(input.act);
    if (!m) return { total: 0, hits: [] };
    where.push(`${add(`${Number(m[1])}/${m[2]}`)} = ANY(m.amends)`);
  }
  if (input.openOn) where.push(`m.review_until >= ${add(input.openOn)}::date AND m.created < (${add(input.openOn)}::date + 1)`);
  if (input.from) where.push(`m.created >= ${add(input.from)}::date`);
  if (input.to) where.push(`m.created < (${add(input.to)}::date + 1)`);
  const filter = where.length ? where.join(" AND ") : "true";
  const total = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM mirror.odok_material m WHERE ${filter}`, [...params]);
  const titleFirst = words.length ? `(${words.map((w) => `m.title_folded LIKE ${add(like(w))}`).join(" AND ")}) DESC,` : "";
  const { rows } = await db.query<SummaryRow>(
    `SELECT ${SUMMARY_COLUMNS} FROM mirror.odok_material m ${TISK_JOIN}
     WHERE ${filter} ORDER BY ${titleFirst} m.modified DESC, m.pid LIMIT ${add(input.limit)} OFFSET ${add(input.offset)}`,
    params,
  );
  return { total: Number(total.rows[0].n), hits: rows.map(summary) };
}

/** One material whole; null when the catalogue does not hold it. */
export async function getOdokMaterial(db: Queryable, pid: string): Promise<OdokMaterial | null> {
  const { rows } = await db.query<
    SummaryRow & {
      ref_author: string | null;
      reviewers: string[];
      description: string | null;
      reason: string | null;
      keywords: string[];
      law_areas: string[];
      attachments: OdokMaterial["attachments"];
      government_program: string | null;
    }
  >(
    `SELECT ${SUMMARY_COLUMNS}, m.ref_author, m.reviewers, m.description, m.reason, m.keywords, m.law_areas, m.attachments, m.government_program::text
     FROM mirror.odok_material m ${TISK_JOIN} WHERE m.pid = $1`,
    [pid],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    ...summary(r),
    refAuthor: r.ref_author,
    reviewers: r.reviewers ?? [],
    description: r.description,
    reason: r.reason,
    keywords: r.keywords ?? [],
    lawAreas: r.law_areas ?? [],
    attachments: r.attachments ?? [],
    governmentProgram: r.government_program,
  };
}

/** The materials a sněmovní tisk came from or answers (návrh zákona, stanovisko vlády k poslaneckému návrhu …), oldest first. */
export async function odokForTisk(db: Queryable, period: number, number: number): Promise<OdokMaterialSummary[]> {
  const { rows } = await db.query<SummaryRow>(
    `WITH tisk AS (SELECT id, period, number FROM mirror.psp_tisk WHERE period = $1 AND number = $2)
     SELECT ${SUMMARY_COLUMNS} FROM mirror.odok_material m ${TISK_JOIN}
     WHERE (m.psp_period = $1 AND m.psp_number = $2)
        OR m.pid IN (SELECT e.pid FROM mirror.psp_eklep e JOIN tisk ON tisk.id = e.tisk_id)
     ORDER BY m.created NULLS LAST, m.pid`,
    [period, number],
  );
  return rows.map(summary);
}
