import { parseDmd, stripMarkup } from "@/src/files/dmd/parse";
import type { DmdSection, ParsedDoc } from "@/src/files/dmd/types";
import { bestWindow, findMatches } from "@/src/files/index/highlight";
import { buildTsQuery, foldWord } from "@/src/files/text/analyze";
import type { Queryable } from "../db/client";
import { headingPath } from "../guidance/search-index";
import type { GuidanceArea, GuidanceLang, GuidanceSource } from "../guidance/types";

/**
 * What the API answers about the guidance documents (migrations 0028, 0029):
 * a search over their chunks and titles, the documents with their parts, and
 * one part read by section, by pages or from the start. Documents and parts
 * the source no longer lists, and earlier contents of a changed file, are
 * kept in the tables and left out here.
 */

/** ts_rank_cd weights {D, C, B, A}: footnotes, body, the heading above, the section's own heading. */
const WEIGHTS = "{0.05, 0.12, 0.2, 1.0}";
/** Passages shown under one document. */
export const PASSAGES_PER_DOC = 2;
/** Best chunks read per document to find passages of different sections. */
const PASSAGE_CANDIDATES = 8;
export const EXCERPT_CHARS = 320;
/** Characters of a part served in one answer; a longer range is read page by page. */
export const READ_CHARS = 45_000;
/** Headings listed in one outline; a longer one keeps the upper levels. */
export const OUTLINE_MAX = 400;

export interface GuidanceSearchInput {
  q?: string;
  sources?: GuidanceSource[];
  area?: GuidanceArea;
  docType?: string;
  lang?: GuidanceLang;
  from?: string;
  to?: string;
  limit: number;
  offset: number;
}

export interface GuidanceDocBrief {
  id: string;
  source: GuidanceSource;
  area: GuidanceArea;
  title: string;
  docType: string | null;
  number: string | null;
  lang: GuidanceLang | null;
  issuedOn: string | null;
  version: string | null;
  status: string | null;
  topics: string[];
  url: string;
}

export interface GuidancePassage {
  part: string;
  partTitle: string | null;
  lang: GuidanceLang | null;
  section: number | null;
  heading: string | null;
  path: string[];
  pageFrom: number | null;
  pageTo: number | null;
  excerpt: string;
  /** [start, end) of the matched words within `excerpt`. */
  highlights: Array<[number, number]>;
}

export interface GuidanceHit extends GuidanceDocBrief {
  /** Chunks of the document that match (0 = the title alone matched). */
  matches: number;
  passages: GuidancePassage[];
}

export interface GuidanceSearchResult {
  total: number;
  /** True when no document held every word and the answer lists those holding any of them. */
  relaxed: boolean;
  hits: GuidanceHit[];
}

type DocRow = {
  id: string;
  source: GuidanceSource;
  area: GuidanceArea;
  title: string;
  doc_type: string | null;
  number: string | null;
  lang: GuidanceLang | null;
  issued_on: string | null;
  version: string | null;
  status: string | null;
  topics: string[] | null;
  url: string;
};

const DOC_COLUMNS = `d.id::text, d.source, d.area, d.title, d.doc_type, d.number, d.lang, d.issued_on::text, d.version, d.status, d.topics, d.url`;

function brief(row: DocRow): GuidanceDocBrief {
  return {
    id: row.id,
    source: row.source,
    area: row.area,
    title: row.title,
    docType: row.doc_type,
    number: row.number,
    lang: row.lang,
    issuedOn: row.issued_on,
    version: row.version,
    status: row.status,
    topics: row.topics ?? [],
    url: row.url,
  };
}

/** LIKE pattern matching `value` anywhere, its own % and _ taken literally. Pure. */
export function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The filters on the document (alias d), as SQL with its parameters appended to `params`. Pure. */
function docFilters(input: GuidanceSearchInput, params: unknown[]): string {
  const where: string[] = ["d.gone_at IS NULL"];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (input.sources?.length) add("d.source = ANY(?::text[])", input.sources);
  if (input.area) add("d.area = ?", input.area);
  if (input.docType) add("d.doc_type ILIKE ?", likeContains(input.docType));
  if (input.from) add("d.issued_on >= ?::date", input.from);
  if (input.to) add("d.issued_on <= ?::date", input.to);
  return where.join(" AND ");
}

