/**
 * How a decision came out, in one vocabulary across the courts.
 *
 *   vyrok     the výrok read point by point: "Dovolání se odmítá",
 *             "Rozsudek … se zrušuje a věc se vrací", "Žalovaný je povinen
 *             zaplatit …";
 *   metadata  the court's own word — justice.cz's caseResultType
 *             (["VYHOVENI", "ZAMITNUTI"]), the NSS "Výrok rozhodnutí NSS"
 *             ("zrušeno a vráceno") — where there is no výrok or it holds a
 *             point the rules do not read. Its label is kept either way.
 *
 * A decision has as many outcomes as its výroky say ("I. řízení se zastavuje,
 * II. dovolání se odmítá" → odmitnuto, zastaveno; always in the order of
 * OUTCOME_CODES). The points on costs, fees
 * and side requests (odklad vykonatelnosti, ustanovení zástupce) are not its
 * outcome; a decision made of nothing else is "jine". A výrok in which no
 * outcome is recognised, with no word of the court either, is "jine" too —
 * never a guess.
 *
 * Only what the výrok itself decides counts. What it quotes („…“), what a
 * relative clause says of the contested decision or of a statute ("…, kterým
 * se mění zákon …", "v části, v níž bylo rozhodnuto, že se žaloba zamítá"),
 * a participle ("v potvrzujícím výroku"), a verb denied ("se neodmítá") and
 * the reasoning a stored výrok runs on into are left out.
 *
 * Pure — unit-tested (tests/mirror-outcome.test.ts).
 */

import type { MirrorSource } from "./types";

/** Raised when the rules change: `mirror outcomes` then reads every decision again. */
export const OUTCOME_VERSION = 2;

export const OUTCOME_CODES = ["vyhoveno", "zamitnuto", "odmitnuto", "zastaveno", "potvrzeno", "zmeneno", "zruseno", "vina", "zprosteni", "jine"] as const;
/**
 * vyhoveno   the claim or petition succeeded (a first-instance judgment for the plaintiff, an ÚS nález finding a violation)
 * zamitnuto  dismissed on the merits            odmitnuto  rejected without the merits
 * zastaveno  proceedings discontinued           potvrzeno  the contested decision upheld
 * zmeneno    the contested decision changed     zruseno    the contested decision set aside (and usually sent back)
 * vina       guilt found (dohoda o vině a trestu included)    zprosteni  acquittal
 * jine       procedural or anything else
 */
export type OutcomeCode = (typeof OUTCOME_CODES)[number];

export interface Outcome {
  codes: OutcomeCode[];
  /** The court's own label, where it gives one: "zrušeno a vráceno", "VYHOVENI, ZAMITNUTI". */
  label: string | null;
  via: "metadata" | "vyrok";
}

// ---------------------------------------------------------------------------
// The court's own word.

const JUSTICE_CODES: Record<string, OutcomeCode> = {
  VYHOVENI: "vyhoveno",
  ZAMITNUTI: "zamitnuto",
  ODMITNUTI: "odmitnuto",
  ZASTAVENI: "zastaveno",
  POTVRZENI: "potvrzeno",
  ZMENA: "zmeneno",
  VRACENI: "zruseno",
  ZRUSENI: "zruseno",
  UZNANI_VINY: "vina",
  SCHVALENI_DOHODY_O_VT: "vina",
  ZPROSTENI: "zprosteni",
};

