import type { Queryable } from "../db/client";
import { pickVersion } from "../esbirka/model";
import { loadAct, pragueToday, type EsbirkaVersionRow } from "./esbirka";

/**
 * What stands around a provision in time, read from the copy of e-Sbírka
 * (migration 0030) — the lines esbirka_get_text and esbirka_get_act put above
 * the text (audit 12/2026: the data were stored and no route read them):
 *
 *   context    GET /v1/esbirka/acts/{c}/{y}/{n}/context?date=&sections=par_52,cl_10
 *              since which wording each § reads as it does, when it changed
 *              before and after, the acts that made those wordings, where a §
 *              that is not in the wording read is to be found;
 *   overview   GET /v1/esbirka/acts/{c}/{y}/{n}/overview
 *              the acts that made each wording, and the implementing regulations.
 *
 * Nothing here is estimated. A § is compared by the text of its fragments,
 * wording by wording; an amending act is named only where e-Sbírka's own
 * dates bear its link out (confirmedLink); and where the stored nodes of an
 * act are not all there, or a § cannot be told from another of its number,
 * the answer is null or says less. The caller prints nothing then.
 */

// ───────────────────────────────────────────────────── amending acts of a wording

/** An act that made a wording of another (e-Sbírka's link NOVELA_ZNENI). */
export interface AmendingAct {
  /** "sb/2025/120" */
  id: string;
  /** "120/2025 Sb." */
  citation: string;
  /** ZAKON, VYHLASKA, NARIZENI, NALEZ … (cis-esb-podtyp-právní-akt); null where e-Sbírka gives none. */
  subtype: string | null;
  /**
   * The act carries transitional provisions to the amended act (link
   * PRECHODNA). `articles` are the articles of the amending act that e-Sbírka
   * marks as transitional provisions ("čl. II"), where its structure names
   * them; `exact` says they are surely the ones to the amended act — the
   * amending act has one such article and transitional provisions to one act.
   */
  transitional?: { articles: string[]; exact: boolean };
}

/** The acts that made one wording. */
export interface WordingOrigin {
  acts: AmendingAct[];
  /** Further links e-Sbírka has to the wording that its own dates do not bear out — left out (confirmedLink). */
  doubtful: number;
}

/**
 * Whether e-Sbírka's own dates bear out that an act made the wording that
 * starts on `wordingFrom`. The links carry noise (audit 12/2026, finding A-1):
 * zákon č. 585/2006 Sb. is linked to the Labour Code's wordings of 2026-08-29
 * and 2027-01-01, zákon č. 460/2016 Sb. to the Civil Code's of 2027-01-01,
 * zákon č. 88/2023 Sb. to wordings of 2001. Two things tell them apart, both
 * measured on the whole Sbírka (22 181 links to consolidated wordings):
 *
 * - e-Sbírka gives an amending act a wording of its own on every day one of
 *   its parts takes effect (120/2025 Sb.: 2025-06-01, 2026-01-01; 317/2025
 *   Sb.: 2026-07-10, 2028-01-10, 2030-01-10), so the act that made a wording
 *   has one starting that day (`ownWording`) — or, where it has no
 *   consolidated wording at all (144/2024 Sb.), takes effect that day by
 *   e-Sbírka's metadata. 98.8 % of the links to a wording within a year of
 *   the act have such a wording, 28 % of those more than five years after
 *   it. The gap in years alone does not tell — effectiveness put off by five
 *   years is real (317/2025 Sb. → 2030);
 * - a wording of its own that day which another act's amendment made does
 *   not count (wordingOrigins reads `ownWording` so): an amending act gets
 *   such a wording whenever it is amended itself, and e-Sbírka then links it
 *   to the wordings its amender makes that day — zákon č. 265/2001 Sb.,
 *   amended by 285/2025 Sb., to the trestní řád's wording of 2026-01-01;
 *   zákon č. 40/1964 Sb., amended by 509/1991 Sb., as the one act behind a
 *   wording of zákon č. 52/1966 Sb. (267 links of the Sbírka, 12/2026);
 * - the wording does not start before the act existed: before both its
 *   promulgation and the effectiveness e-Sbírka gives it (an act with
 *   retroactive effect has the earlier effectiveness: 183/2022 Sb.).
 *
 * Of the 24 690 links to consolidated wordings 23 283 pass (94.3 %); of the
 * 22 125 wordings with a link, 20 812 have every link borne out and 859
 * none. A link that does not pass is not called false — it is left out, and
 * the wording's origin then counts as not fully known
 * (WordingOrigin.doubtful). Pure.
 */
