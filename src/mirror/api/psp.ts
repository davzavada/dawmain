import type { Queryable } from "../db/client";
import { foldTitle } from "../psp/opendata";

/**
 * Sněmovní tisky from the mirror (migration 0031), answered in the shapes
 * src/sources/psp.ts reads psp.cz in — so psp_search, psp_get_tisk and
 * psp_get_text parse and render the mirror's answers as they do the site's.
 *
 *   page       the HTML of historie.sqw / tiskt.sqw as psp.cz served it
 *   document   an attached file's text as extractDocument gives it (a PDF
 *              by the window of pages asked)
 *   search     the tisky.sqw search: title, number, Sbírka number, period,
 *              druh, pending — as PspSearchResult
 *
 * What the mirror does not hold is null: the caller asks psp.cz.
 */

export async function pspPage(db: Queryable, url: string): Promise<{ status: number; html: string | null } | null> {
  const { rows } = await db.query<{ status: number; html: string | null }>("SELECT status, html FROM mirror.psp_page WHERE url = $1", [url]);
  return rows[0] ? { status: Number(rows[0].status), html: rows[0].html } : null;
}

export type PspDocAnswer =
  | { url: string; format: string; text: string; pdf?: { pages: number; range: [number, number]; warnings: string[] } }
  | { error: { kind: string; message: string; hint: string } };

/** The pages of a converted window, one string each, or null when the markers do not count them. Pure. */
export function splitPages(text: string, pages: number): string[] | null {
  const parts = text.split(/\n\n(?=⟦s\. [^⟧\n]{0,24}⟧)/);
  return parts.length === pages && parts.every((p) => p.startsWith("⟦s. ")) ? parts : null;
}

/** One document, or the window [from, to] of a PDF; null when the mirror does not hold it (or not that window). */
export async function pspDocument(db: Queryable, id: number, range: [number, number]): Promise<PspDocAnswer | null> {
  const { rows } = await db.query<{ url: string; format: string; pages: number | null; text: string | null; error: { kind: string; message: string; hint: string } | null }>(
    "SELECT url, format, pages, text, error FROM mirror.psp_doc WHERE id = $1",
    [id],
  );
  const doc = rows[0];
  if (!doc) return null;
  if (doc.error) return { error: doc.error };
  if (doc.format !== "pdf") return { url: doc.url, format: doc.format, text: doc.text ?? "" };
  const pages = Number(doc.pages);
  const [from, askedTo] = range;
  // Past the last page there is nothing to read: the converter answers an empty text with from > to.
  if (from > pages) return { url: doc.url, format: "pdf", text: "", pdf: { pages, range: [from, from - 1], warnings: [] } };
  const to = Math.min(askedTo, pages);
  const windows = await db.query<{ from_page: number; to_page: number; text: string; warnings: string[] }>(
    "SELECT from_page, to_page, text, warnings FROM mirror.psp_doc_window WHERE doc_id = $1 AND from_page <= $3 AND to_page >= $2 ORDER BY from_page",
    [id, from, to],
  );
  const list = windows.rows.map((w) => ({ from: Number(w.from_page), to: Number(w.to_page), text: w.text, warnings: w.warnings }));
  if (!list.length || list[0].from > from || list[list.length - 1].to < to) return null;
  // The window asked for exactly: as it was converted.
  if (list.length === 1 && list[0].from === from && list[0].to === to) {
    return { url: doc.url, format: "pdf", text: list[0].text, pdf: { pages, range: [from, to], warnings: list[0].warnings } };
  }
  // Another range: cut out of the windows page by page, where their markers count the pages.
  const texts: string[] = [];
  const warnings = new Set<string>();
  for (const w of list) {
    const split = splitPages(w.text, w.to - w.from + 1);
    if (!split) return null;
    for (let page = Math.max(from, w.from); page <= Math.min(to, w.to); page++) texts.push(split[page - w.from]);
    for (const warning of w.warnings) warnings.add(warning);
  }
  return { url: doc.url, format: "pdf", text: texts.join("\n\n"), pdf: { pages, range: [from, to], warnings: [...warnings] } };
}

// ───────────────────────────────────────────────────────────── search

/** Druh tisku → the search form's checkboxes (src/sources/psp.ts PSP_TYPES); a tisk of no listed kind is "other". */
const MAIN_KINDS: Record<string, number[]> = {
  bills: [1, 2, 16, 25, 34, 49],
  treaties: [4, 27],
  budgets: [3],
  eu_documents: [41, 45, 46, 47],
  interpellations: [6, 17, 26, 38],
  reports: [5, 18, 22, 23, 30, 31],
};
const PART_KINDS: Record<string, number[]> = {
  government_opinions: [7],
  counter_reports: [9],
  committee_resolutions: [8, 50],
  amendments: [10],
  other_opinions: [13, 14],
};

export interface PspMirrorSearchInput {
  query?: string;
  number?: number;
  part?: number;
  /** "221/2006": the tisk the act came from, in any period. */
  act?: string;
  period: number;
  types?: string[];
  onlyPending?: boolean;
  /** Hits wanted at most (the rest is counted). */
  needed: number;
}

