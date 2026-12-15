import { findIdentSpans, fullYear } from "@/src/files/index/identifiers";
import { foldWord } from "@/src/files/text/analyze";
import { courtOfJusticeCode, courtsInGenitive } from "./courts";
import type { MirrorSource } from "./types";

/**
 * The decisions a decision reviews: what a dovolání, kasační stížnost,
 * odvolání or ústavní stížnost was filed against, read from the záhlaví
 * ("o dovolání žalobkyně proti rozsudku Krajského soudu v Brně ze dne
 * 26. 1. 2017, č. j. 83 Co 183/2013-791"), and for the general courts also
 * from the record justice.cz keeps with the decision (affectedDocs), which
 * names the decisions an opravné or doplňující usnesení changes as well.
 *
 * Only the záhlaví is read: the reasoning names many decisions, and which of
 * them was contested cannot be told there. A reference counts when it has all
 * of: the kind of decision, a court this module knows, and the file number —
 * a decision of an authority ("proti rozhodnutí žalovaného") is not one. What
 * does not read cleanly ends the list rather than being guessed. Pure.
 */

/** Bump to have the stored rows re-read. */
export const CONTESTED_VERSION = 2;

export const CONTESTED_KINDS = ["rozsudek", "usneseni", "nalez", "prikaz", "rozkaz", "rozhodnuti"] as const;
export type ContestedKind = (typeof CONTESTED_KINDS)[number];

/**
 * prezkum: decided on a remedy against it; oprava / doplneni: an opravné / doplňující usnesení of the same court;
 * predchozi: a decision of the first instance in the same case, which the decision reviewed was itself about.
 */
export const CONTESTED_RELATIONS = ["prezkum", "oprava", "doplneni", "predchozi"] as const;
export type ContestedRelation = (typeof CONTESTED_RELATIONS)[number];

export interface Contested {
  /**
   * Identifier keys of its sp. zn. ("sz:83co183-2013") — what decision_key holds. Several where the court
   * writes several numbers for one decision (joined files, an insolvency case with the number of each instance).
   */
  keys: string[];
  /** The file number as written ("83 Co 183/2013-791"). */
  reference: string;
  /** Canonical court name (courts.ts). */
  court: string;
  /** ISO date, null when the text does not give one that reads. */
  decidedOn: string | null;
  kind: ContestedKind | null;
  relation: ContestedRelation;
  via: "zahlavi" | "metadata" | "oduvodneni";
}

// ---------------------------------------------------------------------------
// The záhlaví.

const ODD_SPACES = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g;

const KIND_RE =
  /(?<![\p{L}]|datum\s)(rozsudk(?:u|ům|ů)|usnesení(?:m)?|nález(?:u|ům|ů)|(?:trestní(?:mu|m|ch)\s+)?příkaz(?:u|ům|ů)|(?:(?:elektronick\p{L}+|směnečn\p{L}+)\s+)?(?:platební(?:mu|m|ch)\s+)?rozkaz(?:u|ům|ů)|rozhodnutí(?:m)?)(?![\p{L}])/giu;

function kindOf(word: string): ContestedKind {
  const w = word.toLowerCase();
  if (w.startsWith("rozsud")) return "rozsudek";
  if (w.startsWith("usnes")) return "usneseni";
  if (w.startsWith("nález")) return "nalez";
  if (w.includes("příkaz")) return "prikaz";
  if (w.includes("rozkaz")) return "rozkaz";
  return "rozhodnuti";
}

