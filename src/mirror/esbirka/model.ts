import type { DumpItem } from "./dump";

/**
 * e-Sbírka's open data (./dump.ts) as rows of the mirror (migration 0030),
 * and those rows back as the answers of e-Sbírka's REST API
 * (src/sources/esbirka.ts reads them as it reads the API). Pure.
 *
 * Naming: e-Sbírka's own words where it has them. A time version (znění) is
 * identified by its `znění-dokument-id`, which the nodes of 003 name too; an
 * act by its ELI "sb/2012/89"; a version's key is its date ("2026-01-01") or
 * "0000-00-00" for the act as announced.
 */

const ELI_RE = /\/eli\/cz\/([a-z0-9]+)\/(\d{4})\/([^/]+)(?:\/(\d{4}-\d{2}-\d{2}|0000-00-00))?(?:\/(.*))?$/;

export interface EliParts {
  collection: string;
  year: number;
  number: string;
  key: string | null;
  /** What follows the version: "dokument/norma/cast_1/par_1". */
  rest: string | null;
}

/** "esel-esb:eli/cz/sb/2012/89/2026-01-01/dokument/…" or "/eli/cz/sb/2012/89" → its parts; null for anything else (an EU ELI). Pure. */
export function parseEli(iri: string): EliParts | null {
  const m = ELI_RE.exec(iri.replace(/^esel-esb:/, "/"));
  if (!m) return null;
  return { collection: m[1], year: Number(m[2]), number: m[3], key: m[4] ?? null, rest: m[5] ?? null };
}

export const actIdOf = (eli: Pick<EliParts, "collection" | "year" | "number">): string => `${eli.collection}/${eli.year}/${eli.number}`;

const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const bool = (value: unknown): boolean => value === true;
const code = (value: unknown): string | null => {
  // { "iri": "esel-esb:cis-esb-podtyp-právní-akt/položka/VYHLASKA" } → "VYHLASKA"
  const iri = value && typeof value === "object" ? str((value as { iri?: unknown }).iri) : null;
  return iri ? iri.slice(iri.lastIndexOf("/") + 1) : null;
};
const day = (value: unknown): string | null => {
  const s = str(value);
  return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
};

/** A link of a version to another act (znění-vazba-akt): who amends, repeals or carries out whom. */
export interface VersionLink {
  type: string;
  toAct: string;
  toKey: string | null;
}

/** Link types kept: amendments (NOVELA_ZNENI → the version they made), derogations, implementing acts, transitional provisions, republications. References (ODKAZ, ODKAZ_EU) are not. */
const KEPT_LINKS = new Set(["NOVELA_ZNENI", "DER_MENI", "DER_RUSI", "PROVADEC", "PRECHODNA", "REPUBLIK"]);

export interface VersionRow {
  id: number;
  actId: string;
  collection: string;
  year: number;
  number: string;
  key: string;
  citation: string;
  title: string;
  /** "o výkonu znalecké činnosti" — the title as cited after the number. */
  titleCitation: string | null;
  /** ZAKON, VYHLASKA, NARIZENI_VLADY, USTAVNI_ZAKON, NALEZ, SDELENI … (cis-esb-podtyp-právní-akt). */
  subtype: string | null;
  from: string | null;
  to: string | null;
  repealed: boolean;
  neverEffective: boolean;
  /** KONSOL (consolidated), … (cis-esb-typ-znění). */
  kind: string | null;
  /** PUBLIKOV … (cis-esb-stav-vyhlášení-aktu). */
  state: string | null;
  changedAt: string | null;
  announcedAt: string | null;
  actEffectiveFrom: string | null;
  actRepealedOn: string | null;
  nodes: number;
  links: VersionLink[];
  /** Further fields as e-Sbírka gives them (the issue of the Sbírka, the approver, territorial validity …). */
  meta: Record<string, unknown>;
}