export function confirmedLink(link: { wordingFrom: string | null; promulgated: string | null; effective: string | null; ownWording: boolean }): boolean {
  if (!link.wordingFrom || !(link.ownWording || link.effective === link.wordingFrom)) return false;
  const earliest = [link.promulgated, link.effective].filter((day): day is string => Boolean(day)).sort()[0];
  return earliest !== undefined && link.wordingFrom >= earliest;
}

/** A wording's acts in the order of the Sbírka: by year, then number. Pure. */
function byCitation(a: AmendingAct, b: AmendingAct): number {
  const key = (id: string): [number, number, string] => {
    const [, year, number] = id.split("/");
    return [Number(year), Number(number) || 0, id];
  };
  const [ay, an, ai] = key(a.id);
  const [by, bn, bi] = key(b.id);
  return ay - by || an - bn || ai.localeCompare(bi);
}

type OriginRow = {
  to_key: string;
  amender: string;
  citation: string;
  subtype: string | null;
  promulgated: string | null;
  effective: string | null;
  wording_from: string | null;
  own: boolean;
  transitional: string | null;
};

/**
 * The acts that made each wording of `actId`, by the wording's key, with the
 * announced version of each amending act that carries transitional
 * provisions to it (`transitionalVersion`, for transitionalArticles). One
 * read of the act's links (the index esb_link_to): 5 ms for the Labour
 * Code, 20 ms for the občanský soudní řád (12/2026). `own` — the amending
 * act has a wording of its own starting that day, and no other act's
 * amendment made that wording (confirmedLink) — is two counts and not EXISTS
 * on purpose: for an act with many links the planner hashed the EXISTS over
 * all of esb_version (a sequential scan, 113 ms).
 */
async function wordingOrigins(db: Queryable, actId: string): Promise<{ origins: Map<string, WordingOrigin>; transitionalVersion: Map<string, string> }> {
  const { rows } = await db.query<OriginRow>(
    `SELECT l.to_key, av.act_id AS amender, a.citation, av.subtype,
            av.effective_from::text AS promulgated, av.act_effective_from::text AS effective, tv.effective_from::text AS wording_from,
            ((SELECT count(*) FROM mirror.esb_version x WHERE x.act_id = av.act_id AND x.effective_from = tv.effective_from) > 0
             AND (SELECT count(*) FROM mirror.esb_link m JOIN mirror.esb_version mv ON mv.id = m.version_id
                  WHERE m.to_act = av.act_id AND m.to_key = l.to_key AND m.type = 'NOVELA_ZNENI' AND mv.act_id <> av.act_id) = 0) AS own,
            (SELECT p.version_id::text FROM mirror.esb_link p JOIN mirror.esb_version pv ON pv.id = p.version_id
             WHERE p.to_act = l.to_act AND p.type = 'PRECHODNA' AND pv.act_id = av.act_id ORDER BY p.version_id LIMIT 1) AS transitional
     FROM mirror.esb_link l
     JOIN mirror.esb_version av ON av.id = l.version_id
     JOIN mirror.esb_act a ON a.id = av.act_id
     JOIN mirror.esb_version tv ON tv.act_id = l.to_act AND tv.key = l.to_key
     WHERE l.to_act = $1 AND l.type = 'NOVELA_ZNENI' AND av.act_id <> l.to_act`,
    [actId],
  );
  const origins = new Map<string, WordingOrigin>();
  const transitionalVersion = new Map<string, string>();
  for (const row of rows) {
    const origin = origins.get(row.to_key) ?? { acts: [], doubtful: 0 };
    origins.set(row.to_key, origin);
    // One act linked twice to a wording (from two of its own versions) is one act.
    if (origin.acts.some((act) => act.id === row.amender)) continue;
    if (!confirmedLink({ wordingFrom: row.wording_from, promulgated: row.promulgated, effective: row.effective, ownWording: row.own })) {
      origin.doubtful += 1;
      continue;
    }
    origin.acts.push({ id: row.amender, citation: row.citation, subtype: row.subtype, ...(row.transitional ? { transitional: { articles: [], exact: false } } : {}) });
    if (row.transitional) transitionalVersion.set(row.amender, row.transitional);
  }
  for (const origin of origins.values()) origin.acts.sort(byCitation);
  return { origins, transitionalVersion };
}