const MONTHS: Record<string, number> = {
  ledna: 1, února: 2, března: 3, dubna: 4, května: 5, června: 6, července: 7, srpna: 8, září: 9, října: 10, listopadu: 11, prosince: 12,
};
const DATE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}.])(?:(?:ze\\s+dne|ze|z|dne)\\s+)?(\\d{1,2})\\s*\\.\\s*(\\d{1,2}\\s*\\.|${Object.keys(MONTHS).join("|")})\\s*(\\d{4})(?![\\p{N}])`,
  "giu",
);

function isoDate(day: string, month: string, year: string): string | null {
  const d = Number(day);
  const m = /^\d/.test(month) ? Number(month.replace(/\D/g, "")) : MONTHS[month.toLowerCase()];
  const y = Number(year);
  if (!m || m > 12 || d < 1 || d > 31 || y < 1950 || y > 2100) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const SAME_COURT_RE = /(?<![\p{L}])téhož\s+soudu(?![\p{L}])/giu;

const ONE_LABEL = "(?:č\\s*\\.?\\s*j\\s*\\.?|sp\\s*\\.?\\s*zn\\s*\\.?|spis\\.\\s*zn\\.|zn\\.|číslo\\s+jednací|spisov\\p{L}+\\s+značk\\p{L}+)";
/** "č. j.", "sp. zn.", however the typist spaced them, also doubled ("sp. zn. č. j."). */
const REF_LABEL = `(?<![\\p{L}])(?:pod\\s+)?(?:ve\\s+věci\\s+)?${ONE_LABEL}(?:\\s*${ONE_LABEL})?`;
const SENATELESS_RE = new RegExp(
  `(?<=${REF_LABEL}\\s*:?\\s*)(\\p{Lu}\\p{L}{0,5})\\.?\\s*(\\d{1,6})\\s*\\/\\s*(\\d{4}|\\d{2})(?![\\p{N}/])(?:\\s*[-‐‑‒–—−]\\s*\\d{1,4}(?![\\p{N}/]))?`,
  "gu",
);
/** "č. j. 51 Co 92, 93/2004-95": files joined into one; the first is the one the decision goes by. */
const JOINED_FILES_RE = new RegExp(
  `(?<=${REF_LABEL}\\s*:?\\s*)(\\d{1,3})\\s*(\\p{Lu}\\p{L}{0,5})\\s*(\\d{1,6})(?:\\s*,\\s*\\d{1,6}){1,4}\\s*\\/\\s*(\\d{4}|\\d{2})(?![\\p{N}/])(?:\\s*[-‐‑‒–—−]\\s*\\d{1,4}(?![\\p{N}/]))?`,
  "gu",
);
const INSOLVENCY_LIST = /^\s*[-‐‑‒–—−]\s*[A-Z]\d{0,3}\s*[-‐‑‒–—−]\s*\d{1,4}(?![\p{N}/])/u;
const written = (ref: string) => ref.replace(/\s+/g, " ").replace(/\s*[-‐‑‒–—−]\s*/g, "-").trim();

type Token =
  | { type: "kind"; start: number; end: number; kind: ContestedKind }
  | { type: "court"; start: number; end: number; court: string | null }
  | { type: "date"; start: number; end: number; date: string | null }
  | { type: "ref"; start: number; end: number; key: string; reference: string };

function tokens(t: string): Token[] {
  const found: Token[] = [];
  for (const m of t.matchAll(KIND_RE)) found.push({ type: "kind", start: m.index, end: m.index + m[0].length, kind: kindOf(m[1]) });
  for (const c of courtsInGenitive(t)) found.push({ type: "court", ...c });
  for (const m of t.matchAll(SAME_COURT_RE)) found.push({ type: "court", start: m.index, end: m.index + m[0].length, court: null });
  for (const m of t.matchAll(DATE_RE)) found.push({ type: "date", start: m.index, end: m.index + m[0].length, date: isoDate(m[1], m[2], m[3]) });
  for (const span of findIdentSpans(t)) {
    const key = span.keys.find((k) => k.startsWith("sz:"));
    if (!key) continue;
    // "3 VSPH 480/2017-A-85": the insolvency courts' list number.
    const end = span.end + (t.slice(span.end).match(INSOLVENCY_LIST)?.[0].length ?? 0);
    found.push({ type: "ref", start: span.start, end, key, reference: written(t.slice(span.start, end)) });
  }
  // A file number without a senate ("Nco 42/2014-4951") is no identifier anywhere else; right after "č. j." it is one.
  for (const m of t.matchAll(SENATELESS_RE)) {
    const key = `sz:${foldWord(m[1])}${Number(m[2])}-${fullYear(m[3])}`;
    found.push({ type: "ref", start: m.index, end: m.index + m[0].length, key, reference: written(m[0]) });
  }
  for (const m of t.matchAll(JOINED_FILES_RE)) {
    const key = `sz:${Number(m[1])}${foldWord(m[2])}${Number(m[3])}-${fullYear(m[4])}`;
    found.push({ type: "ref", start: m.index, end: m.index + m[0].length, key, reference: written(m[0]) });
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  // Never two over one span: the earlier and longer one stays.
  const kept: Token[] = [];
  for (const token of found) if (!kept.length || token.start >= kept[kept.length - 1].end) kept.push(token);
  return kept;
}

/** What may stand between "proti" and the kind of decision: which part of it, and what sort. */
const QUALIFIER =
  "(?:(?:pravomocn|nepravomocn|odsuzující|zprošťující|mezitímní|částečn|doplňující|opravn|výše\\s+uveden|shora\\s+uveden|shora\\s+označen|v\\s+záhlaví\\s+uveden)\\p{L}*" +
  "|(?:část\\p{L}*\\s+)?(?:\\p{L}+(?:ému|ímu|ým|ím)\\s+){0,2}(?:výrok\\p{L}*|bod\\p{L}*)(?:\\s+(?:pod\\s+bod\\p{L}+\\s+)?(?:[IVX]+|\\d+)\\.?(?:\\s*\\))?(?:\\s*(?:,|a|až)\\s*(?:[IVX]+|\\d+)\\.?(?:\\s*\\))?)*)?" +
  "(?:\\s+o\\s+(?:náhradě\\s+)?(?:náklad\\p{L}+(?:\\s+(?:odvolacího\\s+|dovolacího\\s+)?řízení)?|vině|trestu|náhradě\\s+škody|ochranném\\s+opatření|výživném))?" +
  "|(?:té\\s+)?části|\\(celkem\\s+\\d+\\)|\\d{1,2}\\)|[a-z]\\)|ze?|a|i|,)";
const OPENS = new RegExp(`(?<![\\p{L}])proti\\s+(?:${QUALIFIER}\\s*)*$`, "iu");
const CONNECTS = new RegExp(`^\\s*\\)?\\s*(?:,\\s*)?(?:(?:a|i|jakož\\s+i|a\\s+dále|dále|a\\s+také|a\\s+proti|proti|jakož\\s+i\\s+proti)\\s+)?(?:${QUALIFIER}\\s*)*$`, "iu");
const UNREAD_DATE = "(?:(?:ze\\s+dne|ze|z)\\s+[\\p{L}\\d.\\s]{1,24}?)";
const BEFORE_COURT = /^\s*(?:pro\s+(?:uznání|zmeškání)\s+)?$/u;
const BEFORE_DATE = /^\s*[,‐‑‒–—−-]?\s*(?:\([^)]{0,80}\)\s*,?\s*)?$/u;
/** The insolvency courts put the court's code before the file number ("KSPA 59 INS 32643/2014"). */
const COURT_CODE = "(?:[A-Z]{3,6}\\s+)?";
const BEFORE_REF = new RegExp(`^\\s*[,.]?\\s*${UNREAD_DATE}?\\s*[,.]?\\s*${REF_LABEL}?\\s*:?\\s*(${COURT_CODE})$`, "u");
/** "č. j. KSPA 59 INS 32643/2014, 3 VSPH 480/2017-A-85": one decision under the number of every court it went through. */
const NEXT_NUMBER = new RegExp(`^\\s*,\\s*(${COURT_CODE})$`, "u");
const NUMBER_ASIDE = new RegExp(`^\\s*\\(\\s*${COURT_CODE}$`, "u");
const JOINED = /^\s*,?\s*(?:a\s+)?ve\s+spojení\s+se?\s+(rozsudkem|usnesením|nálezem)\s+$/iu;

/** Called with what stopped a list, for measuring the reader on real záhlaví. */
export type ContestedTrace = (why: string, gap: string) => void;

/** The court decisions the záhlaví says the remedy was filed against, in order. */
export function contestedInHeading(heading: string, trace?: ContestedTrace): Contested[] {
  const t = heading.replace(ODD_SPACES, " ");
  const out: Contested[] = [];
  let open = false;
  let item: { kind: ContestedKind | null; court: string | null; date: string | null } | null = null;
  let last: Contested | null = null;
  /** No token since the last reference was taken (a date right after it is its date). */
  let fresh = false;
  let prevEnd = 0;
  /** Where the reference being read starts (its court code included). */
  let refFrom = 0;
  const stop = (why: string, gap: string) => {
    if (open || item) trace?.(why, gap);
    open = false;
    item = null;
  };
  for (const token of tokens(t)) {
    const gap = t.slice(prevEnd, token.start);
    prevEnd = token.end;
    const wasFresh = fresh;
    fresh = false;
    if (token.type === "kind") {
      if (OPENS.test(gap)) {
        open = true;
        item = { kind: token.kind, court: null, date: null };
      } else if (open && !item && CONNECTS.test(gap)) item = { kind: token.kind, court: null, date: null };
      else if (item && !item.court && /^[\s–—-]*$/u.test(gap)) item.kind = token.kind; // "proti rozhodnutí – usnesení Krajského soudu"
      else stop("kind", gap);
    } else if (token.type === "court") {
      const court = token.court ?? last?.court ?? null;
      const joined: RegExpMatchArray | null = open && !item && last && token.court ? gap.match(JOINED) : null;
      if (item && !item.court && !item.date && court && BEFORE_COURT.test(gap)) item.court = court;
      else if (open && !item && last && token.court && CONNECTS.test(gap)) item = { kind: last.kind, court: token.court, date: null };
      else if (joined) item = { kind: kindOf(joined[1]), court: token.court, date: null }; // "ve spojení s rozsudkem Krajského soudu"
      else stop("court", gap);
    } else if (token.type === "date") {
      if (item?.court && !item.date && BEFORE_DATE.test(gap)) item.date = token.date;
      else if (open && !item && last && wasFresh && !last.decidedOn && BEFORE_DATE.test(gap)) {
        last.decidedOn = token.date;
        fresh = true;
      } else if (open && !item && last && CONNECTS.test(gap)) item = { kind: last.kind, court: last.court, date: token.date };
      else stop("date", gap);
    } else {
      const first = item?.court ? gap.match(BEFORE_REF) : null;
      const next = open && !item && last && wasFresh ? gap.match(NEXT_NUMBER) : null;
      if (item?.court && first) {
        refFrom = token.start - first[1].length;
        last = { keys: [token.key], reference: written(t.slice(refFrom, token.end)), court: item.court, decidedOn: item.date, kind: item.kind, relation: "prezkum", via: "zahlavi" };
        out.push(last);
        item = null;
        fresh = true;
      } else if (last && next) {
        last.keys.push(token.key);
        last.reference = written(t.slice(refFrom, token.end));
        fresh = true;
      } else if (open && !item && last && wasFresh && NUMBER_ASIDE.test(gap)) {
        last.keys.push(token.key); // "(KSOS 22 INS 23022/2012)" after the number: the same decision once more
      } else stop("ref", gap);
    }
  }
  return dedupe(out);
}

/** One row per decision: the same file number and date twice is one decision. */
function dedupe(list: Contested[]): Contested[] {
  const seen = new Set<string>();
  return list.filter((c) => {
    c.keys = [...new Set(c.keys)];
    const id = `${c.keys.join(" ")}|${c.decidedOn ?? ""}|${c.court}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

const HEADING_CAP = 8000;

/** The záhlaví of a decision: its section where the structure has one, else the text up to "takto:". */
export function headingOf(text: string, sections: Array<{ kind: string; start: number; end: number }> | null | undefined): string | null {
  const section = sections?.find((s) => s.kind === "zahlavi");
  if (section) return text.slice(section.start, Math.min(section.end, section.start + HEADING_CAP));
  const head = text.slice(0, HEADING_CAP);
  const end = head.search(/(?<![\p{L}])t\s?a\s?k\s?t\s?o\s*:/iu);
  return end > 0 ? head.slice(0, end) : null;
}

// ---------------------------------------------------------------------------
// The first instance: "ve věci vedené u Městského soudu v Praze pod sp. zn. 15 Cm 10/2014" in the záhlaví
// names the court and the file; the account of the proceedings ("Městský soud v Praze rozsudkem ze dne
// 20. 7. 2018, č. j. 15 Cm 10/2014-1274, …") the decisions of that file. Only a decision named with that
// very file number counts, with its kind and date in the same clause; without one, the file alone.

const FILED_AT = /(?<![\p{L}])veden\p{L}*\s+(?:původně\s+)?u\s*$/iu;
const FILE_LABEL = new RegExp(`^\\s*${REF_LABEL}\\s*:?\\s*(${COURT_CODE})$`, "u");
/** How far into the reasoning its account of the proceedings is looked for. */
const ACCOUNT_CHARS = 10_000;
/** Between the kind of a decision and its file number: one clause, no other decision. */
const CLAUSE_CHARS = 160;
/** The kind of a decision in any case ("rozsudkem", "usnesením", "platebním rozkazem"). */
const ANY_KIND = /(?<![\p{L}])(rozsud\p{L}*|usnesení\p{L}*|nález\p{L}*|(?:trestní\p{L}*\s+)?příkaz\p{L}*|(?:platební\p{L}*\s+)?rozkaz\p{L}*|rozhodnutí\p{L}*)(?![\p{L}])/giu;
/** Abbreviations whose stop ends no sentence. */
const ABBREVIATIONS = /(?<![\p{L}])(?:č|j|sp|zn|odst|písm|tzv|resp|např|srov|tj|čl|sb|zák|obč|tr|ř|s|o|z)\./giu;

/** The court and file the záhlaví says the case is filed under; null when it does not say. */
export function filedAt(heading: string): { court: string; key: string; reference: string } | null {
  const t = heading.replace(ODD_SPACES, " ");
  const list = tokens(t);
  for (let i = 0; i + 1 < list.length; i++) {
    const court = list[i];
    const ref = list[i + 1];
    if (court.type !== "court" || !court.court || ref.type !== "ref") continue;
    if (!FILED_AT.test(t.slice(Math.max(0, court.start - 40), court.start))) continue;
    const label = t.slice(court.end, ref.start).match(FILE_LABEL);
    if (!label) continue;
    return { court: court.court, key: ref.key, reference: ref.reference.replace(/-\d{1,4}$/u, "") };
  }
  return null;
}

/** The decisions of the first instance the reasoning names, oldest first; the file alone when it names none. */
export function firstInstance(text: string, heading: string, headingEnd: number): Contested[] {
  const filed = filedAt(heading);
  if (!filed) return [];
  const body = text.slice(headingEnd, headingEnd + ACCOUNT_CHARS).replace(ODD_SPACES, " ");
  const list = tokens(body);
  const out: Contested[] = [];
  list.forEach((token, i) => {
    if (token.type !== "ref" || token.key !== filed.key) return;
    // The clause before the number: from the end of the last sentence or of the last other decision named.
    let from = Math.max(0, token.start - CLAUSE_CHARS);
    const prevRef = list.slice(0, i).reverse().find((x) => x.type === "ref");
    if (prevRef && prevRef.end > from) from = prevRef.end;
    const clause = body.slice(from, token.start);
    const stops = [...clause.replace(ABBREVIATIONS, (m) => " ".repeat(m.length)).matchAll(/[.;!?]\s+(?=\p{Lu})/gu)];
    if (stops.length) from += stops[stops.length - 1].index! + 1;
    const kinds = [...body.slice(from, token.start).matchAll(ANY_KIND)];
    if (!kinds.length) return;
    const kind = kindOf(kinds[kinds.length - 1][1]);
    const before = list.slice(0, i).reverse().find((x): x is Extract<Token, { type: "date" }> => x.type === "date" && x.start >= from);
    let date = before?.date ?? null;
    // "rozsudkem č. j. … ze dne …": the date after the number.
    const next = list[i + 1];
    if (!date && next?.type === "date" && /^\s*,?\s*$/u.test(body.slice(token.end, next.start))) date = next.date;
    if (!date) return;
    out.push({ keys: [filed.key], reference: token.reference, court: filed.court, decidedOn: date, kind, relation: "predchozi", via: "oduvodneni" });
  });
  const found = dedupe(out).sort((a, b) => (a.decidedOn ?? "").localeCompare(b.decidedOn ?? ""));
  return found.length ? found : [{ keys: [filed.key], reference: filed.reference, court: filed.court, decidedOn: null, kind: null, relation: "predchozi", via: "zahlavi" }];
}

// ---------------------------------------------------------------------------
// justice.cz: the record kept with the decision.

const AFFECTED: Record<string, ContestedRelation> = { CONFIRM: "prezkum", CHANGE: "prezkum", CANCEL: "prezkum", CORRECT: "oprava", COMPLETE: "doplneni" };

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : null;
}

