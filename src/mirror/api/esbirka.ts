import { buildTsQuery } from "@/src/files/text/analyze";
import type { Queryable } from "../db/client";
import {
  FRAGMENT_PAGE_SIZE,
  detailJson,
  fragmentsJson,
  historyJson,
  pickVersion,
  staleUrlOf,
  versionType,
  type ActRecord,
  type NodeRecord,
  type VersionRecord,
} from "../esbirka/model";
import { registryId } from "../esbirka/search-index";

/**
 * Czech legislation from the mirror (migration 0030), answered in the shapes
 * of e-Sbírka's REST API — src/sources/esbirka.ts reads these answers with
 * the parsers it reads the API with, so a § is found, an article cut out, a
 * footnote added and a short act sent whole the same way from either.
 *
 *   act detail   GET /dokumenty-sbirky/{staleUrl}
 *   history      GET /dokumenty-sbirky/{staleUrl}/historie
 *   fragments    GET /dokumenty-sbirky/{staleUrl}/fragmenty?cisloStranky=N
 *   search       POST /rozsirena-vyhledavani
 *
 * A version whose text is not loaded, or an act not here, is null: the
 * caller asks the API.
 */

/** Today in Prague, as e-Sbírka judges which version is in force. */
export function pragueToday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export interface EsbirkaVersionRow extends VersionRecord {
  loaded: boolean;
  nodes: number;
}

async function loadAct(db: Queryable, actId: string): Promise<{ act: ActRecord; versions: EsbirkaVersionRow[] } | null> {
  const acts = await db.query<{ id: string; collection: string; citation: string; title: string; meta: Record<string, unknown>; repealed_by: string | null }>(
    `SELECT id, collection, citation, title, meta, repealed_by FROM mirror.esb_act WHERE id = $1`,
    [actId],
  );
  const row = acts.rows[0];
  if (!row) return null;
  const versions = await db.query<{
    id: string;
    key: string;
    effective_from: string | null;
    effective_to: string | null;
    announced_at: string | null;
    loaded_as: string | null;
    nodes: number;
    subtype: string | null;
    title_citation: string | null;
    act_effective_from: string | null;
    act_repealed_on: string | null;
  }>(
    `SELECT id::text, key, effective_from::text, effective_to::text, to_char(announced_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS announced_at,
            loaded_as, nodes, subtype, title_citation, act_effective_from::text, act_repealed_on::text
     FROM mirror.esb_version WHERE act_id = $1 ORDER BY effective_from NULLS FIRST, key`,
    [actId],
  );
  if (!versions.rows.length) return null;
  const meta = row.meta ?? {};
  const newest = versions.rows.at(-1)!;
  const metaDate = (key: string) => (typeof meta[key] === "string" && /^\d{4}-\d{2}-\d{2}/.test(meta[key] as string) ? (meta[key] as string).slice(0, 10) : null);
  return {
    act: {
      id: row.id,
      collection: row.collection,
      citation: row.citation,
      title: row.title,
      titleCitation: (typeof meta.titleCitation === "string" ? meta.titleCitation : null) ?? newest.title_citation,
      subtype: (typeof meta.subtype === "string" ? meta.subtype : null) ?? newest.subtype,
      effectiveFrom: metaDate("effectiveFrom") ?? newest.act_effective_from,
      repealedOn: metaDate("repealedOn") ?? newest.act_repealed_on,
      repealedBy: row.repealed_by,
    },
    versions: versions.rows.map((v) => ({
      id: Number(v.id),
      key: v.key,
      from: v.effective_from,
      to: v.effective_to,
      announcedAt: v.announced_at,
      loaded: v.loaded_as !== null,
      nodes: Number(v.nodes),
    })),
  };
}

/** The amendments that made the act's versions up to `key`, oldest first (NOVELA_ZNENI). */
async function amendmentsUpTo(db: Queryable, actId: string, key: string): Promise<Array<{ citation: string; subtype: string | null }>> {
  const { rows } = await db.query<{ citation: string; subtype: string | null }>(
    `SELECT a.citation, min(sv.subtype) AS subtype
     FROM mirror.esb_link l JOIN mirror.esb_version sv ON sv.id = l.version_id JOIN mirror.esb_act a ON a.id = sv.act_id
     WHERE l.type = 'NOVELA_ZNENI' AND l.to_act = $1 AND l.to_key <> '0000-00-00' AND l.to_key <= $2 AND sv.act_id <> $1
     GROUP BY a.id, a.citation, a.year, a.number
     ORDER BY a.year, CASE WHEN a.number ~ '^[0-9]+$' THEN a.number::int END, a.number`,
    [actId, key],
  );
  return rows;
}

/** The act detail for a version: its key, a date (the version in force then) or none (in force today). */
export async function esbirkaDetail(db: Queryable, actId: string, date: string | null, today = pragueToday()): Promise<Record<string, unknown> | null> {
  const loaded = await loadAct(db, actId);
  if (!loaded) return null;
  const version = pickVersion(loaded.versions, date, today);
  if (!version) return null;
  return detailJson(loaded.act, version, await amendmentsUpTo(db, actId, version.key), today);
}