/**
 * One item of 001PravniAktZneni → the version row; null when it is not a
 * Czech act's version, or not the published record of it. The dump carries
 * the working records of a version beside the published one — the same ELI
 * under another document id, in the states DEPUBLIK, STORNO and DALSINOV (608
 * of 119 078 in 12/2026, some with another end of validity or other nodes);
 * e-Sbírka publishes the one in the state PUBLIKOV, exactly one a version.
 */
export function versionRow(item: DumpItem): VersionRow | null {
  const eli = parseEli(String(item.iri ?? ""));
  const id = num(item["znění-dokument-id"]);
  if (!eli || !eli.key || eli.rest || id === null) return null;
  const state = str(item["cis-esb-stav-vyhlášení-aktu-položka"]);
  if (state && state !== "PUBLIKOV") return null;
  const links: VersionLink[] = [];
  for (const link of Array.isArray(item["znění-vazba-akt"]) ? (item["znění-vazba-akt"] as DumpItem[]) : []) {
    const type = str(link["cis-esb-typ-vazby-položka"]);
    const target = parseEli(String((link["právní-akt-znění"] as DumpItem | undefined)?.iri ?? ""));
    if (!type || !KEPT_LINKS.has(type) || !target) continue;
    links.push({ type, toAct: actIdOf(target), toKey: target.key });
  }
  const castka = (item["znění-částka"] ?? null) as DumpItem | null;
  const fragments = item["právní-akt-znění-fragment"];
  return {
    id,
    actId: actIdOf(eli),
    collection: eli.collection,
    year: eli.year,
    number: eli.number,
    key: eli.key,
    citation: str(item["akt-citace"]) ?? `${eli.number}/${eli.year}`,
    title: str(item["akt-název-vyhlášený"]) ?? "",
    titleCitation: str(item["metadata-název-citace"]),
    subtype: code(item["cis-esb-podtyp-právní-akt"]),
    from: day(item["znění-datum-účinnosti-od"]),
    to: day(item["znění-datum-účinnosti-do"]),
    repealed: bool(item["znění-je-zrušen"]),
    neverEffective: bool(item["znění-nikdy-nebyl-účinný"]),
    kind: str(item["cis-esb-typ-znění-položka"]),
    state: str(item["cis-esb-stav-vyhlášení-aktu-položka"]),
    changedAt: str(item["znění-datum-čas-poslední-změny"]),
    announcedAt: castka ? str(castka["částka-datum-čas-vyhlášení"]) : null,
    actEffectiveFrom: day(item["metadata-datum-účinnosti-od"]),
    actRepealedOn: day(item["metadata-datum-zrušení"]),
    nodes: Array.isArray(fragments) ? fragments.length : 0,
    links,
    meta: {
      ...(castka ? { castka: str(castka["částka-citace"]) } : {}),
      ...(str(item["znění-kód"]) ? { kod: str(item["znění-kód"]) } : {}),
      ...(num(item["znění-id"]) !== null ? { zneniId: num(item["znění-id"]) } : {}),
      ...(str(item["znění-účinnost-textem"]) ? { ucinnostTextem: str(item["znění-účinnost-textem"]) } : {}),
      ...(code(item["cis-esb-územní-platnost"]) ? { uzemniPlatnost: code(item["cis-esb-územní-platnost"]) } : {}),
      ...(code(item["cis-esb-druh-právního-aktu"]) ? { druh: code(item["cis-esb-druh-právního-aktu"]) } : {}),
    },
  };
}

export interface NodeRow {
  versionId: number;
  /** The node's place in the text: e-Sbírka's hierarchy key, bytewise in text order (hex). */
  ord: string;
  fragmentId: number;
  /** The ELI path after the version: "dokument/norma/cast_1/par_1/odst_1". */
  path: string;
  /** e-Sbírka's designation of the node ("§ 1 písm. a)", "Část 2 Hlava 1", "pozn. 43a"); null for the text under it. */
  cite: string | null;
  depth: number;
}