/**
 * affectedDocs of a justice.cz decision (meta = courtRecord): the decisions it confirms, changes, sets aside, corrects or completes.
 *
 * justice.cz keeps the link on both ends: the record of the first-instance judgment names the appellate
 * one that changed it, with the same "CHANGE". A decision reviews only what was decided before it, so a
 * document dated after this decision is its reviewer, not what it reviews — OS Teplice 12 C 362/2025
 * (31. 3. 2026) read "Napadené rozhodnutí: Krajský soud v Ústí nad Labem, 26. 10. 2026, 8 Co 239/2026-81"
 * (12/2026; 2 619 such links in the mirror). The reviewer's own record carries the link the right way.
 */
export function contestedFromMeta(source: MirrorSource, meta: Record<string, unknown> | null): Contested[] {
  if (source !== "justice") return [];
  const document = meta?.document as { affectedDocs?: unknown; decisionAt?: unknown } | undefined;
  const docs = document?.affectedDocs;
  if (!Array.isArray(docs)) return [];
  const ownDate = text(document?.decisionAt)?.slice(0, 10) ?? null;
  const out: Contested[] = [];
  for (const doc of docs as Array<Record<string, unknown>>) {
    const cn = doc?.caseNumber as Record<string, unknown> | undefined;
    const [senate, registry, index, year, page] = [text(cn?.senate), text(cn?.registry), text(cn?.index), text(cn?.year), text(cn?.pageNumber)];
    const court = courtOfJusticeCode(text(doc?.courtCode));
    const types = Array.isArray(doc?.affectedTypes) ? (doc.affectedTypes as unknown[]).map((v) => AFFECTED[String(v)]).filter(Boolean) : [];
    if (!senate || !registry || !index || !year || !court || !types.length) continue;
    const reference = `${senate} ${registry} ${index}/${year}`;
    const key = findIdentSpans(reference)[0]?.keys.find((k) => k.startsWith("sz:"));
    if (!key) continue;
    const date = text(doc.affectedDate);
    if (ownDate && date && /^\d{4}-\d{2}-\d{2}/.test(date) && /^\d{4}-\d{2}-\d{2}$/.test(ownDate) && date.slice(0, 10) > ownDate) continue;
    out.push({
      keys: [key],
      reference: page ? `${reference}-${page}` : reference,
      court,
      decidedOn: date && /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : null,
      kind: null,
      // A review outranks a correction where the record gives both.
      relation: types.includes("prezkum") ? "prezkum" : types[0],
      via: "metadata",
    });
  }
  return dedupe(out);
}