export interface PspMirrorHit {
  period: number;
  number: number;
  part: number;
  title: string;
  cells: string[];
  url: string;
}

const ORIGIN = "https://www.psp.cz";

/** The kinds a set of checkboxes takes in: main tisky and following ones apart; "other" = every kind not listed. Pure. */
export function kindsOf(types: string[] | undefined): { main: number[] | "all"; part: number[] | "all" } {
  if (!types?.length || (Object.keys(MAIN_KINDS).every((t) => types.includes(t)) && Object.keys(PART_KINDS).every((t) => types.includes(t)) && types.includes("other"))) {
    return { main: "all", part: "all" };
  }
  const main = types.flatMap((t) => MAIN_KINDS[t] ?? []);
  const part = types.flatMap((t) => PART_KINDS[t] ?? []);
  return { main, part };
}

/** Tisky as the site's search lists them: one row a tisk (n/0) and one a following tisk (n/1 …), by period and number. */
export async function searchPspMirror(db: Queryable, input: PspMirrorSearchInput): Promise<{ total: number; hits: PspMirrorHit[] }> {
  const params: unknown[] = [];
  const add = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const where: string[] = [];
  if (input.act) {
    const m = /(\d{1,4})\s*\/\s*(\d{4})/.exec(input.act);
    if (!m) return { total: 0, hits: [] };
    where.push(`${add(`${Number(m[1])}/${m[2]}`)} = ANY(t.acts)`);
  } else {
    where.push(`t.period = ${add(input.period)}`);
  }
  if (input.number !== undefined) where.push(`t.number = ${add(input.number)}`);
  if (input.onlyPending) where.push("NOT t.done");
  const folded = input.query?.trim() ? foldTitle(input.query) : null;
  const kinds = kindsOf(input.types);
  const otherToo = (input.types ?? []).includes("other");
  const kindFilter = (column: string, list: number[] | "all", known: number[]) => {
    if (list === "all") return "true";
    const own = `${column} = ANY(${add(list)}::int[])`;
    return otherToo ? `(${own} OR ${column} IS NULL OR NOT ${column} = ANY(${add(known)}::int[]))` : own;
  };
  const knownMain = Object.values(MAIN_KINDS).flat();
  const knownPart = Object.values(PART_KINDS).flat();
  const titleMain = folded ? `t.title_folded LIKE ${add(`%${folded}%`)}` : "true";
  // As on the site: a tisk whose title matches is listed with its following tisky (11/0, then 11/1 "Stanovisko vlády k tisku 11/0").
  const titlePart = folded ? `(t.title_folded LIKE ${add(`%${folded}%`)} OR p.title_folded LIKE $${params.length})` : "true";
  const partFilter = input.part !== undefined ? `p.part = ${add(input.part)}` : "true";
  const mainPart = input.part !== undefined && input.part !== 0 ? "false" : "true";
  // The Sbírka lookup is the "Návrhy zákonů" tab of the form: the bill alone, no following tisky (captured 2026-10).
  const partsToo = input.act ? "false" : "true";
  const sql = `
    WITH t AS (SELECT * FROM mirror.psp_tisk t WHERE ${where.join(" AND ")})
    SELECT t.period, t.number, 0 AS part, t.title, t.kind_name, t.state, t.done, t.acts, (t.meta->>'eu')::boolean AS eu, null::text AS result, 0 AS sort
      FROM t WHERE ${mainPart} AND ${titleMain} AND ${kindFilter("t.kind", kinds.main, knownMain)}
    UNION ALL
    SELECT t.period, t.number, p.part, p.title, p.kind_name, null, t.done, t.acts, false, p.result, 1
      FROM t JOIN mirror.psp_part p ON p.tisk_id = t.id
      WHERE ${partsToo} AND p.part > 0 AND ${partFilter} AND ${titlePart} AND ${kindFilter("p.kind", kinds.part, knownPart)}
    ORDER BY period DESC, number, sort, part`;
  const { rows } = await db.query<{
    period: number;
    number: number;
    part: number;
    title: string;
    kind_name: string | null;
    state: string | null;
    done: boolean;
    acts: string[];
    eu: boolean | null;
    result: string | null;
  }>(sql, params);
  const seen = new Set<string>();
  const unique = rows.filter((r) => {
    const key = `${r.period}/${r.number}/${r.part}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const hits = unique.slice(0, input.needed).map((r) => {
    const part = Number(r.part);
    const status = part > 0 ? r.result : input.act && r.acts.length ? `${r.acts[0]} Sb.` : r.done && r.acts.length ? `${r.acts[0]} Sb.` : r.state;
    return {
      period: Number(r.period),
      number: Number(r.number),
      part,
      title: part === 0 && r.eu ? `${r.title} - EU` : r.title,
      cells: [r.kind_name, status].filter((c): c is string => Boolean(c)),
      url: `${ORIGIN}/sqw/historie.sqw?o=${r.period}&t=${r.number}`,
    };
  });
  return { total: unique.length, hits };
}
