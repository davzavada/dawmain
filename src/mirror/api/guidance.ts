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
/** …and under a publication of topics (the EUIPO Guidelines): one document there is a whole library. */
export const PASSAGES_PER_PUBLICATION = 5;
/** Best chunks read per document to find passages of different sections. */
const PASSAGE_CANDIDATES = 12;
/** A document with more current parts than this is a publication of topics (the EUIPO Guidelines hold about 2 000): its parts are browsed by its contents, not listed. */
export const MANY_PARTS = 40;
/** Lines of one answer about a publication's contents; a level that would pass it stays folded. */
export const CONTENTS_MAX = 150;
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
  /** The headings above the part in its publication (EUIPO Guidelines); empty elsewhere. */
  partPath: string[];
  /** The part's own address at the source (a file's, a page's) and what it is (pdf, html, …): a PDF opens at pageFrom. */
  partUrl: string | null;
  partFormat: string;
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

/** A PDF that is the document in one language: the file a reader is sent to instead of the authority's page about it. */
export interface GuidanceFile {
  part: string;
  lang: GuidanceLang | null;
  url: string;
  pages: number | null;
}

export interface GuidanceHit extends GuidanceDocBrief {
  /** Chunks of the document that match (0 = the title alone matched). */
  matches: number;
  passages: GuidancePassage[];
  /** The document's PDF per language, where one file holds it; empty for a document that is a web page or several files. */
  files: GuidanceFile[];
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

/** A PDF holding at least this share of the text is the document; what else there is (the page that introduces it) stands beside it. The share mainPart() of the guidance tools reads by. */
export const MAIN_FILE_SHARE = 0.8;

/**
 * The PDF that is the document, per document and language: among the current
 * readable parts outside any folder of the document (earlier versions, a
 * publication's topics), the largest one when it is a PDF holding at least
 * MAIN_FILE_SHARE of that language's text.
 */
async function mainFiles(db: Queryable, ids: string[]): Promise<Map<string, GuidanceFile[]>> {
  const byDoc = new Map<string, GuidanceFile[]>();
  if (!ids.length) return byDoc;
  const rows = await db.query<{ doc_id: string; part: string; lang: GuidanceLang | null; url: string; pages: number | null }>(
    `WITH live AS (
       SELECT p.doc_id, p.id, p.url, p.format, p.pages, p.char_count, COALESCE(p.lang, d.lang) AS lang, (COALESCE(p.lang, d.lang) IS NOT DISTINCT FROM d.lang) AS own
       FROM mirror.guidance_part p JOIN mirror.guidance_doc d ON d.id = p.doc_id
       WHERE p.doc_id = ANY($1::bigint[]) AND p.superseded_at IS NULL AND p.gone_at IS NULL AND p.text_status = 'ok' AND COALESCE(cardinality(p.path), 0) = 0
     ),
     sized AS (
       SELECT *, sum(char_count) OVER (PARTITION BY doc_id, lang) AS total,
              row_number() OVER (PARTITION BY doc_id, lang ORDER BY char_count DESC, id) AS rn
       FROM live
     )
     SELECT doc_id::text, id::text AS part, lang, url, pages FROM sized
     WHERE rn = 1 AND format = 'pdf' AND url IS NOT NULL AND char_count >= total * ${MAIN_FILE_SHARE}
     ORDER BY doc_id, own DESC, lang`,
    [ids],
  );
  for (const row of rows.rows) {
    const list = byDoc.get(row.doc_id) ?? [];
    list.push({ part: row.part, lang: row.lang, url: row.url, pages: row.pages });
    byDoc.set(row.doc_id, list);
  }
  return byDoc;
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
  const files = await mainFiles(db, rows.rows.map((row) => row.id));
  return { total, relaxed: false, hits: rows.rows.map((row) => ({ ...brief(row), matches: 0, passages: [], files: files.get(row.id) ?? [] })) };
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
    part_path: string[] | null;
    lang: GuidanceLang | null;
    section: number | null;
    heading: string | null;
    path: string[] | null;
    page_from: number | null;
    page_to: number | null;
    part_url: string | null;
    part_format: string;
    body: string;
  }>(
    `WITH q AS (SELECT to_tsquery('simple', $1) AS tsq),
     hits AS (
       SELECT p.doc_id::text, c.part_id::text, p.title AS part_title, p.path AS part_path, COALESCE(p.lang, d.lang) AS lang, c.section, c.heading, c.path, c.page_from, c.page_to, p.url AS part_url, p.format AS part_format, c.body,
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
    const most = row.part_path?.length ? PASSAGES_PER_PUBLICATION : PASSAGES_PER_DOC;
    if (list.length >= most || list.some((p) => p.part === row.part_id && p.section === row.section)) continue;
    list.push({
      part: row.part_id,
      partTitle: row.part_title,
      partPath: row.part_path ?? [],
      partUrl: row.part_url,
      partFormat: row.part_format,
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
  const files = await mainFiles(db, ids);
  return {
    total: Number(page.rows[0].total),
    hits: page.rows.map((row) => ({ ...brief(row), matches: Number(row.n), passages: byDoc.get(row.id) ?? [], files: files.get(row.id) ?? [] })),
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
  /** The headings above the part in its publication's contents (EUIPO Guidelines); empty elsewhere. */
  path: string[];
}

export interface GuidanceDoc extends GuidanceDocBrief {
  firstSeen: string;
  lastChanged: string;
  /** Current parts of the document. */
  partCount: number;
  /** The parts — left empty past MANY_PARTS: such a publication is browsed through its contents (guidanceContents). */
  parts: GuidancePartBrief[];
}

const PART_COLUMNS = `p.id::text, p.title, p.lang, p.format, p.text_status, p.pages, p.char_count, p.url, p.path`;

type PartRow = {
  id: string;
  title: string | null;
  lang: GuidanceLang | null;
  format: string;
  text_status: string;
  pages: number | null;
  char_count: number;
  url: string | null;
  path: string[] | null;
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
  path: row.path ?? [],
});

async function partsOf(db: Queryable, docId: string): Promise<GuidancePartBrief[]> {
  const parts = await db.query<PartRow>(
    `SELECT ${PART_COLUMNS} FROM mirror.guidance_part p WHERE p.doc_id = $1 AND p.superseded_at IS NULL AND p.gone_at IS NULL ORDER BY p.ord, p.id`,
    [docId],
  );
  return parts.rows.map(partBrief);
}

async function docWithParts(db: Queryable, id: string): Promise<(GuidanceDoc & { allParts: GuidancePartBrief[] }) | null> {
  if (!/^\d{1,18}$/.test(id)) return null;
  const doc = await db.query<DocRow & { first_seen: string; last_changed: string }>(
    `SELECT ${DOC_COLUMNS}, d.first_seen_at::date::text AS first_seen, d.last_changed_at::date::text AS last_changed
     FROM mirror.guidance_doc d WHERE d.id = $1 AND d.gone_at IS NULL`,
    [id],
  );
  if (!doc.rows.length) return null;
  const row = doc.rows[0];
  const allParts = await partsOf(db, id);
  return { ...brief(row), firstSeen: row.first_seen, lastChanged: row.last_changed, partCount: allParts.length, parts: allParts.length > MANY_PARTS ? [] : allParts, allParts };
}

/** A document with its current parts; null when the library does not hold it (or the source withdrew it). */
export async function getGuidanceDoc(db: Queryable, id: string): Promise<GuidanceDoc | null> {
  const found = await docWithParts(db, id);
  if (!found) return null;
  const { allParts: _allParts, ...doc } = found;
  return doc;
}

// ─────────────────────────────────────────── the contents of a publication

/** One heading of a publication's contents: a chapter, a topic (a part with text), or both. */
export interface ContentsNode {
  title: string;
  /** The headings from the top down to this one. */
  path: string[];
  /** The part holding this heading's own text, if it has one. */
  part: string | null;
  /** Characters of that part alone. */
  ownChars: number;
  /** Topics and characters under the heading, its own included. */
  topics: number;
  chars: number;
  children: ContentsNode[];
}

/** The contents tree of a publication from its parts' paths, in the parts' order. Pure — unit-tested. */
export function contentsTree(parts: Array<Pick<GuidancePartBrief, "id" | "title" | "path" | "chars">>): ContentsNode {
  const root: ContentsNode = { title: "", path: [], part: null, ownChars: 0, topics: 0, chars: 0, children: [] };
  const byPath = new Map<string, ContentsNode>([["", root]]);
  const key = (path: string[]) => path.join("\u0001");
  const nodeAt = (path: string[]): ContentsNode => {
    const known = byPath.get(key(path));
    if (known) return known;
    const node: ContentsNode = { title: path[path.length - 1], path, part: null, ownChars: 0, topics: 0, chars: 0, children: [] };
    nodeAt(path.slice(0, -1)).children.push(node);
    byPath.set(key(path), node);
    return node;
  };
  for (const part of parts) {
    const path = [...part.path, part.title ?? part.id];
    let node = nodeAt(path);
    if (node.part !== null) {
      // Two topics of one name under one heading: the second stands beside the first.
      node = { title: node.title, path, part: null, ownChars: 0, topics: 0, chars: 0, children: [] };
      nodeAt(path.slice(0, -1)).children.push(node);
    }
    node.part = part.id;
    node.ownChars = part.chars;
  }
  const sum = (node: ContentsNode): void => {
    node.topics = node.part !== null ? 1 : 0;
    node.chars = node.ownChars;
    for (const child of node.children) {
      sum(child);
      node.topics += child.topics;
      node.chars += child.chars;
    }
  };
  sum(root);
  return root;
}

const foldedWords = (text: string): string[] => foldWord(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * The heading a locator names. Words of the heading; the headings above it
 * may lead, separated by "›" or ">" ("Chapter 3 › 1 General remarks"), since
 * a publication repeats "General remarks" in every chapter. A heading equal
 * to the words wins over one that only holds them; among equals the first in
 * the publication. Pure — unit-tested.
 */
export function findContentsNode(root: ContentsNode, locator: string): ContentsNode | null {
  const segments = locator.split(/\s*[›>»]\s*/).map(foldedWords).filter((words) => words.length > 0);
  if (!segments.length) return null;
  const grade = (title: string, wanted: string[]): number => {
    const words = foldedWords(title);
    if (words.length === wanted.length && words.every((w, i) => w === wanted[i])) return 2;
    return wanted.every((w) => words.includes(w)) ? 1 : 0;
  };
  let best: { node: ContentsNode; grade: number } | null = null;
  const visit = (node: ContentsNode): void => {
    for (const child of node.children) {
      const own = grade(child.title, segments[segments.length - 1]);
      if (own > (best?.grade ?? 0)) {
        // The leading segments name headings above, in order, not necessarily every one.
        let at = segments.length - 2;
        for (let i = child.path.length - 2; i >= 0 && at >= 0; i--) if (grade(child.path[i], segments[at]) > 0) at--;
        if (at < 0) best = { node: child, grade: own };
      }
      visit(child);
    }
  };
  visit(root);
  return (best as { node: ContentsNode; grade: number } | null)?.node ?? null;
}

export interface ContentsEntry {
  /** 1 = directly under the heading shown. */
  depth: number;
  title: string;
  part: string | null;
  topics: number;
  chars: number;
  /** True when headings under it were left out of this answer. */
  folded: boolean;
}

/** The headings under `node`, as deep as fits `max` lines. Pure — unit-tested. */
export function contentsEntries(node: ContentsNode, max = CONTENTS_MAX): ContentsEntry[] {
  const list = (depthLimit: number): ContentsEntry[] => {
    const out: ContentsEntry[] = [];
    const walk = (at: ContentsNode, depth: number): void => {
      for (const child of at.children) {
        const open = depth < depthLimit;
        out.push({ depth, title: child.title, part: child.part, topics: child.topics, chars: child.chars, folded: !open && child.children.length > 0 });
        if (open) walk(child, depth + 1);
      }
    };
    walk(node, 1);
    return out;
  };
  let entries = list(1);
  for (let depth = 2; depth <= 12 && entries.some((e) => e.folded); depth++) {
    const deeper = list(depth);
    if (deeper.length > max) break;
    entries = deeper;
  }
  return entries.slice(0, max);
}

export interface GuidanceContents {
  doc: GuidanceDocBrief;
  /** Topics of the whole publication. */
  total: number;
  /** The headings down to the one shown; empty = the top of the publication. */
  at: string[];
  topics: number;
  chars: number;
  entries: ContentsEntry[];
  /** The locator names a single topic: read this part. */
  topic?: string;
  /** The text of every topic under the heading, in order, when it fits one answer. */
  text?: string;
  /** The locator names no heading: `entries` is the top of the publication. */
  notFound?: boolean;
}

/**
 * The contents of a publication of topics, or of one of its chapters. A
 * chapter of at most READ_CHARS comes with the text of its topics, so a
 * chapter of twenty short topics costs one call, not twenty.
 */
export async function guidanceContents(db: Queryable, docId: string, under?: string): Promise<GuidanceContents | null> {
  const found = await docWithParts(db, docId);
  if (!found) return null;
  const { allParts, parts: _parts, partCount, firstSeen: _firstSeen, lastChanged: _lastChanged, ...doc } = found;
  const root = contentsTree(allParts);
  const base = { doc, total: partCount };
  const top = (): GuidanceContents => ({ ...base, at: [], topics: root.topics, chars: root.chars, entries: contentsEntries(root) });
  if (!under?.trim()) return top();
  const node = findContentsNode(root, under);
  if (!node) return { ...top(), notFound: true };
  if (node.part !== null && !node.children.length) return { ...base, at: node.path, topics: 1, chars: node.chars, entries: [], topic: node.part };
  const shown: GuidanceContents = { ...base, at: node.path, topics: node.topics, chars: node.chars, entries: contentsEntries(node) };
  if (node.chars > READ_CHARS) return shown;
  const ids: Array<{ id: string; path: string[] }> = [];
  const collect = (at: ContentsNode): void => {
    if (at.part !== null) ids.push({ id: at.part, path: at.path });
    at.children.forEach(collect);
  };
  collect(node);
  const texts = await db.query<{ id: string; dmd: string }>(`SELECT part_id::text AS id, dmd FROM mirror.guidance_part_text WHERE part_id = ANY($1::bigint[])`, [ids.map((x) => x.id)]);
  const dmdOf = new Map(texts.rows.map((row) => [row.id, row.dmd]));
  const text = ids
    .map(({ id, path }) => `=== ${path.slice(node.path.length - 1).join(" › ")} (part ${id}) ===\n\n${dmdOf.has(id) ? parseDmd(dmdOf.get(id) as string).text.trim() : "(no text)"}`)
    .join("\n\n");
  return { ...shown, text };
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
  /** The other current parts of the document (translations, annexes); empty for a topic of a publication (see `place`). */
  otherParts: GuidancePartBrief[];
  /** Where a topic stands in its publication: its number, the headings above it, and its neighbours. */
  place?: { index: number; total: number; path: string[]; prev: { id: string; title: string | null } | null; next: { id: string; title: string | null } | null };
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

/** A page mark of the stored text: "[s. label]" on its own line or inside a paragraph (an escaped "\\[s. " is text). */
const PAGE_MARK = /(?<!\\)\[s\. ([^\]\n]{1,12})\]/g;

/**
 * text[from, to) with its page marks counted as everything else here counts
 * pages — from the file's first page: "[s. 21]", and "[s. 21, printed 20]"
 * where the page carries another number. The stored mark holds the printed
 * label alone, while the hits, `pages` and a link's #page count the file's
 * pages; a reader given both had to work out one from the other. Left as
 * stored when the marks do not match the pages one to one. Pure — unit-tested.
 */
export function withFilePages(text: string, pages: ReadonlyArray<{ ord: number; label: string }>, from: number, to: number): string {
  const marks = [...text.matchAll(PAGE_MARK)];
  if (marks.length !== pages.length) return text.slice(from, to);
  let out = "";
  let at = from;
  marks.forEach((mark, k) => {
    if (mark.index < from || mark.index >= to) return;
    const page = pages[k];
    out += text.slice(at, mark.index) + (page.label === String(page.ord) ? `[s. ${page.ord}]` : `[s. ${page.ord}, printed ${page.label}]`);
    at = mark.index + mark[0].length;
  });
  return out + text.slice(at, to);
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
  const doc = await docWithParts(db, row.doc_id);
  if (!doc) return null;
  const { allParts, parts: _parts, partCount: _partCount, firstSeen: _firstSeen, lastChanged: _lastChanged, ...docBrief } = doc;
  const at = allParts.findIndex((p) => p.id === row.id);
  const neighbour = (p: GuidancePartBrief | undefined) => (p ? { id: p.id, title: p.title } : null);
  const base =
    allParts.length > MANY_PARTS
      ? { doc: docBrief, part: partBrief(row), otherParts: [], place: { index: at + 1, total: allParts.length, path: row.path ?? [], prev: neighbour(allParts[at - 1]), next: neighbour(allParts[at + 1]) } }
      : { doc: docBrief, part: partBrief(row), otherParts: allParts.filter((p) => p.id !== row.id) };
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
  return { ...base, sections: parsed.sections.length, range, page: index, pageCount: windows.length, text: withFilePages(text, parsed.pages, window.from, window.to).trim() };
}