/** One item of 003PravniAktZneniFragment → the node row; null when it is incomplete. */
export function nodeRow(item: DumpItem): NodeRow | null {
  const versionId = num(item["znění-dokument-id"]);
  const fragmentId = num((item["právní-akt-fragment"] as DumpItem | null)?.["fragment-id"]);
  const ord = str(item["znění-fragment-hierarchie-hex"]);
  const eli = parseEli(String(item["znění-fragment-eli"] ?? ""));
  if (versionId === null || fragmentId === null || !ord || !/^(?:[0-9A-Fa-f]{2})+$/.test(ord) || !eli?.rest) return null;
  const hierarchy = str(item["znění-fragment-hierarchie"]) ?? "/";
  return {
    versionId,
    ord: ord.toUpperCase(),
    fragmentId,
    path: eli.rest,
    cite: str(item["znění-fragment-citace"])?.trim() || null,
    depth: hierarchy.split("/").filter(Boolean).length,
  };
}

export interface FragmentRow {
  id: number;
  kind: string | null;
  xhtml: string | null;
}

/** One item of 004PravniAktFragment → the fragment row. */
export function fragmentRow(item: DumpItem): FragmentRow | null {
  const id = num(item["fragment-id"]);
  if (id === null) return null;
  return { id, kind: str(item["cis-esb-typ-fragmentu-položka"]), xhtml: typeof item["fragment-text"] === "string" ? (item["fragment-text"] as string) : null };
}

/** One item of 006PravniAktMetadata → the act's own data, keyed by its ELI. */
export function metadataRow(item: DumpItem): { actId: string; meta: Record<string, unknown> } | null {
  const eli = parseEli(String(item["akt-iri"] ?? ""));
  if (!eli || eli.key) return null;
  const pick: Record<string, unknown> = {};
  for (const [from, to] of [
    ["metadata-název-zkrácený", "shortTitle"],
    ["metadata-název-citace", "titleCitation"],
    ["metadata-datum-schválení", "approvedOn"],
    ["metadata-datum-účinnosti-od", "effectiveFrom"],
    ["metadata-datum-účinnosti-do", "effectiveTo"],
    ["metadata-datum-platnosti-do", "validTo"],
    ["metadata-datum-zrušení", "repealedOn"],
    ["metadata-účinnost-textem", "effectiveText"],
    ["metadata-zrušení-textem", "repealedText"],
    ["cis-esb-podtyp-právní-akt-položka", "subtype"],
    ["cis-esb-typ-právní-akt-položka", "type"],
    ["cis-esb-druh-aktu-položka", "druh"],
    ["cis-esb-územní-platnost-položka", "territory"],
    ["cis-esb-kompatibilita-eu-položka", "euCompatibility"],
  ] as const) {
    const value = item[from];
    if (value !== null && value !== undefined && value !== "") pick[to] = value;
  }
  return { actId: actIdOf(eli), meta: pick };
}

// ---------- back to the REST API's shapes ----------

/** Fragments per page, as e-Sbírka's /fragmenty serves them (the Civil Code: 10 472 nodes, 11 pages). */
export const FRAGMENT_PAGE_SIZE = 1000;

/** The staleUrl of a version: "/sb/2012/89/2026-01-01". */
export const staleUrlOf = (actId: string, key: string): string => `/${actId}/${key}`;

/**
 * The version's type as the API's detail and history name it, judged on
 * `today`: VYHLASENE (as announced, key 0000-00-00), BUDOUCI (not in force
 * yet), AKTUALNI (in force), MINULE (ended), MINULE_NEUCINNE (ended before
 * the act took effect: the days between its announcement and its
 * effectiveness). Pure.
 */
export function versionType(
  version: { key: string; from: string | null; to: string | null },
  actEffectiveFrom: string | null,
  today: string,
): string {
  if (version.key === "0000-00-00") return "VYHLASENE";
  if (version.from && version.from > today) return "BUDOUCI";
  if (version.to && version.to < today) return actEffectiveFrom && version.to < actEffectiveFrom ? "MINULE_NEUCINNE" : "MINULE";
  return "AKTUALNI";
}