/** The excerpt of a chunk around the query's words, with their places in it. Pure — unit-tested. */
export function excerptOf(body: string, terms: string[]): { excerpt: string; highlights: Array<[number, number]> } {
  const text = stripMarkup(body).text;
  const spans = findMatches(text, { terms, identKeys: [] });
  const window = bestWindow(text, spans, EXCERPT_CHARS);
  if (!window) {
    const cut = text.trim().slice(0, EXCERPT_CHARS);
    return { excerpt: cut.length < text.trim().length ? `${cut}…` : cut, highlights: [] };
  }
  const lead = window.excerpt.startsWith("…") && text[window.start] !== "…" ? 1 : 0;
  const highlights = spans
    .filter((s) => s.start >= window.start && s.end <= window.end)
    .map((s): [number, number] => [s.start - window.start + lead, s.end - window.start + lead]);
  return { excerpt: window.excerpt, highlights };
}

async function listDocs(db: Queryable, input: GuidanceSearchInput): Promise<GuidanceSearchResult> {
  const params: unknown[] = [];
  let where = docFilters(input, params);
  if (input.lang) {
    params.push(input.lang);
    where += ` AND (d.lang = $${params.length} OR EXISTS (SELECT 1 FROM mirror.guidance_part p WHERE p.doc_id = d.id AND p.lang = $${params.length} AND p.superseded_at IS NULL AND p.gone_at IS NULL))`;
  }
  params.push(input.limit, input.offset);
  const rows = await db.query<DocRow & { total: string }>(
    `SELECT ${DOC_COLUMNS}, count(*) OVER ()::text AS total
     FROM mirror.guidance_doc d WHERE ${where}
     ORDER BY d.issued_on DESC NULLS LAST, d.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  let total = rows.rows.length ? Number(rows.rows[0].total) : 0;
  if (!rows.rows.length && input.offset > 0) {
    const counted = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM mirror.guidance_doc d WHERE ${where}`, params.slice(0, -2));
    total = Number(counted.rows[0].n);
  }
  return { total, relaxed: false, hits: rows.rows.map((row) => ({ ...brief(row), matches: 0, passages: [] })) };
}

