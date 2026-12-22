import { STOPWORDS, buildTsQuery, foldWord, indexTerm, tokenize } from "@/src/files/text/analyze";
import { actAskedFor } from "@/src/files/index/acts";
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
import { actNames, registryId, titleAsName } from "../esbirka/search-index";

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
 * What e-Sbírka's API has no answer for — since when a § reads as it does,
 * the acts that made a wording, the implementing regulations — is read by
 * ./esbirka-context.ts.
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
  /** Nodes e-Sbírka lists for the version; more than `nodes` when its stored text is not whole. */
  nodesExpected: number;
}

export async function loadAct(db: Queryable, actId: string): Promise<{ act: ActRecord; versions: EsbirkaVersionRow[] } | null> {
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
    nodes_expected: number;
    subtype: string | null;
    title_citation: string | null;
    act_effective_from: string | null;
    act_repealed_on: string | null;
  }>(
    `SELECT id::text, key, effective_from::text, effective_to::text, to_char(announced_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS announced_at,
            loaded_as, nodes, nodes_expected, subtype, title_citation, act_effective_from::text, act_repealed_on::text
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
      nodesExpected: Number(v.nodes_expected),
    })),
  };
}

/** The act detail for a version: its key, a date (the version in force then) or none (in force today). */
export async function esbirkaDetail(db: Queryable, actId: string, date: string | null, today = pragueToday()): Promise<Record<string, unknown> | null> {
  const loaded = await loadAct(db, actId);
  if (!loaded) return null;
  const version = pickVersion(loaded.versions, date, today);
  if (!version) return null;
  return detailJson(loaded.act, version, today);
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
  /** The act the query asks for by its abbreviation, or whose name is the whole query (actAskedFor). */
  asked?: boolean;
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
 * Whether the query names the act: one of its names (its title when that is
 * a name, "zákon o …", the short title, an alias) has every word among the
 * query's words — "zákoník práce výpovědní doba" names the zákoník práce.
 * name_tsv alone cannot tell: it holds the words of all the names together
 * and was asked for ALL the query's words, so a name inside a longer query
 * went unrecognised and the act sank under the most cited ones (audit
 * 12/2026: the zákoník práce was not among the first five). Stems are
 * compared whole, not as prefixes — a wrongly named act would lead the
 * list, an unrecognised one only stays where it was. `terms` are the
 * query's stems with their variants (buildTsQuery().terms). Pure.
 */
export function namedInQuery(names: string[], terms: string[]): boolean {
  const asked = new Set(terms);
  return names.some((name) => {
    const stems = tokenize(name)
      .filter((token) => !STOPWORDS.has(foldWord(token.lower)))
      .map((token) => indexTerm(token.lower))
      .filter(Boolean);
    return stems.length > 0 && stems.every((stem) => asked.has(stem));
  });
}

/**
 * Ranking, as a lawyer looks for an act: the one asked for by its
 * abbreviation ("ZOK") or by its name alone ("insolvenční zákon" — whose
 * words stand in the names of its vyhlášky too, and the citation counts
 * that told them apart are not there for a minute after a restart); then
 * one the query names (its title or
 * short title is the query, or stands in it: "občanský zákoník", "zákoník
 * práce výpovědní doba", "OSŘ") first; then acts in force before the
 * others; then the Sbírka before the Úřední list (EU acts: 38 % of its
 * versions in force, and no Czech lawyer's first answer); then an act with
 * a name of its own before one that only amends others ("Zákon, kterým se
 * mění …" repeats the words of every act it changes); then those the case
 * law cites most (the registry's counts); then the newer. The citation
 * count enters as its logarithm: as a sort key that orders exactly as the
 * count does, and it is the form a later text-match score can be added to
 * without 89 000 citations of one act outweighing every match. Pure.
 */
export function rankCandidates(candidates: Candidate[], cited: Map<string, number> | undefined): Candidate[] {
  // The keys once per act, not once per comparison: up to 20 000 acts are sorted.
  const keyed = candidates.map((c) => {
    const id = registryId(c.id);
    return {
      c,
      sbirka: Number(!c.id.startsWith("ul")),
      ownName: Number(titleAsName(c.title) !== null),
      cites: Math.log1p(id ? (cited?.get(id) ?? 0) : 0),
    };
  });
  return keyed
    .sort(
      (a, b) =>
        Number(b.c.asked ?? false) - Number(a.c.asked ?? false) ||
        Number(b.c.named) - Number(a.c.named) ||
        Number(b.c.inForce) - Number(a.c.inForce) ||
        b.sbirka - a.sbirka ||
        b.ownName - a.ownName ||
        b.cites - a.cites ||
        b.c.year - a.c.year ||
        (Number(b.c.number) || 0) - (Number(a.c.number) || 0) ||
        a.c.id.localeCompare(b.c.id),
    )
    .map((k) => k.c);
}

/** Search the acts, answered as POST /rozsirena-vyhledavani: { pocetCelkem, seznam: [{ staleUrl, nazev, stavDokumentuSbirky }] }. */
export async function searchEsbirka(
  db: Queryable,
  input: EsbirkaSearchInput,
  cited?: Map<string, number>,
  today = pragueToday(),
): Promise<{ pocetCelkem: number; seznam: Array<Record<string, unknown>> }> {
  // A phrase is searched as it was written; elsewhere an abbreviation is also searched written out: the act's own text
  // never says "ZOK", other acts do (audit 12/2026: "ZOK" led with the vyhláška o požární prevenci). Those stay found.
  const phrase = input.match === "phrase";
  const askedFor = phrase ? null : actAskedFor(input.q);
  // Written with dots ("o. s. ř.") it falls apart into single letters, which stand in more acts than are ranked: only
  // the written-out name is searched then.
  const dotted = askedFor?.expanded != null && /(?<!\p{L})\p{L}{1,6}\./u.test(input.q);
  const written = dotted ? null : esbirkaQuery(input.q, input.match);
  const expanded = askedFor?.expanded ? esbirkaQuery(askedFor.expanded, input.match) : null;
  const tsq = written && expanded ? `( ${written} ) | ( ${expanded} )` : (expanded ?? written);
  if (!tsq) return { pocetCelkem: 0, seznam: [] };
  const exclude = input.exclude?.trim() ? (buildTsQuery(input.exclude).or ?? buildTsQuery(input.exclude).and) : null;
  const plain = buildTsQuery((askedFor?.expanded ?? input.q).replace(/["„“”]/g, " "));
  // The act's words carry no positions: a phrase is looked up there by its words, then in the fragments in a row.
  const wordsTsq = phrase ? (plain.and ?? tsq) : tsq;
  // Any of the query's words in the act's names: only such an act can be named by the query (namedInQuery).
  const anyTsq = plain.or ?? plain.and ?? wordsTsq;
  // A phrase needs its words in a row in one fragment: the acts whose fragments have it. Those are taken from the
  // GIN index over the fragments' text first (`hit`, materialised). Asked as "a.id IN (SELECT act_id … WHERE tsv @@ …)"
  // the planner went the other way round — through every fragment of every act with the words, 245 000 buffers and
  // 17 s for „výpovědní doba“ (39 s for „zkušební doba“), over the 12 s a search gets; this way 0.4 s. The fragments
  // found come along, so that the version to link to is settled without asking the index again.
  const { rows } = await db.query<{
    id: string;
    citation: string;
    title: string;
    year: number;
    number: string;
    named: boolean;
    name_hit: boolean;
    short_title: string | null;
    aliases: string[] | null;
    in_force: boolean;
    repealed: boolean;
    announced_only: boolean;
    hit_ids: string[] | null;
  }>(
    `WITH q AS (SELECT to_tsquery('simple', $1) AS tsq, CASE WHEN $2::text IS NULL THEN NULL ELSE to_tsquery('simple', $2) END AS ex,
                       to_tsquery('simple', $4) AS words, to_tsquery('simple', $5) AS anyword),
          names AS (SELECT al.act_id, array_agg(al.alias) AS aliases FROM mirror.act_alias al GROUP BY al.act_id)
          ${phrase ? ", hit AS MATERIALIZED (SELECT f.act_id, array_agg(f.id::text) AS ids FROM mirror.esb_fragment f WHERE f.tsv @@ to_tsquery('simple', $1) GROUP BY f.act_id)" : ""}
     SELECT a.id, a.citation, a.title, a.year, a.number,
            coalesce(a.name_tsv @@ q.words, false) AS named,
            coalesce(a.name_tsv @@ q.anyword, false) AS name_hit,
            a.meta->>'shortTitle' AS short_title, names.aliases,
            EXISTS (SELECT 1 FROM mirror.esb_version v WHERE v.act_id = a.id AND v.key <> '0000-00-00'
                    AND v.effective_from <= $3::date AND (v.effective_to IS NULL OR v.effective_to >= $3::date)) AS in_force,
            coalesce((a.meta->>'repealedOn') <= $3::text, false) AS repealed,
            NOT EXISTS (SELECT 1 FROM mirror.esb_version v WHERE v.act_id = a.id AND v.key <> '0000-00-00') AS announced_only,
            ${phrase ? "hit.ids" : "NULL::text[]"} AS hit_ids
     FROM mirror.esb_act a CROSS JOIN q
          ${phrase ? "JOIN hit ON hit.act_id = a.id" : ""}
          LEFT JOIN names ON names.act_id = CASE WHEN a.collection IN ('sb', 'sm') AND a.number ~ '^[0-9]+$'
                                                 THEN (CASE a.collection WHEN 'sb' THEN 'zak:' ELSE 'sm:' END) || (a.number::int)::text || '/' || a.year END
     WHERE a.words @@ q.words
       AND (q.ex IS NULL OR NOT a.words @@ q.ex)
     LIMIT ${MAX_CANDIDATES + 1}`,
    [tsq, exclude, today, wordsTsq, anyTsq],
  );
  const candidates: Candidate[] = rows.map((r) => ({
    id: r.id,
    citation: r.citation,
    title: r.title,
    asked: askedFor !== null && registryId(r.id) === askedFor.act,
    year: Number(r.year),
    number: r.number,
    // The query is the act's name (every word of it in the names), or the act's name stands in the query.
    // A name standing inside a longer query names the act only while the act is in force: "o rodině", "o odpadech"
    // are also the one-word names of repealed acts, and those must not climb over the act in force the words mean.
    named: r.named || (r.in_force && r.name_hit && namedInQuery(actNames(r.title, r.short_title, r.aliases ?? []), plain.terms)),
    inForce: r.in_force,
    repealed: r.repealed,
    announcedOnly: r.announced_only,
  }));
  const ranked = rankCandidates(candidates.slice(0, MAX_CANDIDATES), cited);
  const page = ranked.slice(input.offset, input.offset + input.limit);
  const hits = new Map(rows.map((r) => [r.id, r.hit_ids]));
  const shown = await shownVersions(
    db,
    page.map((c) => ({ id: c.id, fragments: phrase ? (hits.get(c.id) ?? []) : null })),
    today,
  );
  const seznam: Array<Record<string, unknown>> = page.map((c) => {
    const key = shown.get(c.id) ?? null;
    const state = actState(c);
    return { staleUrl: key ? staleUrlOf(c.id, key) : `/${c.id}`, nazev: c.title, ...(state ? { stavDokumentuSbirky: state } : {}) };
  });
  return { pocetCelkem: candidates.length, seznam };
}

/**
 * The version each hit of a page links to: the one in force today (else the
 * last that was, else the first to come). For a phrase (`fragments`: those
 * of the act that hold it), a version that has it: the one in force if it
 * does, else the newest that does.
 *
 * The version in force is checked first, for the whole page in one join of
 * its nodes with the fragments found; the other versions are read only for
 * the acts whose wording in force has lost the phrase. Asked per act as
 * "EXISTS (… fragment_id IN (hit))" for each version, the nodes of each
 * version were read once per fragment found (esb_node has no index on
 * fragment_id): 4.4 s for the zákoník práce alone (62 versions, 143
 * fragments), several such acts on a page. Now 0.3 s for twenty codes, and
 * 1.8 s for every version of the three acts with the most versions.
 */
async function shownVersions(
  db: Queryable,
  acts: Array<{ id: string; fragments: string[] | null }>,
  today: string,
): Promise<Map<string, string | null>> {
  const shown = new Map<string, string | null>();
  if (!acts.length) return shown;
  type Version = { id: string; key: string; from: string | null; to: string | null };
  const { rows } = await db.query<{ act_id: string; id: string; key: string; effective_from: string | null; effective_to: string | null }>(
    `SELECT v.act_id, v.id::text, v.key, v.effective_from::text, v.effective_to::text FROM mirror.esb_version v WHERE v.act_id = ANY($1::text[])`,
    [acts.map((act) => act.id)],
  );
  const versions = new Map<string, Version[]>();
  for (const r of rows) {
    const list = versions.get(r.act_id) ?? [];
    list.push({ id: r.id, key: r.key, from: r.effective_from, to: r.effective_to });
    versions.set(r.act_id, list);
  }
  const usual = new Map(acts.map((act) => [act.id, pickVersion(versions.get(act.id) ?? [], null, today)]));
  const fragments = acts.flatMap((act) => act.fragments ?? []);
  /** Which of these versions hold one of the fragments with the phrase. */
  const holding = async (versionIds: string[]): Promise<Set<string>> => {
    if (!versionIds.length || !fragments.length) return new Set();
    const found = await db.query<{ id: string }>(
      `SELECT DISTINCT n.version_id::text AS id FROM mirror.esb_node n
       WHERE n.version_id = ANY($1::bigint[]) AND n.fragment_id = ANY($2::bigint[])`,
      [versionIds, fragments],
    );
    return new Set(found.rows.map((r) => r.id));
  };
  const asked = acts.filter((act) => act.fragments !== null);
  const inUsual = await holding(asked.flatMap((act) => usual.get(act.id)?.id ?? []));
  const lacking = asked.filter((act) => !inUsual.has(usual.get(act.id)?.id ?? ""));
  const inOthers = await holding(lacking.flatMap((act) => (versions.get(act.id) ?? []).filter((v) => v.id !== usual.get(act.id)?.id).map((v) => v.id)));
  for (const act of acts) {
    const current = usual.get(act.id) ?? null;
    if (act.fragments === null || (current && inUsual.has(current.id))) {
      shown.set(act.id, current?.key ?? null);
      continue;
    }
    const having = (versions.get(act.id) ?? [])
      .filter((v) => inOthers.has(v.id))
      .sort((a, b) => (b.from ?? "").localeCompare(a.from ?? "") || b.key.localeCompare(a.key));
    shown.set(act.id, having[0]?.key ?? current?.key ?? null);
  }
  return shown;
}

export { versionType };