export async function esbirkaHistory(db: Queryable, actId: string, today = pragueToday()): Promise<{ historie: Array<Record<string, unknown>> } | null> {
  const loaded = await loadAct(db, actId);
  return loaded ? historyJson(loaded.act, loaded.versions, today) : null;
}

/** One page (0-based) of a version's fragments; null when the version or its text is not here. */
export async function esbirkaFragments(
  db: Queryable,
  actId: string,
  date: string | null,
  page: number,
  today = pragueToday(),
): Promise<{ seznam: Array<Record<string, unknown>>; pocetStranek: number } | null> {
  const loaded = await loadAct(db, actId);
  if (!loaded) return null;
  const version = pickVersion(loaded.versions, date, today);
  if (!version || !version.loaded || version.nodes === 0) return null;
  const { rows } = await db.query<{ path: string; cite: string | null; depth: number; kind: string | null; xhtml: string | null; has: boolean }>(
    `SELECT n.path, n.cite, n.depth, f.kind, f.xhtml, f.id IS NOT NULL AS has
     FROM mirror.esb_node n LEFT JOIN mirror.esb_fragment f ON f.id = n.fragment_id
     WHERE n.version_id = $1 ORDER BY n.ord OFFSET $2 LIMIT $3`,
    [version.id, page * FRAGMENT_PAGE_SIZE, FRAGMENT_PAGE_SIZE],
  );
  // A node whose fragment is missing would read as a hole in the law: let the API answer instead.
  if (rows.some((r) => !r.has)) return null;
  const nodes: NodeRecord[] = rows.map((r) => ({ path: r.path, cite: r.cite, depth: Number(r.depth), kind: r.kind, xhtml: r.xhtml }));
  // The designations standing over the page's first node: its ancestors' paths.
  let before: Array<{ path: string; cite: string }> = [];
  if (page > 0 && nodes.length) {
    const segments = nodes[0].path.split("/");
    const prefixes = segments.slice(1).map((_, i) => segments.slice(0, i + 1).join("/"));
    const above = await db.query<{ path: string; cite: string }>(
      `SELECT path, cite FROM mirror.esb_node WHERE version_id = $1 AND path = ANY($2::text[]) AND cite IS NOT NULL`,
      [version.id, prefixes],
    );
    before = above.rows.sort((a, b) => a.path.length - b.path.length);
  }
  return fragmentsJson({ actId, key: version.key }, loaded.act.citation, nodes, before, version.nodes);
}

// ───────────────────────────────────────────────────────────── search

export type EsbirkaMatch = "all_words" | "phrase" | "any_word";

export interface EsbirkaSearchInput {
  q: string;
  match: EsbirkaMatch;
  exclude?: string;
  limit: number;
  offset: number;
}

/** Acts ranked at most (the rest is counted). */
const MAX_CANDIDATES = 20_000;

interface Candidate {
  id: string;
  citation: string;
  title: string;
  year: number;
  number: string;
  named: boolean;
  inForce: boolean;
  repealed: boolean;
  announcedOnly: boolean;
}

/** The tsquery a search mode asks: every word, any word, or the words in a row (a phrase). Null when no word is left. Pure. */
export function esbirkaQuery(q: string, match: EsbirkaMatch): string | null {
  if (match === "phrase") return buildTsQuery(`"${q.replace(/["„“”]/g, " ")}"`).and;
  const built = buildTsQuery(q);
  return match === "any_word" ? (built.or ?? built.and) : built.and;
}

/** "AKTUALNE_PLATNY", "ZRUSENY", "VYHLASENY_BEZ_UCINNOSTI" as the API's search marks acts; null where the mirror cannot say which. Pure. */
export function actState(c: Pick<Candidate, "inForce" | "repealed" | "announcedOnly">): string | null {
  if (c.repealed) return "ZRUSENY";
  if (c.inForce) return "AKTUALNE_PLATNY";
  if (c.announcedOnly) return "VYHLASENY_BEZ_UCINNOSTI";
  return null;
}

/**
 * Ranking, as a lawyer looks for an act: one the query names (its title or
 * short title is the query: "občanský zákoník", "zákoník práce", "OSŘ")
 * first; then acts in force before the others; then those the case law
 * cites most (the registry's counts); then the newer. Pure.
 */
export function rankCandidates(candidates: Candidate[], cited: Map<string, number> | undefined): Candidate[] {
  const cites = (c: Candidate) => {
    const id = registryId(c.id);
    return id ? (cited?.get(id) ?? 0) : 0;
  };
  return [...candidates].sort(
    (a, b) =>
      Number(b.named) - Number(a.named) ||
      Number(b.inForce) - Number(a.inForce) ||
      cites(b) - cites(a) ||
      b.year - a.year ||
      (Number(b.number) || 0) - (Number(a.number) || 0) ||
      a.id.localeCompare(b.id),
  );
}