/** One part of an NSS label ("zrušeno + odmítnuto" has two). Procedural labels ("odkladný účinek: přiznání") fall to jine. */
function nssPart(part: string): OutcomeCode {
  const p = part.trim().toLowerCase();
  if (/^zamítnut[oí]( obnovy řízení| odvolání)?$/.test(p)) return "zamitnuto";
  if (/^odmítnuto( pro nepřijatelnost)?$/.test(p)) return "odmitnuto";
  if (/^(zrušeno( a vráceno| opatř\. obec\. povahy)?|zrušení( rozhodnutí spr\. orgánu)?|nicotné|rozšířený senát: vrácení)$/.test(p)) return p.startsWith("rozšířený") ? "jine" : "zruseno";
  if (/^(zastaveno|zastavení řízení|řízení: zastavení|částečně zastaveno)$/.test(p)) return "zastaveno";
  if (/^uznání viny/.test(p)) return "vina";
  if (p === "zproštění") return "zprosteni";
  if (p === "oprávněný návrh") return "vyhoveno";
  return "jine";
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

/** Each code once, in the order of OUTCOME_CODES — the same outcomes always read the same. */
function inOrder(codes: OutcomeCode[]): OutcomeCode[] {
  return OUTCOME_CODES.filter((code) => codes.includes(code));
}

/** What the court's record says; null when it says nothing. Pure. */
export function outcomeFromMeta(source: MirrorSource, meta: Record<string, unknown> | null | undefined): { codes: OutcomeCode[]; label: string } | null {
  if (!meta) return null;
  if (source === "justice") {
    const given = (meta.document as { caseResultType?: unknown } | undefined)?.caseResultType;
    const list = (Array.isArray(given) ? given : []).filter((v): v is string => typeof v === "string" && v.length > 0);
    if (!list.length) return null;
    return { codes: inOrder(list.map((v) => JUSTICE_CODES[v] ?? "jine")), label: list.join(", ") };
  }
  if (source === "nss") {
    const label = typeof meta["Výrok rozhodnutí NSS"] === "string" ? meta["Výrok rozhodnutí NSS"].trim() : "";
    if (!label) return null;
    return { codes: inOrder(label.split(/\s*[+;]\s*/).map(nssPart)), label };
  }
  return null;
}

// ---------------------------------------------------------------------------
// The výrok.

/** "s e  z a m í t á" → "sezamítá": letter-spaced words joined (their own spaces are lost, so verbs are matched without spaces). */
function foldSpacing(text: string): string {
  return text.replace(/\s+/g, " ").replace(/(?<![\p{L}])\p{L}(?: \p{L}(?![\p{L}])){2,}/gu, (run) => run.replace(/ /g, ""));
}

/** A heading under which the reasoning starts, where the stored výrok runs on into it ("Odůvodnění", "I. Vymezení věci"). */
const REASONING =
  /^(?:[IVX]{1,5}\.|\d{1,2}\.|[A-Z]\))?\s*(?:o\s*d\s*ů\s*v\s*o\s*d\s*n\s*ě\s*n\s*í|poučení|vymezení (?:věci|sporu)|podání účastníků|shrnutí|rekapitulace|předmět (?:řízení|sporu|věci)|obsah žaloby|skutkov[ýáé])[^.]{0,80}$/iu;
/**
 * A title numbered "I.": the reasoning's first heading ("I. Dosavadní průběh
 * řízení"), whatever it is called. A point of a výrok is a sentence — it has
 * its "se", "je", "nemá" and a full stop, or goes on in the next line.
 */