export interface ActRecord {
  id: string;
  collection: string;
  citation: string;
  title: string;
  titleCitation: string | null;
  subtype: string | null;
  effectiveFrom: string | null;
  repealedOn: string | null;
  /** "89/2012 Sb." — the act that repealed it, when e-Sbírka links one. */
  repealedBy: string | null;
}

export interface VersionRecord {
  id: number;
  key: string;
  from: string | null;
  to: string | null;
  announcedAt: string | null;
}

/** The word an act's kind takes in "Vyhláška č. 503/2020 Sb." — from the title's own first words. */
function kindWord(title: string): string | null {
  const m = /^(Ústavní zákon|Zákonné opatření předsednictva Federálního shromáždění|Zákonné opatření|Zákon|Vyhláška|Nařízení vlády|Nařízení|Sdělení|Nález Ústavního soudu|Usnesení|Rozhodnutí|Opatření|Dekret|Úplné znění)\b/u.exec(title);
  return m ? m[1] : null;
}

/** The genitive of each kind, for "ve znění vyhlášky č. 286/2025 Sb.". A kind not listed here is not written out. */
const GENITIVE: Record<string, string> = {
  ZAKON: "zákona",
  USTAVNI_ZAKON: "ústavního zákona",
  VYHLASKA: "vyhlášky",
  NARIZENI_VLADY: "nařízení vlády",
  NALEZ: "nálezu Ústavního soudu",
  ZAKONNE_OPATRENI: "zákonného opatření",
};

/** "Vyhláška č. 503/2020 Sb., o výkonu znalecké činnosti" — null when the kind or the cited title is not known. Pure. */
export function fullCitation(act: ActRecord): string | null {
  const kind = kindWord(act.title);
  if (!kind || !act.titleCitation) return null;
  return `${kind} č. ${act.citation}, ${act.titleCitation}`;
}

/**
 * The citation with the amendments that made this version: "… ve znění
 * vyhlášky č. 286/2025 Sb.". `amendments` are the acts linked as having made
 * one of the act's versions up to this one (NOVELA_ZNENI), oldest first; one
 * of a kind without a known genitive leaves the whole list out rather than
 * name it wrongly. Pure.
 */
export function citationWithAmendments(act: ActRecord, amendments: Array<{ citation: string; subtype: string | null }>): string | null {
  const base = fullCitation(act);
  if (!base) return null;
  if (!amendments.length) return base;
  const named = amendments.map((a) => (a.subtype && GENITIVE[a.subtype] ? `${GENITIVE[a.subtype]} č. ${a.citation}` : null));
  if (named.some((n) => n === null)) return base;
  const list = named.length === 1 ? named[0]! : `${named.slice(0, -1).join(", ")} a ${named.at(-1)}`;
  return `${base} ve znění ${list}`;
}

/** The detail of a version as GET /dokumenty-sbirky/{staleUrl} answers it (the fields src/sources/esbirka.ts reads). Pure. */
export function detailJson(
  act: ActRecord,
  version: VersionRecord,
  amendments: Array<{ citation: string; subtype: string | null }>,
  today: string,
): Record<string, unknown> {
  const staleUrl = staleUrlOf(act.id, version.key);
  const out: Record<string, unknown> = {
    staleUrl,
    nazev: act.title,
    eli: `/eli/cz${staleUrl}`,
    typZneni: versionType(version, act.effectiveFrom, today),
  };
  const full = fullCitation(act);
  if (full) out.uplnaCitace = full;
  const withAmendments = citationWithAmendments(act, amendments);
  if (withAmendments) out.uplnaCitaceSNovelami = withAmendments;
  if (version.announcedAt) out.datumCasVyhlaseni = version.announcedAt;
  if (act.effectiveFrom) out.datumUcinnostiOd = act.effectiveFrom;
  if (version.from) out.datumUcinnostiZneniOd = version.from;
  if (version.to) out.datumUcinnostiZneniDo = version.to;
  if (act.repealedOn) out.datumZruseni = act.repealedOn;
  if (act.repealedBy) out.rusiciDokumentSbirky = { kodDokumentuSbirky: act.repealedBy };
  return out;
}