async function ranked(db: Queryable, input: GuidanceSearchInput, tsquery: string, terms: string[]): Promise<{ total: number; hits: GuidanceHit[] }> {
  const params: unknown[] = [tsquery];
  const where = docFilters(input, params);
  let partLang = "";
  let titleLang = "";
  if (input.lang) {
    params.push(input.lang);
    const at = `$${params.length}`;
    partLang = ` AND COALESCE(p.lang, d.lang) = ${at}`;
    titleLang = ` AND (d.lang = ${at} OR EXISTS (SELECT 1 FROM mirror.guidance_part p WHERE p.doc_id = d.id AND p.lang = ${at} AND p.superseded_at IS NULL AND p.gone_at IS NULL))`;
  }
  // The chunk channel and the title channel, one row per document: its best chunk plus twice its title's rank.
  const scored = `
    WITH q AS (SELECT to_tsquery('simple', $1) AS tsq),
    chunk_hits AS (
      SELECT p.doc_id, c.part_id, c.ord, ts_rank_cd('${WEIGHTS}', c.tsv, q.tsq) AS rank
      FROM q, mirror.guidance_chunk c
      JOIN mirror.guidance_part p ON p.id = c.part_id AND p.superseded_at IS NULL AND p.gone_at IS NULL
      JOIN mirror.guidance_doc d ON d.id = p.doc_id
      WHERE c.tsv @@ q.tsq AND ${where}${partLang}
    ),
    by_doc AS (SELECT doc_id, max(rank) AS best, count(*) AS n FROM chunk_hits GROUP BY doc_id),
    title_hits AS (
      SELECT d.id AS doc_id, ts_rank_cd('${WEIGHTS}', d.title_tsv, q.tsq) AS rank
      FROM q, mirror.guidance_doc d WHERE d.title_tsv @@ q.tsq AND ${where}${titleLang}
    ),
    scored AS (
      SELECT COALESCE(b.doc_id, t.doc_id) AS doc_id, COALESCE(b.best, 0) + 2 * COALESCE(t.rank, 0) AS score, COALESCE(b.n, 0) AS n
      FROM by_doc b FULL JOIN title_hits t ON t.doc_id = b.doc_id
    )`;
  params.push(input.limit, input.offset);
  const page = await db.query<DocRow & { n: string; total: string }>(
    `${scored}
     SELECT ${DOC_COLUMNS}, s.n::text AS n, count(*) OVER ()::text AS total
     FROM scored s JOIN mirror.guidance_doc d ON d.id = s.doc_id
     ORDER BY s.score DESC, d.issued_on DESC NULLS LAST, d.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  if (!page.rows.length) return { total: 0, hits: [] };

  const ids = page.rows.map((row) => row.id);
  const passageParams: unknown[] = [tsquery, ids];
  let passageLang = "";
  if (input.lang) {
    passageParams.push(input.lang);
    passageLang = ` AND COALESCE(p.lang, d.lang) = $${passageParams.length}`;
  }
  const passages = await db.query<{
    doc_id: string;
    part_id: string;
    part_title: string | null;
    lang: GuidanceLang | null;
    section: number | null;
    heading: string | null;
    path: string[] | null;
    page_from: number | null;
    page_to: number | null;
    body: string;
  }>(
    `WITH q AS (SELECT to_tsquery('simple', $1) AS tsq),
     hits AS (
       SELECT p.doc_id::text, c.part_id::text, p.title AS part_title, COALESCE(p.lang, d.lang) AS lang, c.section, c.heading, c.path, c.page_from, c.page_to, c.body,
              row_number() OVER (PARTITION BY p.doc_id ORDER BY ts_rank_cd('${WEIGHTS}', c.tsv, q.tsq) DESC, c.part_id, c.ord) AS rn
       FROM q, mirror.guidance_chunk c
       JOIN mirror.guidance_part p ON p.id = c.part_id AND p.superseded_at IS NULL AND p.gone_at IS NULL
       JOIN mirror.guidance_doc d ON d.id = p.doc_id
       WHERE c.tsv @@ q.tsq AND p.doc_id = ANY($2::bigint[])${passageLang}
     )
     SELECT * FROM hits WHERE rn <= ${PASSAGE_CANDIDATES} ORDER BY doc_id, rn`,
    passageParams,
  );
  const byDoc = new Map<string, GuidancePassage[]>();
  for (const row of passages.rows) {
    const list = byDoc.get(row.doc_id) ?? [];
    // One passage per section: two chunks of the same section say where to read only once.
    if (list.length >= PASSAGES_PER_DOC || list.some((p) => p.part === row.part_id && p.section === row.section)) continue;
    list.push({
      part: row.part_id,
      partTitle: row.part_title,
      lang: row.lang,
      section: row.section,
      heading: row.heading,
      path: row.path ?? [],
      pageFrom: row.page_from,
      pageTo: row.page_to,
      ...excerptOf(row.body, terms),
    });
    byDoc.set(row.doc_id, list);
  }
  return {
    total: Number(page.rows[0].total),
    hits: page.rows.map((row) => ({ ...brief(row), matches: Number(row.n), passages: byDoc.get(row.id) ?? [] })),
  };
}

/**
 * Search the guidance documents. Words are looked up in the chunks and in
 * the documents' titles; a document is listed once, with its best passages.
 * No document with every word: those with any of them, marked `relaxed`.
 * Without words the documents are listed by the filters, newest first.
 */
export async function searchGuidance(db: Queryable, input: GuidanceSearchInput): Promise<GuidanceSearchResult> {
  const words = input.q?.trim();
  if (!words) return listDocs(db, input);
  const built = buildTsQuery(words);
  if (!built.and) return { total: 0, relaxed: false, hits: [] };
  const strict = await ranked(db, input, built.and, built.terms);
  if (strict.total > 0 || !built.or || input.offset > 0) return { ...strict, relaxed: false };
  return { ...(await ranked(db, input, built.or, built.terms)), relaxed: true };
}

// ───────────────────────────────────────────────────────────── the library

export interface GuidanceSourceSummary {
  source: GuidanceSource;
  area: GuidanceArea;
  docs: number;
  newest: string | null;
  lastSeen: string | null;
  docTypes: Array<{ name: string; docs: number }>;
  langs: GuidanceLang[];
}

/** What the library holds, per source: documents, their types as the source names them, languages. */
export async function guidanceSources(db: Queryable): Promise<GuidanceSourceSummary[]> {
  const sources = await db.query<{ source: GuidanceSource; area: GuidanceArea; docs: string; newest: string | null; last_seen: string | null }>(
    `SELECT source, min(area) AS area, count(*)::text AS docs, max(issued_on)::text AS newest, max(last_seen_at)::date::text AS last_seen
     FROM mirror.guidance_doc WHERE gone_at IS NULL GROUP BY source ORDER BY source`,
  );
  const types = await db.query<{ source: GuidanceSource; name: string; docs: string }>(
    `SELECT source, doc_type AS name, count(*)::text AS docs FROM mirror.guidance_doc
     WHERE gone_at IS NULL AND doc_type IS NOT NULL GROUP BY source, doc_type ORDER BY source, count(*) DESC, doc_type`,
  );
  const langs = await db.query<{ source: GuidanceSource; lang: GuidanceLang }>(
    `SELECT DISTINCT d.source, COALESCE(p.lang, d.lang) AS lang
     FROM mirror.guidance_doc d JOIN mirror.guidance_part p ON p.doc_id = d.id AND p.superseded_at IS NULL AND p.gone_at IS NULL
     WHERE d.gone_at IS NULL AND COALESCE(p.lang, d.lang) IS NOT NULL ORDER BY 1, 2`,
  );
  return sources.rows.map((row) => ({
    source: row.source,
    area: row.area,
    docs: Number(row.docs),
    newest: row.newest,
    lastSeen: row.last_seen,
    docTypes: types.rows.filter((t) => t.source === row.source).map((t) => ({ name: t.name, docs: Number(t.docs) })),
    langs: langs.rows.filter((l) => l.source === row.source).map((l) => l.lang),
  }));
}

// ───────────────────────────────────────────────────────── one document

export interface GuidancePartBrief {
  id: string;
  title: string | null;
  lang: GuidanceLang | null;
  format: string;
  /** ok, or why there is no text: empty, scan, encrypted, broken, too-large, unsupported. */
  textStatus: string;
  pages: number | null;
  chars: number;
  url: string | null;
}

export interface GuidanceDoc extends GuidanceDocBrief {
  firstSeen: string;
  lastChanged: string;
  parts: GuidancePartBrief[];
}

const PART_COLUMNS = `p.id::text, p.title, p.lang, p.format, p.text_status, p.pages, p.char_count, p.url`;

type PartRow = {
  id: string;
  title: string | null;
  lang: GuidanceLang | null;
  format: string;
  text_status: string;
  pages: number | null;
  char_count: number;
  url: string | null;
};

const partBrief = (row: PartRow): GuidancePartBrief => ({
  id: row.id,
  title: row.title,
  lang: row.lang,
  format: row.format,
  textStatus: row.text_status,
  pages: row.pages,
  chars: row.char_count,
  url: row.url,
});

async function partsOf(db: Queryable, docId: string): Promise<GuidancePartBrief[]> {
  const parts = await db.query<PartRow>(
    `SELECT ${PART_COLUMNS} FROM mirror.guidance_part p WHERE p.doc_id = $1 AND p.superseded_at IS NULL AND p.gone_at IS NULL ORDER BY p.ord, p.id`,
    [docId],
  );
  return parts.rows.map(partBrief);
}

/** A document with its current parts; null when the library does not hold it (or the source withdrew it). */
export async function getGuidanceDoc(db: Queryable, id: string): Promise<GuidanceDoc | null> {
  if (!/^\d{1,18}$/.test(id)) return null;
  const doc = await db.query<DocRow & { first_seen: string; last_changed: string }>(
    `SELECT ${DOC_COLUMNS}, d.first_seen_at::date::text AS first_seen, d.last_changed_at::date::text AS last_changed
     FROM mirror.guidance_doc d WHERE d.id = $1 AND d.gone_at IS NULL`,
    [id],
  );
  if (!doc.rows.length) return null;
  const row = doc.rows[0];
  return { ...brief(row), firstSeen: row.first_seen, lastChanged: row.last_changed, parts: await partsOf(db, id) };
}

// ────────────────────────────────────────────────────────── reading a part

export interface OutlineEntry {
  section: number;
  level: number;
  heading: string;
  pageFrom: number | null;
  pageTo: number | null;
  chars: number;
}

/** The headings of a part; past OUTLINE_MAX only the upper levels that fit. Pure — unit-tested. */
export function outlineOf(parsed: ParsedDoc, max = OUTLINE_MAX): { entries: OutlineEntry[]; levels: number | null } {
  const all = parsed.sections.map((s) => ({
    section: s.ord,
    level: s.level,
    heading: s.heading,
    pageFrom: parsed.paged ? s.pageFrom : null,
    pageTo: parsed.paged ? s.pageTo : null,
    chars: s.end - s.start,
  }));
  if (all.length <= max) return { entries: all, levels: null };
  for (let depth = 5; depth >= 1; depth--) {
    const kept = all.filter((e) => e.level <= depth);
    if (kept.length <= max || depth === 1) return { entries: kept.slice(0, max), levels: depth };
  }
  return { entries: all.slice(0, max), levels: null };
}

/** The section a locator names: its number in the outline, or words of its heading. Pure — unit-tested. */
export function findSection(sections: DmdSection[], locator: string): DmdSection | null {
  const wanted = locator.trim().replace(/^#/, "");
  if (/^\d{1,6}$/.test(wanted)) {
    const byOrd = sections.find((s) => s.ord === Number(wanted));
    if (byOrd) return byOrd;
  }
  const folded = foldWord(wanted).replace(/\s+/g, " ");
  if (!folded) return null;
  const headings = sections.map((s) => ({ s, h: foldWord(s.heading).replace(/\s+/g, " ") }));
  return (headings.find((x) => x.h === folded) ?? headings.find((x) => x.h.startsWith(folded)) ?? headings.find((x) => x.h.includes(folded)))?.s ?? null;
}

/** [from, to) of the pages `first`–`last` (1-based, as the outline counts them); null when the part has no such pages. Pure. */
export function pageRange(parsed: ParsedDoc, first: number, last: number): { from: number; to: number } | null {
  if (!parsed.paged || !parsed.pages.length) return null;
  const a = parsed.pages.find((p) => p.ord === first);
  const b = parsed.pages.find((p) => p.ord === Math.min(last, parsed.pages.length));
  if (!a || !b || b.ord < a.ord) return null;
  return { from: a.start, to: b.end };
}

/** Cut [from, to) into windows of at most `size` characters, each ending at a paragraph (else a line) where one lies in its second half. Pure — unit-tested. */
export function windowsOf(text: string, from: number, to: number, size = READ_CHARS): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  let at = from;
  while (at < to) {
    let end = Math.min(to, at + size);
    if (end < to) {
      const paragraph = text.lastIndexOf("\n\n", end);
      const line = text.lastIndexOf("\n", end);
      if (paragraph > at + size / 2) end = paragraph + 2;
      else if (line > at + size / 2) end = line + 1;
    }
    out.push({ from: at, to: end });
    at = end;
  }
  return out.length ? out : [{ from, to }];
}

export interface GuidancePartRequest {
  /** Number of a section in the outline, or words of its heading. */
  section?: string;
  /** First and last page (PDF parts). */
  pages?: [number, number];
  /** Which window of the range (1-based). */
  page: number;
  /** The outline instead of text. */
  outline?: boolean;
}

export interface GuidancePartRead {
  doc: GuidanceDocBrief;
  part: GuidancePartBrief;
  /** The other current parts of the document (translations, annexes). */
  otherParts: GuidancePartBrief[];
  sections: number;
  outline?: { entries: OutlineEntry[]; levels: number | null };
  /** What was read: the whole part, a section (with the headings above it) or pages. */
  range?: { kind: "whole" | "section" | "pages"; section: number | null; path: string[]; pageFrom: number | null; pageTo: number | null; chars: number };
  page?: number;
  pageCount?: number;
  text?: string;
  /** Set instead of text when the locator names nothing in the part. */
  notFound?: "section" | "pages";
}

/** One part: its outline, or the text of a section, of pages or of the whole, one window at a time. */
export async function readGuidancePart(db: Queryable, partId: string, request: GuidancePartRequest): Promise<GuidancePartRead | null> {
  if (!/^\d{1,18}$/.test(partId)) return null;
  const found = await db.query<PartRow & { doc_id: string; dmd: string | null }>(
    `SELECT ${PART_COLUMNS}, p.doc_id::text, t.dmd
     FROM mirror.guidance_part p LEFT JOIN mirror.guidance_part_text t ON t.part_id = p.id
     WHERE p.id = $1 AND p.superseded_at IS NULL AND p.gone_at IS NULL`,
    [partId],
  );
  if (!found.rows.length) return null;
  const row = found.rows[0];
  const doc = await getGuidanceDoc(db, row.doc_id);
  if (!doc) return null;
  const { parts, firstSeen: _firstSeen, lastChanged: _lastChanged, ...docBrief } = doc;
  const base = { doc: docBrief, part: partBrief(row), otherParts: parts.filter((p) => p.id !== row.id) };
  if (row.dmd === null) return { ...base, sections: 0 };

  const parsed = parseDmd(row.dmd);
  const text = parsed.text;
  if (request.outline) return { ...base, sections: parsed.sections.length, outline: outlineOf(parsed) };

  let from = 0;
  let to = text.length;
  let range: NonNullable<GuidancePartRead["range"]> = { kind: "whole", section: null, path: [], pageFrom: null, pageTo: null, chars: text.length };
  if (request.section !== undefined) {
    const section = findSection(parsed.sections, request.section);
    if (!section) return { ...base, sections: parsed.sections.length, notFound: "section", outline: outlineOf(parsed) };
    from = section.start;
    to = section.end;
    range = {
      kind: "section",
      section: section.ord,
      path: headingPath(parsed.sections, section.ord),
      pageFrom: parsed.paged ? section.pageFrom : null,
      pageTo: parsed.paged ? section.pageTo : null,
      chars: to - from,
    };
  } else if (request.pages) {
    const span = pageRange(parsed, request.pages[0], request.pages[1]);
    if (!span) return { ...base, sections: parsed.sections.length, notFound: "pages" };
    from = span.from;
    to = span.to;
    range = { kind: "pages", section: null, path: [], pageFrom: request.pages[0], pageTo: Math.min(request.pages[1], parsed.pages.length), chars: to - from };
  }
  const windows = windowsOf(text, from, to);
  const index = Math.min(Math.max(1, request.page), windows.length);
  const window = windows[index - 1];
  return { ...base, sections: parsed.sections.length, range, page: index, pageCount: windows.length, text: text.slice(window.from, window.to).trim() };
}