const TITLE = /^I\.\s+\p{Lu}\p{Ll}[^.;:!?\d]{1,90}$/u;
const SENTENCE_WORD = /(?<![\p{L}])(?:se|je|jsou|není|nejsou|má|nemá|mají|nemají|soud)(?![\p{L}])/iu;
const NEXT_STARTS = /^(?:\p{Lu}|\d{1,3}\.\s|\[\d)/u;

/** Is `line` (trimmed) such a title, `next` being the line with text after it? Also where the výrok's own end is looked for (structure.ts). */
export function isReasonsTitle(line: string, next: string | undefined): boolean {
  return TITLE.test(line) && !/[,\-–]$/.test(line) && !SENTENCE_WORD.test(line) && next !== undefined && NEXT_STARTS.test(next);
}

/**
 * justice.cz gives the výrok as a part of its own, so nothing runs on into
 * it — a title there is an article of a contract the výrok words ("I.
 * Předmět smlouvy"), and the výrok goes on after it.
 */
function withoutReasoning(verdict: string, source?: MirrorSource): string {
  const lines = verdict.split(/\r?\n/).map((line) => line.trim());
  const filled = lines.map((line, i) => ({ line, i })).filter((l) => l.line);
  const at = filled.find((l, n) => n > 0 && (REASONING.test(l.line) || (source !== "justice" && isReasonsTitle(l.line, filled[n + 1]?.line))));
  return at ? lines.slice(0, at.i).join("\n") : verdict;
}

/** The clerk's certificate a page of the copy ends with: its "potvrzuje" is no outcome. */
const CERTIFICATE = /shodu\s+s\s+prvopisem\s+potvrzuj[eí]/giu;

/**
 * What a výrok quotes — the words of a statute it sets aside, the wording of
 * the decision before it, the new wording it gives — is not what it decides:
 * „…“ is left out (from the innermost), and "…" where the marks pair up. A
 * comma the quotation ends with stays, it closes the clause around it
 * ("…, jíž se domáhala „…,“ se mění tak, že …").
 */
function withoutQuotations(verdict: string): string {
  const left = (quoted: string) => (/[,;]\s*.$/su.test(quoted) ? " …," : " … ");
  let text = verdict;
  for (let pass = 0; pass < 4; pass++) {
    const next = text.replace(/„[^„“”"]*[“”"]/gu, left);
    if (next === text) break;
    text = next;
  }
  return (text.match(/"/g)?.length ?? 0) % 2 === 0 ? text.replace(/"[^"]*"/g, left) : text;
}

const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII", "XIII", "XIV", "XV", "XVI", "XVII", "XVIII", "XIX", "XX"];

/**
 * The points of a výrok: "I. … II. … III. …" taken only in their order, so
 * the "V." of an anonymized "V. H." is no point. A výrok without such points
 * is read by its paragraphs ("Žalovaný je povinen zaplatit …" / "Žaloba se
 * co do částky … zamítá." / the costs), a line that starts in lower case
 * belonging to the one before. Pure.
 */
export function verdictPoints(stored: string, source?: MirrorSource): string[] {
  const verdict = withoutQuotations(withoutReasoning(stored, source).replace(CERTIFICATE, " "));
  const text = foldSpacing(verdict).trim();
  if (!text) return [];
  const starts: number[] = [];
  let from = 0;
  for (const numeral of ROMAN) {
    const mark = new RegExp(`(?:^|[\\s.;,:])${numeral}\\.\\)?\\s`, "u");
    const m = mark.exec(text.slice(from));
    if (!m) break;
    starts.push(from + m.index + (m[0].startsWith(numeral) ? 0 : 1));
    from = from + m.index + m[0].length;
  }
  if (starts.length >= 2) {
    const points = starts.map((start, i) => text.slice(start, starts[i + 1] ?? text.length).trim());
    const lead = text.slice(0, starts[0]).trim();
    return lead.length > 20 ? [lead, ...points] : points;
  }
  const paragraphs: string[] = [];
  for (const line of verdict.split(/\s*\n\s*/)) {
    const folded = foldSpacing(line).trim();
    if (!folded) continue;
    if (paragraphs.length && /^[\p{Ll}\-–•(]/u.test(folded)) paragraphs[paragraphs.length - 1] += ` ${folded}`;
    else paragraphs.push(folded);
  }
  return paragraphs;
}

/** A point on costs, fees or remuneration: no outcome of the case. */
const COSTS =
  /náhrad\p{L}*\s+(?:\p{L}+\s+){0,3}náklad|náklad\p{L}*\s+(?:\p{L}+\s+){0,2}(?:řízení|zastoupení)|soudní\p{L}*\s+poplat|odměn|záloh[ayu]|znalečné|tlumočné|svědečné|(?:zaplatit|uhradit)\s+(?:\p{L}+\s+){0,6}státu/iu;
/**
 * A point on a side request: procedural, not the outcome of the case — unless
 * the point reviews a decision on one ("Usnesení o předběžném opatření se
 * potvrzuje").
 */
const SIDE =
  /odklad\p{L}*\s+(?:vykonatelnosti|právní\s+moci)|odkladn\p{L}+\s+účin|ustanov\p{L}*\s+(?:\p{L}+\s+){0,3}(?:zástupce|zástupkyně|opatrovník|advokát)|osvobození\s+od\s+soudní|předběžn\p{L}+\s+opatření|podjat|vylouč|přeruš|spojuj|naléhavost|přednostní\p{L}*\s+projednání|pořádkov\p{L}+\s+pokut/iu;
/** A correcting or supplementing ruling quotes the výrok it corrects: nothing of it is an outcome. */
const CORRECTION = /opravuj|doplňuj/iu;
/** A side request is named at the start of its point; further on the same words describe the case. */
const SIDE_REACH = 160;

/**
 * Verbs of a výrok, matched in the point with every space removed: letter
 * spacing glues "se zamítá" (and the words around it) into one word, so
 * there are no word boundaries to lean on.
 */
const VERBS: Array<[RegExp, OutcomeCode]> = [
  [/(?<!ne)odmít(?:á|ají(?!cí))/u, "odmitnuto"],
  [/(?<!ne)zamít(?:á|ají(?!cí))/u, "zamitnuto"],
  [/(?<!ne)zrušuj(?:e|í(?!cí))|seruší|(?<!po|pře|z|na|vy|od|ne)ruší(?:se|avěc|vč|vrozsahu|vevýro|[.,;:]|$)|jenicotn|jsounicotn|vyslovujenicotnost/u, "zruseno"],
  [/(?<!po|ne)zastavuj(?:e|í(?!cí))/u, "zastaveno"],
  [/(?<!ne)potvrzuj(?:e|í(?!cí))/u, "potvrzeno"],
  // "jmění tak", "se nemění", "tím se mění" are no change of a decision.
  [/(?<!tím)semění|(?<!ne|j|z|rozu)mění(?:jen)?(?:tak|vtom|následovně|potud)/u, "zmeneno"],
  [/(?<!ne)vyhovuje|(?<!ne)byl[ao]?porušen|(?<!ne)bylyporušen|(?<!ne)porušil[aoy]?(?:ústav|základ|právo|čl)/u, "vyhoveno"],
  [/jevin(?:en|na)|jsouvinn?i|uznávávinn|uznávajívinn|schvalujedohod\p{L}*ovině/u, "vina"],
  [/zprošťuj(?:e|í(?!cí))/u, "zprosteni"],
];
/** An acquittal names what it acquits of; a guardian or an advocate "se zprošťuje" of an office. */
const ACQUITTAL = /obžalob|napotrestání|kárn|obvinění|trestníhooznámení|§226|§19odst\.2|zavinu|zprošťuj[eí](?:se)?(?:včásti)?návrhu/u;
/**
 * The ÚS grants, dismisses, rejects, discontinues and sets aside. It upholds
 * and changes nothing and tries nobody: such words in its výrok describe the
 * decisions and statutes brought before it ("zákon, kterým se mění …").
 */
const NOT_OF_US: ReadonlySet<OutcomeCode> = new Set(["potvrzeno", "zmeneno", "vina", "zprosteni"]);
/** What a court does with a decision brought before it. */
const REVIEW: ReadonlySet<OutcomeCode> = new Set(["potvrzeno", "zmeneno", "zruseno"]);
/** After "se mění tak, že" comes the new wording of the changed výrok; of the verbs there only these still speak of the contested decision ("jinak se potvrzuje"). */
const AFTER_CHANGE: ReadonlySet<OutcomeCode> = new Set(["potvrzeno", "zruseno"]);
/**
 * A court of first instance grants the claim: the defendant is ordered to
 * perform, a right is declared, a marriage dissolved, maintenance raised.
 * The NS and the ÚS decide no claims this way ("Určuje se, že věc projedná
 * …" is theirs), so it is read only for the general courts and, below, for
 * the administrative ones.
 */
const GRANTED =
  /(?<!není|nejsou|nebyl|nebyla|nebyli)povin(?:en|na|ni|ny|no)(?!ost)|seukládá|ukládásepovinnost|určujese,?že(?!věc)|seurčuje,?že(?!věc)|serozvádí|rozvádíse|senařizuje|nařizujese|soudnařizuje|právněneúčinn|se(?:zvyšuje|snižuje)|(?:zvyšuje|snižuje)se|senahrazuje|nahrazujese|soudnahrazuje|nahrazuje(?:projev|souhlas)|uzavírá(?:se)?(?:následující|tato|kupní|darovací|smlouva)|sezřizuje|zřizujese|sevypořádává|vypořádáváse|sezakazuje|zakazujese|přikazuj[eí]\p{L}{0,400}do(?:výlučného|podílového)?(?:spolu)?vlastnictví|do(?:výlučného|podílového)?(?:spolu)?vlastnictví\p{L}{0,400}přikazuj[eí]/u;
/**
 * An administrative court grants the action: the authority is ordered to
 * decide or to stop, its interference is declared unlawful. Money it orders
 * to be paid is costs, however they are named.
 */
const GRANTED_ADMIN =
  /seukládá|ukládásepovinnost|ukládážalované(?:mu)?,?aby|určujese,?že(?!věc)|seurčuje,?že(?!věc)|(?<!ne)(?:byl[ao]?|je)nezákonn|sezakazuje|zakazujese|(?<!není|nejsou)povin(?:en|na|ni|ny|no)[\p{L}\d,.]{0,80}?(?:vydat|rozhodnout|obnovit|zdržet|upustit|ukončit|poskytnout|umožnit)/u;
/** A point about costs names them at its start; further on they follow what the point decides. */
const COSTS_REACH = 200;
/** The petition quoted before it is dismissed: "Žaloba, aby žalovaný byl povinen zaplatit …, se zamítá". */
const PETITION = /žalob[auyěo](?![ck])|návrh|domáh|aby|,že|uložení/u;
/** Where a sentence ordering a performance ends ("… do tří dnů od právní moci rozsudku. Žalovaný …"). */
const PERFORMANCE_END = /(?:rozsudku|usnesení|rozhodnutí|zaplacení|dnů|měsíce|splátek)\.\s+(?=\p{Lu})/gu;
/** What a point orders before it turns to the costs ("… částku 1 164 Kč a na náhradu nákladů řízení částku 1 489 Kč"). */
const SUM = /částk|Kč|EUR|€|úrok/u;
const AND_THE_COSTS = /(?:(?<![\p{L}])a|,)\s+(?:\p{L}+\)?\s+){0,7}$/u;
/** The stored "výrok" is the whole decision (its parts were not told apart): nothing is read from it. */
const NOT_A_VERDICT = /jménemrepubliky|rozhodlvsenát|rozhodl[ao]?samosoud/u;

/**
 * In the general courts "se zrušuje" sets a decision aside only when a
 * decision is what it names; a first instance that "zrušuje" a společné
 * jmění, a spoluvlastnictví or a maintenance duty grants the claim.
 */
const DECISION_NAMED = /(?<![\p{L}])(?:rozsud(?:ek|ky)|usnesení|rozhodnutí|výro[kc]\p{L}*|rozkaz\p{L}*|příkaz\p{L}*|nález\p{L}*|trest\p{L}*)(?![\p{L}])/iu;
const DECISION_ASIDE = /(?:na\s+základě|podle|dle|právní\s+moci|vykonatelnosti|doručení|vydání|ve\s+znění)\s+(?:\p{L}+\s+){0,2}(?:usnesení|rozhodnutí)/giu;

function compact(text: string): string {
  return text.toLowerCase().replace(/\s+/g, "");
}

/** A relative clause describes the decision or the statute the point is about: "…, kterým se mění zákon …", "v části, v níž potvrzuje …". */
const RELATIVE = /(?<![\p{L}])(?:kter(?:ý|á|é|ého|ému|ém|ým|ou|ých|ými)|jenž|jež|jímž|jíž|jimiž|jemuž|jehož|jejíž|jejichž|němž|níž|nichž|nímž|nimiž|pokud\s+(?:jím|jí|jimi)|což)(?![\p{L}])/giu;
/** Before a full stop these do not end a sentence. */
const ABBREVIATION = /(?:(?:^|[^\p{L}])(?:\p{L}|č|čl|sp|zn|čj|ul|nám|tř|sv|pí|nar|ust|tzv|resp|např|popř|spol|odst|písm|bod|tr|obč|JUDr|Mgr|Ing|Bc|MUDr|PhDr|RNDr|PaedDr|Dr|Ph|prof|doc|kat|parc|poz|st|úz)|(?:^|[^\p{L}\d])\d{1,2})$/u;

/** Where the clause that opens at `from` ends: its comma, a colon, the bracket it stands in, or the full stop of its sentence. */
function clauseEnd(point: string, from: number): number {
  let depth = 0;
  for (let i = from; i < point.length; i++) {
    const ch = point[i];
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) return i;
    else if (ch === ";" || ch === ":") return i;
    // "7.500.000,- Kč" and "2 049,76 Kč" are sums.
    else if (ch === "," && !(/\d/.test(point[i - 1] ?? "") && /[\d\-–]/.test(point[i + 1] ?? ""))) return i;
    else if (ch === "." && /^(?:\s|$)/.test(point.slice(i + 1, i + 2)) && !ABBREVIATION.test(point.slice(Math.max(0, i - 8), i))) return i;
  }
  return point.length;
}

/** What the clause says was decided: "…, že se žaloba zamítá". */
const GOVERNED = /^,\s*(?:a\s+)?(?:že|aby)(?![\p{L}])/iu;
/**
 * A predicate of its own — a participle ("kterou se žalobce domáhal", "jímž
 * byla žaloba zamítnuta"), a verb of asking: what the clause says is said by
 * then, and a verb of the výrok that still follows without a comma is the
 * výrok's own ("Žaloba, kterou se žalobce domáhal zaplacení 500 Kč se zamítá.").
 */
const NO_PARTICIPLE = "čísl[oa]|sídl[oa]|díl[oa]?|podíly?|úkoly?|cíl|sál|úhel|kol[ao]|účel|titul|smysl|úmysl|průmysl|materiál|kapitál|originál|protokol|areál|manžel|kostel|hotel|\\p{Ll}+tel";
const PREDICATE = new RegExp(
  `(?<![\\p{L}])(?:byl[aoyi]?|(?!(?:${NO_PARTICIPLE})(?![\\p{L}]))\\p{Ll}{2,}l[aoiy]?|domáh\\p{Ll}+|požaduj\\p{Ll}+|žád(?:á|ají)|navrhuj\\p{Ll}+)(?![\\p{L}])`,
  "u",
);

/**
 * The point with the verbs of its relative clauses blanked, letter for
 * letter (the positions in the compacted text stay): a clause up to its
 * comma or to its own predicate, and likewise the "že …" it governs
 * ("výrok, kterým bylo rozhodnuto tak, že se žaloba zamítá, se zrušuje").
 */
function withoutClauses(point: string): string {
  const chars = [...point];
  if (chars.length !== point.length) return point;
  RELATIVE.lastIndex = 0;
  for (let m = RELATIVE.exec(point); m; m = RELATIVE.exec(point)) {
    let from = m.index;
    let opener = m[0].length;
    let end = clauseEnd(point, from);
    for (;;) {
      const own = PREDICATE.exec(point.slice(from + opener, end));
      const until = own ? from + opener + own.index : end;
      for (let i = from; i < until; i++) if (!/\s/.test(chars[i])) chars[i] = "·";
      const governed = GOVERNED.exec(point.slice(end, end + 12));
      if (!governed) break;
      from = end;
      opener = governed[0].length;
      end = clauseEnd(point, end + 1);
    }
    RELATIVE.lastIndex = Math.max(end, m.index + 1);
  }
  return chars.join("");
}

/** What one point of a výrok says: its outcomes, or that it is about costs, a side request, or nothing the rules read. */
function readPoint(point: string, source: MirrorSource): OutcomeCode[] | "costs" | "side" | "unread" {
  const opening = point.slice(0, SIDE_REACH);
  if (CORRECTION.test(opening)) return "side";
  const text = compact(point);
  const stated = compact(withoutClauses(point));
  const hits: Array<{ code: OutcomeCode; at: number }> = [];
  for (const [verb, code] of VERBS) {
    if (source === "us" && NOT_OF_US.has(code)) continue;
    if (code === "zprosteni" && !ACQUITTAL.test(text)) continue;
    const m = verb.exec(stated);
    if (m) hits.push({ code, at: m.index });
  }
  hits.sort((a, b) => a.at - b.at);
  const change = hits.find((h) => h.code === "zmeneno");
  let found = (change ? hits.filter((h) => h.at <= change.at || AFTER_CHANGE.has(h.code)) : hits).map((h) => h.code);
  if (SIDE.test(opening)) {
    found = found.filter((code) => REVIEW.has(code));
    if (!found.length) return "side";
  }
  if (source === "justice" && found.includes("zruseno") && !DECISION_NAMED.test(point.replace(DECISION_ASIDE, " "))) {
    found = found.map((code) => (code === "zruseno" ? "vyhoveno" : code));
  }
  const grants = source === "justice" ? GRANTED : source === "nss" ? GRANTED_ADMIN : null;
  const granted = grants?.exec(text) ?? null;
  if (found.length) {
    // "Žalovaný je povinen zaplatit …, ve zbytku se žaloba zamítá": granted, and dismissed for the rest.
    const partly = granted && granted.index < hits[0].at && found.every((code) => code === "zamitnuto" || code === "zastaveno") && !PETITION.test(text.slice(0, granted.index));
    return unique(partly ? ["vyhoveno", ...found] : found);
  }
  const costs = COSTS.exec(point);
  if (costs) {
    // A point that only awards costs is no outcome; one that orders the performance and then the costs is.
    const before = point.slice(0, costs.index);
    const sentences = before.split(PERFORMANCE_END);
    const last = sentences.pop() ?? "";
    if (grants && sentences.some((sentence) => grants.test(compact(sentence)))) return ["vyhoveno"];
    if (grants && grants.test(compact(last)) && SUM.test(last) && AND_THE_COSTS.test(last)) return ["vyhoveno"];
    if (costs.index < COSTS_REACH) return "costs";
  }
  return granted ? ["vyhoveno"] : "unread";
}

export interface VerdictReading {
  /** The outcomes the výrok states, in the order of OUTCOME_CODES. */
  codes: OutcomeCode[];
  /** Points that are neither an outcome, nor costs, nor a side request: something the rules do not read. */
  unread: number;
}

/** A výrok read point by point; null for an empty one or a whole decision stored as its výrok. Pure. */
export function readVerdict(verdict: string, source: MirrorSource): VerdictReading | null {
  const points = verdictPoints(verdict, source);
  if (!points.length || NOT_A_VERDICT.test(compact(points[0].slice(0, 900)))) return null;
  // An unnumbered correcting ruling goes on to quote what it corrects, paragraph after paragraph.
  if (CORRECTION.test(points[0].slice(0, SIDE_REACH)) && !points.some((point) => /^II\.\)?\s/u.test(point))) return { codes: [], unread: 0 };
  let codes: OutcomeCode[] = [];
  let unread = 0;
  for (const point of points) {
    const said = readPoint(point, source);
    if (said === "unread") unread++;
    else if (Array.isArray(said)) codes.push(...said);
  }
  // A criminal or disciplinary judgment: the damages and the sanction it orders are not a claim granted.
  // Nor is the new wording an appellate court gives the výrok it changes or upholds.
  const reviewed = source === "justice" && (codes.includes("zmeneno") || codes.includes("potvrzeno"));
  if (reviewed || codes.includes("vina") || codes.includes("zprosteni")) codes = codes.filter((code) => code !== "vyhoveno");
  return { codes: inOrder(codes), unread };
}

/**
 * The outcome of a decision; null when there is neither a výrok nor a word
 * of the court.
 *
 * The výrok decides. The courts' labels are kept, but justice.cz marks plain
 * dismissals "VYHOVENI, ZAMITNUTI" and partly granted claims "ZAMITNUTI", so
 * a label only speaks where the výrok is missing or holds a point the rules
 * do not read. A výrok that is all costs and side requests is "jine". Pure.
 */
export function outcomeOf(input: { source: MirrorSource; verdict: string | null; meta?: Record<string, unknown> | null }): Outcome | null {
  const given = outcomeFromMeta(input.source, input.meta);
  const read = input.verdict ? readVerdict(input.verdict, input.source) : null;
  if (read?.codes.length) return { codes: read.codes, label: given?.label ?? null, via: "vyrok" };
  if (given && (!read || read.unread > 0)) return { ...given, via: "metadata" };
  return read ? { codes: ["jine"], label: given?.label ?? null, via: "vyrok" } : null;
}