/** Search the acts, answered as POST /rozsirena-vyhledavani: { pocetCelkem, seznam: [{ staleUrl, nazev, stavDokumentuSbirky }] }. */
export async function searchEsbirka(
  db: Queryable,
  input: EsbirkaSearchInput,
  cited?: Map<string, number>,
  today = pragueToday(),
): Promise<{ pocetCelkem: number; seznam: Array<Record<string, unknown>> }> {
  const tsq = esbirkaQuery(input.q, input.match);
  if (!tsq) return { pocetCelkem: 0, seznam: [] };
  const exclude = input.exclude?.trim() ? (buildTsQuery(input.exclude).or ?? buildTsQuery(input.exclude).and) : null;
  const phrase = input.match === "phrase";
  // The act's words carry no positions: a phrase is looked up there by its words, then in the fragments in a row.
  const wordsTsq = phrase ? (buildTsQuery(input.q.replace(/["„“”]/g, " ")).and ?? tsq) : tsq;
  // A phrase needs its words in a row in one fragment: the acts whose fragments have it.
  const { rows } = await db.query<{
    id: string;
    citation: string;
    title: string;
    year: number;
    number: string;
    named: boolean;
    in_force: boolean;
    repealed: boolean;
    announced_only: boolean;
  }>(
    `WITH q AS (SELECT to_tsquery('simple', $1) AS tsq, CASE WHEN $2::text IS NULL THEN NULL ELSE to_tsquery('simple', $2) END AS ex,
                       to_tsquery('simple', $4) AS words)
     SELECT a.id, a.citation, a.title, a.year, a.number,
            coalesce(a.name_tsv @@ q.words, false) AS named,
            EXISTS (SELECT 1 FROM mirror.esb_version v WHERE v.act_id = a.id AND v.key <> '0000-00-00'
                    AND v.effective_from <= $3::date AND (v.effective_to IS NULL OR v.effective_to >= $3::date)) AS in_force,
            coalesce((a.meta->>'repealedOn') <= $3::text, false) AS repealed,
            NOT EXISTS (SELECT 1 FROM mirror.esb_version v WHERE v.act_id = a.id AND v.key <> '0000-00-00') AS announced_only
     FROM mirror.esb_act a, q
     WHERE a.words @@ q.words
       AND (q.ex IS NULL OR NOT a.words @@ q.ex)
       ${phrase ? "AND a.id IN (SELECT f.act_id FROM mirror.esb_fragment f, q WHERE f.tsv @@ q.tsq)" : ""}
     LIMIT ${MAX_CANDIDATES + 1}`,
    [tsq, exclude, today, wordsTsq],
  );
  const candidates: Candidate[] = rows.map((r) => ({
    id: r.id,
    citation: r.citation,
    title: r.title,
    year: Number(r.year),
    number: r.number,
    named: r.named,
    inForce: r.in_force,
    repealed: r.repealed,
    announcedOnly: r.announced_only,
  }));
  const ranked = rankCandidates(candidates.slice(0, MAX_CANDIDATES), cited);
  const page = ranked.slice(input.offset, input.offset + input.limit);
  const seznam: Array<Record<string, unknown>> = [];
  for (const c of page) {
    const key = await shownVersion(db, c.id, phrase ? tsq : null, today);
    const state = actState(c);
    seznam.push({ staleUrl: key ? staleUrlOf(c.id, key) : `/${c.id}`, nazev: c.title, ...(state ? { stavDokumentuSbirky: state } : {}) });
  }
  return { pocetCelkem: candidates.length, seznam };
}

/**
 * The version a hit links to: the one in force today (else the last that
 * was, else the first to come). For a phrase, a version that has it: the one
 * in force if it does, else the newest that does.
 */
async function shownVersion(db: Queryable, actId: string, phraseTsq: string | null, today: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string; key: string; effective_from: string | null; effective_to: string | null; has: boolean }>(
    phraseTsq
      ? `WITH hit AS (SELECT id FROM mirror.esb_fragment WHERE act_id = $1 AND tsv @@ to_tsquery('simple', $2))
         SELECT v.id::text, v.key, v.effective_from::text, v.effective_to::text,
                EXISTS (SELECT 1 FROM mirror.esb_node n WHERE n.version_id = v.id AND n.fragment_id IN (SELECT id FROM hit)) AS has
         FROM mirror.esb_version v WHERE v.act_id = $1`
      : `SELECT v.id::text, v.key, v.effective_from::text, v.effective_to::text, true AS has FROM mirror.esb_version v WHERE v.act_id = $1`,
    phraseTsq ? [actId, phraseTsq] : [actId],
  );
  const versions = rows.map((r) => ({ key: r.key, from: r.effective_from, to: r.effective_to, has: r.has }));
  const usual = pickVersion(versions, null, today);
  if (!phraseTsq || usual?.has) return usual?.key ?? null;
  const having = versions.filter((v) => v.has).sort((a, b) => (b.from ?? "").localeCompare(a.from ?? "") || b.key.localeCompare(a.key));
  return having[0]?.key ?? usual?.key ?? null;
}

export { versionType };