/** Everything a decision reviews: the court's record first, the záhlaví adding what the record does not have. */
export function contestedOf(input: {
  source: MirrorSource;
  text: string | null;
  sections?: Array<{ kind: string; start: number; end: number }> | null;
  meta: Record<string, unknown> | null;
}): Contested[] {
  const fromMeta = contestedFromMeta(input.source, input.meta);
  const heading = input.text ? headingOf(input.text, input.sections) : null;
  const fromHeading = heading ? contestedInHeading(heading) : [];
  // The record has no kind of decision; the záhlaví names it.
  const same = (m: Contested, h: Contested) => h.keys.some((k) => m.keys.includes(k)) && (!h.decidedOn || !m.decidedOn || h.decidedOn === m.decidedOn);
  for (const m of fromMeta) m.kind = fromHeading.find((h) => same(m, h))?.kind ?? null;
  // An opravné usnesení of an appellate court still opens with "k odvolání proti rozsudku …": by the record it
  // corrects the court's own decision and reviews nothing, so the záhlaví adds nothing to it.
  if (fromMeta.length && !fromMeta.some((m) => m.relation === "prezkum")) return fromMeta;
  const reviewed = [...fromMeta, ...fromHeading.filter((h) => !fromMeta.some((m) => same(m, h)))];
  // The first instance, where what is reviewed is a later decision (an odvolací one) of the same case.
  if (!input.text || !heading || !reviewed.some((c) => c.relation === "prezkum")) return reviewed;
  const section = input.sections?.find((x) => x.kind === "zahlavi");
  // Decided before what is reviewed: a decision of the first instance after it (costs, a new round) is no step before it.
  const reviewedOn = reviewed.filter((c) => c.relation === "prezkum" && c.decidedOn).map((c) => c.decidedOn!).sort()[0];
  const earlier = firstInstance(input.text, heading, section ? section.end : heading.length).filter(
    (f) =>
      (!f.decidedOn || !reviewedOn || f.decidedOn <= reviewedOn) &&
      !reviewed.some((c) => c.keys.includes(f.keys[0]) && (!f.decidedOn || !c.decidedOn || c.decidedOn === f.decidedOn)),
  );
  return [...reviewed, ...earlier];
}