/** Articles of one amending act named at most: past that the act is read whole. */
const MAX_TRANSITIONAL_ARTICLES = 6;

/** "<var>Čl. II</var>" → "čl. II", "<var>§ 12</var>" → "§ 12": a designation as esbirka_get_text takes it; null for anything else. Pure. */
export function designationOf(xhtml: string | null): string | null {
  const text = (xhtml ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  const article = /^(?:Čl\.|ČL\.|Článek)\s*([IVXLC]{1,8}|[0-9]{1,3}[a-z]{0,2})\.?$/u.exec(text);
  if (article) return `čl. ${article[1]}`;
  const paragraph = /^§\s*([0-9]{1,4}[a-z]{0,3})$/u.exec(text);
  return paragraph ? `§ ${paragraph[1]}` : null;
}

/**
 * The articles of an amending act that hold its transitional provisions.
 * e-Sbírka marks each with a fragment of the type
 * Block_Prechodne_Ustanoveni_Nov under the article (120/2025 Sb.: Čl. II, IV,
 * VII, X — one after the changes to each of four acts). Which article
 * belongs to which amended act the data do not say, so `exact` holds only
 * for an act with one such article and transitional provisions to one act
 * (1 786 of the 3 608 acts with a PRECHODNA link; 1 252, mostly older ones,
 * carry no such mark — then no article is named). Pure but for the read.
 */
async function transitionalArticles(db: Queryable, versionId: string): Promise<{ articles: string[]; exact: boolean }> {
  const [nodes, targets] = await Promise.all([
    db.query<{ path: string; kind: string | null; xhtml: string | null }>(
      `SELECT n.path, f.kind, f.xhtml FROM mirror.esb_node n JOIN mirror.esb_fragment f ON f.id = n.fragment_id
       WHERE n.version_id = $1 AND f.kind IN ('Block_Prechodne_Ustanoveni_Nov', 'Clanek', 'Paragraf') ORDER BY n.ord`,
      [versionId],
    ),
    db.query<{ n: number }>(`SELECT count(*)::int AS n FROM mirror.esb_link WHERE version_id = $1 AND type = 'PRECHODNA'`, [versionId]),
  ]);
  const designated = new Map(nodes.rows.filter((row) => row.kind !== "Block_Prechodne_Ustanoveni_Nov").map((row) => [row.path, row.xhtml]));
  const articles: string[] = [];
  for (const block of nodes.rows.filter((row) => row.kind === "Block_Prechodne_Ustanoveni_Nov")) {
    const label = designationOf(designated.get(block.path.slice(0, block.path.lastIndexOf("/"))) ?? null);
    // A block that sits under no article or §: where the provisions are cannot be named.
    if (!label) return { articles: [], exact: false };
    if (!articles.includes(label)) articles.push(label);
  }
  if (!articles.length || articles.length > MAX_TRANSITIONAL_ARTICLES) return { articles: [], exact: false };
  return { articles, exact: articles.length === 1 && Number(targets.rows[0]?.n ?? 0) === 1 };
}

/** Fill in where the transitional provisions of these origins' acts stand: one read per amending act. */
async function withTransitionalArticles(db: Queryable, origins: WordingOrigin[], transitionalVersion: Map<string, string>): Promise<void> {
  const wanted = new Map<string, AmendingAct[]>();
  for (const origin of origins) {
    for (const act of origin.acts) {
      if (act.transitional && transitionalVersion.has(act.id)) wanted.set(act.id, [...(wanted.get(act.id) ?? []), act]);
    }
  }
  await Promise.all(
    [...wanted].map(async ([id, acts]) => {
      const found = await transitionalArticles(db, transitionalVersion.get(id)!);
      for (const act of acts) act.transitional = found;
    }),
  );
}

// ───────────────────────────────────────────────────── one § through the wordings

/** A consolidated wording: its key (the day it starts) and its span. */
export interface Wording {
  key: string;
  from: string;
  to: string | null;
}

/** One fragment of a §, as stored: e-Sbírka's designation over it, its type and text. */
export interface ContextPart {
  /** "§ 1840 písm. f)" — the nearest designation at or above the fragment. */
  cite: string | null;
  kind: string | null;
  xhtml: string;
}

/** A day the § changed: the start of a wording in which it reads otherwise than in the wording before. */
export interface SectionChange {
  from: string;
  key: string;
  /**
   * "inserted": the wording before did not have the §; "removed": this one does not. Both are of the wordings: a §
   * whose effectiveness is put off leaves them when the act takes effect and enters them on its own day.
   */
  kind: "changed" | "inserted" | "removed";
}

export interface SectionContext {
  /** The § as the nodes' paths name it: "par_52", "cl_10". */
  segment: string;
  /**
   * The §'s fragments in the wording read, in the order of the text — the
   * caller compares them with the text it read, and uses nothing of this when
   * they are not the same provision. Null: the wording read does not have the §.
   */
  parts: ContextPart[] | null;
  /** The first of the consecutive wordings, up to the one read, in which the § reads the same. `first`: the act's first wording in e-Sbírka; `inserted`: the wording before it did not have the §. */
  since?: Wording & { first: boolean; inserted: boolean };
  /** The acts that made the wording `since`; absent for the act's first wording and where e-Sbírka links none. */
  origin?: WordingOrigin;
  /** The changes before `since`, oldest first. */
  earlier?: SectionChange[];
  /** The changes after the wording read, oldest first. */
  after?: SectionChange[];
  /** The acts that made the wording of after[0]. */
  nextOrigin?: WordingOrigin;
  /**
   * What after[0] changes, when that wording is not in force yet, the change
   * is short (CHANGE_INLINE_CHARS) and these two say all of it
   * (changedParts' `whole`): the fragments that read otherwise in it, and
   * the designations that are no longer there.
   */
  nextParts?: ContextPart[];
  nextDropped?: string[];
  /** The § in the wording in force today against the one read — only when another wording is in force today (the act is effective and not repealed). */
  today?: "same" | "differs" | "gone";
  /** For a § the wording read does not have: the runs of consecutive wordings that do, oldest first. */
  runs?: Array<{ from: string; to: string | null; lastKey: string }>;
}

export interface EsbirkaContext {
  act: { id: string; citation: string; title: string };
  /** The day in Prague the wordings were judged on. */
  today: string;
  /** The wording read. */
  version: Wording;
  /** The act's consolidated wordings in e-Sbírka: how many, the first and the last start. */
  wordings: { count: number; firstFrom: string; lastFrom: string };
  sections: SectionContext[];
}

/** Characters of changed text, at most, that a future change is sent with (the audit's § 1840: 23 characters, a second call of 2 100). */
export const CHANGE_INLINE_CHARS = 600;

/** Sections one context request takes at most (esbirka_get_text reads ten at a time, with the lettered ones between). */
export const MAX_CONTEXT_SECTIONS = 30;

/** A fragment's text for comparing two wordings: without markup, whitespace folded. Pure. */
export function plainText(xhtml: string | null): string {
  return (xhtml ?? "").replace(/<[^>]+>/g, "").replace(/&nbsp;| /g, " ").replace(/\s+/g, " ").trim();
}

/** One wording's text of the §, as one string to compare; null when the wording does not have the §. */
type Signature = string | null;

/**
 * Where a § stands in time. `signatures[i]` is its text in `timeline[i]`
 * (null: not there), `read` the wording read, `today` the wording in force
 * today (-1: none). Compared is the text, not e-Sbírka's fragment ids: a
 * fragment given a new id with the old text is no change. Pure.
 */
export function sectionHistory(
  timeline: Wording[],
  signatures: Signature[],
  read: number,
  today: number,
): Pick<SectionContext, "since" | "earlier" | "after" | "today" | "runs"> {
  const changes: Array<SectionChange & { at: number }> = [];
  for (let i = 1; i < timeline.length; i++) {
    if (signatures[i] === signatures[i - 1]) continue;
    const kind = signatures[i - 1] === null ? "inserted" : signatures[i] === null ? "removed" : "changed";
    changes.push({ at: i, from: timeline[i].from, key: timeline[i].key, kind });
  }
  const strip = ({ at: _at, ...change }: SectionChange & { at: number }): SectionChange => change;
  if (signatures[read] === null) {
    const runs: NonNullable<SectionContext["runs"]> = [];
    for (let i = 0; i < timeline.length; i++) {
      if (signatures[i] === null) continue;
      let end = i;
      while (end + 1 < timeline.length && signatures[end + 1] !== null) end++;
      runs.push({ from: timeline[i].from, to: timeline[end].to, lastKey: timeline[end].key });
      i = end;
    }
    return { runs };
  }
  const last = changes.filter((change) => change.at <= read).at(-1);
  const start = last?.at ?? 0;
  return {
    since: { ...timeline[start], first: start === 0, inserted: last?.kind === "inserted" },
    earlier: changes.filter((change) => change.at < start).map(strip),
    after: changes.filter((change) => change.at > read).map(strip),
    ...(today !== -1 && today !== read
      ? { today: signatures[today] === null ? ("gone" as const) : signatures[today] === signatures[read] ? ("same" as const) : ("differs" as const) }
      : {}),
  };
}

/**
 * What a later wording changes in a §: its fragments whose text the earlier
 * wording does not have, and the designations of the earlier wording that
 * the later one no longer has. Null when the two differ in nothing but the
 * order of the same fragments — then there is no part to show. `whole` says
 * the parts and the dropped designations account for everything that went:
 * each fragment of the earlier wording that the later one lacks either
 * stood under a dropped designation or has a changed fragment under its own.
 * A sentence without a designation of its own that is simply struck leaves
 * no such trace, and "the rest stays" would then be false. Pure.
 */
export function changedParts(before: ContextPart[], after: ContextPart[]): { parts: ContextPart[]; dropped: string[]; chars: number; whole: boolean } | null {
  const had = new Map<string, number>();
  for (const part of before) had.set(plainText(part.xhtml), (had.get(plainText(part.xhtml)) ?? 0) + 1);
  const parts: ContextPart[] = [];
  for (const part of after) {
    const text = plainText(part.xhtml);
    const left = had.get(text) ?? 0;
    if (left > 0) had.set(text, left - 1);
    else parts.push(part);
  }
  const cites = new Set(after.map((part) => part.cite).filter(Boolean));
  const dropped = [...new Set(before.map((part) => part.cite).filter((cite): cite is string => Boolean(cite) && !cites.has(cite)))];
  if (!parts.length && !dropped.length) return null;
  const has = new Map<string, number>();
  for (const part of after) has.set(plainText(part.xhtml), (has.get(plainText(part.xhtml)) ?? 0) + 1);
  const replaced = new Map<string, number>();
  for (const part of parts) replaced.set(part.cite ?? "", (replaced.get(part.cite ?? "") ?? 0) + 1);
  let whole = true;
  for (const part of before) {
    const text = plainText(part.xhtml);
    const left = has.get(text) ?? 0;
    if (left > 0) {
      has.set(text, left - 1);
      continue;
    }
    if (part.cite && dropped.includes(part.cite)) continue;
    const changed = replaced.get(part.cite ?? "") ?? 0;
    if (changed > 0) replaced.set(part.cite ?? "", changed - 1);
    else whole = false;
  }
  return { parts, dropped, chars: parts.reduce((sum, part) => sum + plainText(part.xhtml).length, 0), whole };
}

type NodeOfSection = {
  vid: string;
  seg: string;
  root: string;
  path: string;
  cite: string | null;
  fid: string;
};

/** The nodes of one § in one wording, from its own node on. */
interface Subtree {
  root: string;
  /** "norma", "prilohy", "novela": the part of the act it stands in. */
  part: string;
  nodes: NodeOfSection[];
}

/**
 * Which subtree of each wording is the § asked for. Where no wording has
 * more than one node of that designation, that node is the § — in whatever
 * part of the act e-Sbírka files it: the same § stands under "novela" in one
 * wording and under "norma" or "zaver" in the next (§ 3 of 372/2020 Sb., § 11
 * of 64/2023 Sb., § 7 of 296/2004 Sb.; some 450 §§ of the Sbírka, 12/2026),
 * and following it within one part made it leave and enter the act on days
 * its text did not change. Where a wording has several (an annex with §§ of
 * its own, an amending part's § of the same number): the first in the order
 * of the text, in the part of the act where the wording read has it (else
 * where the newest wording that has it does). Null when a wording has two
 * of them in that part, or has one only in another part — then one § cannot
 * be followed through the wordings, and nothing is said. Pure.
 */
export function chooseSubtrees(timeline: Wording[], byWording: Map<string, Subtree[]>, readKey: string): Map<string, Subtree> | null {
  const chosen = new Map<string, Subtree>();
  if (timeline.every((wording) => (byWording.get(wording.key) ?? []).length <= 1)) {
    for (const wording of timeline) {
      const only = byWording.get(wording.key)?.[0];
      if (only) chosen.set(wording.key, only);
    }
    return chosen;
  }
  const firstOf = (key: string): Subtree | undefined => [...(byWording.get(key) ?? [])].sort((a, b) => (a.root < b.root ? -1 : 1))[0];
  const anchor = firstOf(readKey) ?? [...timeline].reverse().map((wording) => firstOf(wording.key)).find(Boolean);
  if (!anchor) return chosen;
  for (const wording of timeline) {
    const subtrees = byWording.get(wording.key) ?? [];
    const inPart = subtrees.filter((subtree) => subtree.part === anchor.part);
    if (inPart.length > 1 || (!inPart.length && subtrees.length)) return null;
    if (inPart.length) chosen.set(wording.key, inPart[0]);
  }
  return chosen;
}

/** Above every ord e-Sbírka gives (its hierarchy keys are at most 8 bytes in the Civil Code). */
const ORD_END = "ff".repeat(32);

/**
 * The nodes of the §§ `segments` in every wording `versionIds`: first the
 * §'s own nodes (the last segment of the path), then what stands under each,
 * up to the next node at its depth or above. A second § of the same number
 * under the same unit is "par_48e:2" in e-Sbírka's paths: it is read as one
 * more node of "par_48e", so that chooseSubtrees sees two and follows
 * neither. One pass over the wordings'
 * nodes by the primary key — esb_node has no other index — and a short range
 * a §: measured 12/2026 at 63 ms for § 52 of the Labour Code (61 wordings),
 * 73 ms for the Civil Code, 135 ms for one § and 150 ms for ten §§ of the
 * občanský soudní řád (138 wordings, 385 000 nodes, the most in the Sbírka);
 * 0.6 s when none of it is cached. Filtering every node's path with LIKE or
 * a regular expression took 0.6–0.9 s for ten §§.
 */
async function sectionNodes(db: Queryable, versionIds: number[], segments: string[]): Promise<NodeOfSection[]> {
  const { rows } = await db.query<NodeOfSection>(
    `WITH roots AS MATERIALIZED (
       SELECT n.version_id, n.ord, n.depth, split_part(split_part(n.path, '/', -1), ':', 1) AS seg
       FROM mirror.esb_node n
       WHERE n.version_id = ANY($1::bigint[]) AND split_part(split_part(n.path, '/', -1), ':', 1) = ANY($2::text[]))
     SELECT r.version_id::text AS vid, r.seg, encode(r.ord, 'hex') AS root, c.path, c.cite, c.fragment_id::text AS fid
     FROM roots r
     CROSS JOIN LATERAL (
       SELECT c.ord, c.path, c.cite, c.fragment_id FROM mirror.esb_node c
       WHERE c.version_id = r.version_id AND c.ord >= r.ord
         AND c.ord < coalesce((SELECT x.ord FROM mirror.esb_node x
                               WHERE x.version_id = r.version_id AND x.ord > r.ord AND x.depth <= r.depth
                               ORDER BY x.ord LIMIT 1), decode($3, 'hex'))) c
     ORDER BY r.version_id, r.ord, c.ord`,
    [versionIds, segments, ORD_END],
  );
  return rows;
}

/** The designation over each node of a subtree: its own, else the nearest above it in the subtree. Pure. */
function citesOf(nodes: NodeOfSection[]): Array<string | null> {
  const open: Array<{ path: string; cite: string }> = [];
  return nodes.map((node) => {
    while (open.length && !(node.path === open.at(-1)!.path || node.path.startsWith(`${open.at(-1)!.path}/`))) open.pop();
    if (node.cite) open.push({ path: node.path, cite: node.cite });
    return open.at(-1)?.cite ?? null;
  });
}

/** The consolidated wordings in the order of time, or null when the stored text of one is not whole. */
function timelineOf(versions: Array<EsbirkaVersionRow>): Array<EsbirkaVersionRow & Wording> | null {
  const consolidated = versions.filter((v) => v.key !== "0000-00-00" && v.from) as Array<EsbirkaVersionRow & Wording>;
  // A wording with fewer nodes than e-Sbírka lists for it (672 wordings of 101 acts in 12/2026, cause not found
  // yet — audit finding A-2) may lack a part of the very § compared: nothing is said about such an act.
  if (consolidated.some((v) => !v.loaded || v.nodes === 0 || v.nodes < v.nodesExpected)) return null;
  return consolidated.sort((a, b) => a.from.localeCompare(b.from) || a.key.localeCompare(b.key));
}

/**
 * The context of the §§ `segments` ("par_52", "cl_10") in the wording of
 * `actId` that `date` names (a key, a day, or none for today's). Null when
 * the act or that wording is not here, when it is the as-announced wording
 * (it stands outside the row of consolidated wordings), or when the act's
 * stored text is not whole. A § that cannot be followed is left out of
 * `sections`.
 */
export async function esbirkaContext(db: Queryable, actId: string, date: string | null, segments: string[], today = pragueToday()): Promise<EsbirkaContext | null> {
  const loaded = await loadAct(db, actId);
  if (!loaded) return null;
  const timeline = timelineOf(loaded.versions);
  if (!timeline?.length) return null;
  const picked = pickVersion(loaded.versions, date, today);
  const read = picked ? timeline.findIndex((wording) => wording.id === picked.id) : -1;
  if (read === -1) return null;
  // "The wording in force today" is said only of an act that is law today. A wording spans today also for an act
  // not yet effective (53 acts in 12/2026: the promulgated wording runs up to the effectiveness) and for a few
  // repealed ones whose last wording e-Sbírka left open (13) — of those nothing is compared with "today".
  const { effectiveFrom, repealedOn } = loaded.act;
  const lawToday = Boolean(effectiveFrom && effectiveFrom <= today) && !(repealedOn && repealedOn <= today);
  let inForce = -1;
  timeline.forEach((wording, i) => {
    if (lawToday && wording.from <= today && (!wording.to || wording.to >= today)) inForce = i;
  });

  const wanted = [...new Set(segments)];
  const [nodes, { origins, transitionalVersion }] = await Promise.all([
    sectionNodes(db, timeline.map((wording) => wording.id), wanted),
    wordingOrigins(db, actId),
  ]);
  const keyOf = new Map(timeline.map((wording) => [String(wording.id), wording.key]));
  const fragmentIds = [...new Set(nodes.map((node) => node.fid))];
  const fragments = new Map<string, { kind: string | null; xhtml: string | null }>();
  if (fragmentIds.length) {
    const { rows } = await db.query<{ id: string; kind: string | null; xhtml: string | null }>(
      `SELECT id::text, kind, xhtml FROM mirror.esb_fragment WHERE id = ANY($1::bigint[])`,
      [fragmentIds],
    );
    for (const row of rows) fragments.set(row.id, { kind: row.kind, xhtml: row.xhtml });
  }

  const sections: SectionContext[] = [];
  const shownOrigins: WordingOrigin[] = [];
  for (const segment of wanted) {
    const byWording = new Map<string, Subtree[]>();
    for (const node of nodes) {
      if (node.seg !== segment) continue;
      const key = keyOf.get(node.vid)!;
      const subtrees = byWording.get(key) ?? [];
      byWording.set(key, subtrees);
      let subtree = subtrees.find((s) => s.root === node.root);
      if (!subtree) subtrees.push((subtree = { root: node.root, part: node.path.split("/")[1] ?? "", nodes: [] }));
      subtree.nodes.push(node);
    }
    const chosen = chooseSubtrees(timeline, byWording, timeline[read].key);
    if (!chosen) continue;
    // A node whose fragment is not stored would read as a change that is none.
    if ([...chosen.values()].some((subtree) => subtree.nodes.some((node) => !fragments.has(node.fid)))) continue;
    const partsOf = (key: string): ContextPart[] | null => {
      const subtree = chosen.get(key);
      if (!subtree) return null;
      const cites = citesOf(subtree.nodes);
      return subtree.nodes.map((node, i) => ({ cite: cites[i], kind: fragments.get(node.fid)!.kind, xhtml: fragments.get(node.fid)!.xhtml ?? "" }));
    };
    const signatures = timeline.map((wording) => {
      const parts = partsOf(wording.key);
      return parts ? parts.map((part) => plainText(part.xhtml)).join("\n") : null;
    });
    const history = sectionHistory(timeline.map(({ key, from, to }) => ({ key, from, to })), signatures, read, inForce);
    const section: SectionContext = { segment, parts: partsOf(timeline[read].key), ...history };
    if (section.since && !section.since.first) {
      const origin = origins.get(section.since.key);
      if (origin?.acts.length) shownOrigins.push((section.origin = structuredClone(origin)));
    }
    const next = section.after?.[0];
    if (next) {
      const origin = origins.get(next.key);
      if (origin?.acts.length) shownOrigins.push((section.nextOrigin = structuredClone(origin)));
      // The text of a change is sent only for a wording not in force yet: that is the one a reader of today's law must hear of.
      if (next.from > today && next.kind === "changed") {
        const change = changedParts(section.parts ?? [], partsOf(next.key) ?? []);
        if (change && change.whole && change.chars <= CHANGE_INLINE_CHARS) {
          section.nextParts = change.parts;
          section.nextDropped = change.dropped;
        }
      }
    }
    sections.push(section);
  }
  await withTransitionalArticles(db, shownOrigins, transitionalVersion);
  const { key, from, to } = timeline[read];
  return {
    act: { id: loaded.act.id, citation: loaded.act.citation, title: loaded.act.title },
    today,
    version: { key, from, to },
    wordings: { count: timeline.length, firstFrom: timeline[0].from, lastFrom: timeline.at(-1)!.from },
    sections,
  };
}

// ───────────────────────────────────────────────────── the act as a whole

/** Implementing regulations listed at most. */
const MAX_IMPLEMENTING_LISTED = 8;

export interface EsbirkaOverview {
  /** The acts that made each wording, by the wording's key; a wording e-Sbírka links no act to is not here. */
  origins: Record<string, WordingOrigin>;
  /**
   * The regulations that carry the act out (e-Sbírka's link PROVADEC): how
   * many, how many of them not repealed on `today`, how many of those are
   * regulations of their own (`own` — not ones whose title says they amend or
   * repeal another), and the newest of these.
   */
  implementing: { total: number; notRepealed: number; own: number; newest: Array<{ citation: string; title: string }> } | null;
}

/**
 * Whether a regulation's title opens as an amendment or a repeal of another:
 * "Nařízení vlády, kterým se mění nařízení vlády č. 351/2013 Sb., …",
 * "Vyhláška o změně vyhlášky …". Judged on the first clause, so that
 * "Nařízení vlády, kterým se určuje výše úroků z prodlení …" and "Vyhláška,
 * kterou se provádí … a kterou se mění …" stay regulations of their own.
 * Such a title is left out of the list, never out of the count. Pure.
 */
export function amendsOnly(title: string): boolean {
  const t = title.replace(/\s+/g, " ").trim();
  return /^[^,]*,\s*kter(?:ým|ou)\s+se\s+(?:mění|doplňuj|zrušuj|ruší)/iu.test(t) || /^\S+(?:\s+\S+){0,2}\s+o\s+změně\s/iu.test(t);
}

/** What esbirka_get_act says of the act beside its detail and history; null when the act is not here. */
export async function esbirkaOverview(db: Queryable, actId: string, today = pragueToday()): Promise<EsbirkaOverview | null> {
  const exists = await db.query(`SELECT 1 FROM mirror.esb_act WHERE id = $1`, [actId]);
  if (!exists.rows.length) return null;
  const [{ origins }, implementing] = await Promise.all([
    wordingOrigins(db, actId),
    db.query<{ id: string; citation: string; title: string; year: number; number: string; repealed_on: string | null }>(
      // The day of repeal as loadAct takes it: the act's metadata, else its versions' (9 acts in 12/2026 have it only there).
      `SELECT DISTINCT a.id, a.citation, a.title, a.year, a.number,
              coalesce(a.meta->>'repealedOn', (SELECT max(v.act_repealed_on)::text FROM mirror.esb_version v WHERE v.act_id = a.id)) AS repealed_on
       FROM mirror.esb_link l JOIN mirror.esb_version av ON av.id = l.version_id JOIN mirror.esb_act a ON a.id = av.act_id
       WHERE l.to_act = $1 AND l.type = 'PROVADEC' AND av.act_id <> l.to_act`,
      [actId],
    ),
  ]);
  const live = implementing.rows.filter((row) => !row.repealed_on || row.repealed_on.slice(0, 10) > today);
  const own = live
    .filter((row) => !amendsOnly(row.title))
    .sort((a, b) => Number(b.year) - Number(a.year) || (Number(b.number) || 0) - (Number(a.number) || 0) || b.id.localeCompare(a.id));
  return {
    origins: Object.fromEntries([...origins].filter(([, origin]) => origin.acts.length || origin.doubtful)),
    implementing: implementing.rows.length
      ? {
          total: implementing.rows.length,
          notRepealed: live.length,
          own: own.length,
          newest: own.slice(0, MAX_IMPLEMENTING_LISTED).map((row) => ({ citation: row.citation, title: row.title.replace(/\s+/g, " ").trim() })),
        }
      : null,
  };
}