/** The history as GET /dokumenty-sbirky/{staleUrl}/historie answers it: newest first. Pure. */
export function historyJson(act: ActRecord, versions: VersionRecord[], today: string): { historie: Array<Record<string, unknown>> } {
  const sorted = [...versions].sort((a, b) => (a.from ?? "").localeCompare(b.from ?? "") || a.key.localeCompare(b.key)).reverse();
  return {
    historie: sorted.map((version, i) => ({
      staleUrl: staleUrlOf(act.id, version.key),
      typZneni: versionType(version, act.effectiveFrom, today),
      cisloZneni: sorted.length - i,
      ...(version.from ? { datumUcinnostiZneniOd: version.from } : {}),
      ...(version.to ? { datumUcinnostiZneniDo: version.to } : {}),
    })),
  };
}

/**
 * Which version of an act a staleUrl names, as the REST detail resolves it:
 * a key names its own version; a date names the one in force that day; no
 * date the one in force `today`, else the last one that was, else the
 * earliest published (an act not in force yet). The as-announced version
 * (0000-00-00) answers only when asked for by its key. Null when the act has
 * no version for that date. Pure.
 */
export function pickVersion<V extends { key: string; from: string | null; to: string | null }>(
  versions: V[],
  date: string | null,
  today: string,
): V | null {
  if (date) {
    const exact = versions.find((v) => v.key === date);
    if (exact) return exact;
  }
  const consolidated = versions.filter((v) => v.key !== "0000-00-00" && v.from);
  const at = date ?? today;
  const inForce = consolidated.filter((v) => v.from! <= at && (!v.to || v.to >= at)).sort((a, b) => b.from!.localeCompare(a.from!))[0];
  if (inForce) return inForce;
  if (date) return null;
  const past = consolidated.filter((v) => v.from! <= today).sort((a, b) => b.from!.localeCompare(a.from!))[0];
  if (past) return past;
  const future = consolidated.sort((a, b) => a.from!.localeCompare(b.from!))[0];
  return future ?? versions.find((v) => v.key === "0000-00-00") ?? null;
}

export interface NodeRecord {
  path: string;
  cite: string | null;
  depth: number;
  kind: string | null;
  xhtml: string | null;
}

/**
 * The nodes of one page as GET …/fragmenty?cisloStranky=N answers them.
 * `before` is the designation that stands over the page's first node (the
 * last one above it), since the text under a designated node carries its
 * designation in the API ("§ 1 vyhlášky …" over the heading "Předmět
 * úpravy"); the act's citation follows each designation as it does there. Pure.
 */
export function fragmentsJson(
  version: { actId: string; key: string },
  actCitation: string,
  nodes: NodeRecord[],
  before: Array<{ path: string; cite: string }>,
  totalNodes: number,
): { seznam: Array<Record<string, unknown>>; pocetStranek: number } {
  const prefix = `/eli/cz/${version.actId}/${version.key}/`;
  // The designations open above each node: a stack of (path, cite) from the outermost.
  const open = [...before];
  const seznam = nodes.map((node) => {
    while (open.length && !(node.path === open.at(-1)!.path || node.path.startsWith(`${open.at(-1)!.path}/`))) open.pop();
    if (node.cite) open.push({ path: node.path, cite: node.cite });
    const cite = open.at(-1)?.cite;
    return {
      eli: prefix + node.path,
      kodTypuFragmentu: node.kind,
      hloubka: node.depth,
      ...(node.xhtml !== null ? { xhtml: node.xhtml } : {}),
      ...(cite ? { zkracenaCitace: `${cite} ${actCitation}` } : {}),
    };
  });
  return { seznam, pocetStranek: Math.max(1, Math.ceil(totalNodes / FRAGMENT_PAGE_SIZE)) };
}
