import { justiceSectionTexts } from "@/src/sources/justice";
import { stripEdges } from "@/src/sources/shared/text";
import { findDissents } from "./index";

/**
 * The parts of a decision's text: záhlaví, výrok, odůvodnění, poučení,
 * odlišná stanoviska — and within the odůvodnění its numbered body
 * paragraphs ("12.", "[12]") and headings ("II. Posouzení věci"), each as
 * [start, end) offsets into the stored text. Lets search look in výroky
 * only, a citation point to "bod 23", and a reader jump by headings.
 *
 * justice gives its parts as JSON sections (justiceParts, exact); NS, NSS
 * and ÚS by the lines that open them, read with their letter spacing folded
 * ("O d ů v o d n ě n í", "t a k t o :"):
 *   výrok       after the opening sentence's "takto" (openingOf), or in a nález
 *               worded as in the Sbírka after its first paragraph (sbirkaVyrokAt)
 *   odůvodnění  from its heading, mistyped too (opensReasons); where a court
 *               writes none, from the reasons' first title, named heading or
 *               numbered paragraphs (reasonsAt)
 *   poučení     from "Poučení:" or the word alone on its line
 * A part that is not found is left out rather than guessed: the Sbírka
 * versions of NS ("Z odůvodnění:") have no výrok, nor has a text that left it
 * out ("takto:" and "Odůvodnění:" right under it); old NSS letters have no
 * structure at all. Pure — unit-tested.
 */

export type SectionKind = "zahlavi" | "vyrok" | "oduvodneni" | "pouceni" | "stanovisko";

export interface Span {
  start: number;
  end: number;
}
export interface Section extends Span {
  kind: SectionKind;
}
export interface Paragraph extends Span {
  /** "12" for "12." or "[12]". */
  num: string;
}
export interface Heading extends Span {
  text: string;
}
export interface Structure {
  sections: Section[];
  paragraphs: Paragraph[];
  headings: Heading[];
}

interface Line {
  start: number;
  end: number;
  text: string;
  /** Without whitespace, lower case: "O d ů v o d n ě n í :" → "odůvodnění:". */
  folded: string;
}

function lines(body: string): Line[] {
  const out: Line[] = [];
  let start = 0;
  for (const part of body.split("\n")) {
    out.push({ start, end: start + part.length, text: part, folded: part.replace(/\s+/g, "").toLowerCase() });
    start += part.length + 1;
  }
  return out;
}

/**
 * The výrok follows the opening sentence's "takto:". The colon is often left out or mistyped ("…, č. j.
 * 11 C 146/94-101,\n\nt a k t o", "takto.", "takto;"), and the výrok may go on in the same line ("takto:
 * I. Žaloba se zamítá."): without the colon at the line's end, what follows has to open a výrok. Which
 * "takto" is the opening sentence's, openingOf tells.
 */
const TAKTO = /takto[:.;,]?[¨´`]?$/;
const TAKTO_SAME_LINE = /(?:^|[\s,])t\s?a\s?k\s?t\s?o\s*:\s*(?=(?:[IVX]{1,5}\.\s*|\d{1,2}\.\s*)?\p{Lu})|^\s*t a k t o\s+(?=\p{Lu})/u;
/** A výrok's first words: a capital letter, after its point's number if it has one. */
const VYROK_OPENS = /^(?:[IVX]{1,5}\.|\d{1,2}\.|[a-z]\))?\s*\p{Lu}/u;
/** The court's verb in the opening sentence: "rozhodl", "rozhodlo" (plénum), "usnesl se". */
const DECIDED = /(?<![\p{L}])(?:rozhodl[aoiy]?|usnesl[aoiy]?)(?![\p{L}])/giu;
/** A full stop inside a line with a new sentence after it ("…bez jednání. Věc posoudil…"); "zast. JUDr." is none. */
const SENTENCE_INSIDE = /\p{Ll}{4,}[.!?]\s+\p{Lu}\p{Ll}/u;
/** So many whole sentences before a "takto" and it is none of the opening sentence: the text is in its výrok or reasons already. */
const SENTENCES_BEFORE = 3;
/** A line that closes a sentence: on a word and a full stop ("s. r. o.", "Praha 1." and "č. 65/2022 Sb." close a party's line). */
const closesSentence = (text: string) => text.length >= 40 && /\p{Ll}{3,}["“”)\]]*[.!?]["“”)\]]*$/u.test(text);
/** The opening sentence whole in its line: it is the opening wherever it stands (a text that starts with another document's end). */
const WHOLE_OPENING = /^(?:Nejvyšší(?:\s+správní)?|Ústavní|Vrchní|Krajský|Městský|Okresní|Obvodní)\s+soud\s[^.]{0,60}?(?:rozhodl|usnesl)[^\n]*takto\s*:$/u;
/** "Odůvodnění:", "O d ů v o d n ě n í (§ 243f odst. 3 o. s. ř.) :", "Stručné odůvodnění (§ 169 odst. 2 o. s. ř.):", "Z odůvodnění:". */
const ODUVODNENI = /^(?:stručné|zkrácené)?(?:z)?odůvodnění(?:\([^)]{0,60}\))?[:.]?$|^důvody:?$/;
/**
 * Is the line (folded) the heading over the reasons? Also as it gets mistyped, alone on its line:
 * "Odvůvodnění:", "Odůvodněni:", "Odůvodnění::", "I. Odůvodnění:" — the word within two letters of it.
 */
function opensReasons(folded: string): boolean {
  if (ODUVODNENI.test(folded)) return true;
  // In quotation marks it is the heading of a text the decision words ("…se opravuje tak, že zní: "Odůvodnění: …").
  if (/^["„“”‚‘']/.test(folded)) return false;
  const word = stripEdges(folded.replace(/^\[obrázek\]/, "").replace(/^(?:[ivx]{1,5}|\d{1,2})\./, ""), /\p{L}/u);
  // "Odškodnění" is a word of its own, two letters away.
  return word.length >= 8 && word.length <= 12 && /^l?od/.test(word) && word !== "odškodnění" && distance(word, "odůvodnění") <= 2;
}

/** How many letters to add, drop or change to make `a` into `b`. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
/** A výrok's own point: "I.", "II.", "1." at the start of its paragraph. */
const VYROK_POINT = /^\s*(?:[IVX]{1,5}\.|\d{1,2}\.|[a-z]\))\s/;
/** "Poučení: Proti tomuto rozsudku …", or the word as a heading alone on its line. */
const POUCENI = /^poučení:|^poučení$/;
/**
 * The Sbírka nálezů a usnesení words an Ústavní soud decision without "takto:": the title ("Nález",
 * "Usnesení") on a line of its own, the sentence naming the court, the date and the case ("Ústavního soudu
 * - I. senátu složeného z … ze dne … sp. zn. … ve věci …"), then the výrok, with or without the line
 * "Výrok" over it, up to "Odůvodnění". The title and the sentence also stand in one line ("Nález pléna
 * Ústavního soudu …").
 */
const SBIRKA_TITLE = /^(?:Nález|Usnesení)$/;
/** The court's sentence within so many paragraphs under the title. */
const SBIRKA_PARAGRAPHS = 3;
const SBIRKA_COURT = /^(?:(?:Nález|Usnesení)\s+)?(?:pléna\s+)?Ústavního\s+soudu(?![\p{L}])/u;
/** Not further than this into the text: past it a "takto:" is a quotation. */
const TAKTO_WITHIN = 0.6;

const NUMBERED = /^\s*(?:(\d{1,3})\.|\[(\d{1,3})\])\s+\S/;
const HEADING = /^\s*(?:[IVX]{1,5}\.(?:[a-z]\)|\d{1,2}\.?)?|[A-Z]\)|[a-z]\)|[IVX]{1,5}\.[A-Z]\.)\s*[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ][^\n]{1,140}$/;
const MAX_HEADING = 150;

/** Numbered body paragraphs: a line opening the next number in sequence starts one; other numbers are lists inside it. */
function numberedParagraphs(body: string, all: Line[], from: number, to: number): Paragraph[] {
  const starts: Array<{ num: number; at: number }> = [];
  let expected = 1;
  for (const line of all) {
    if (line.start < from || line.start >= to) continue;
    const m = NUMBERED.exec(line.text);
    const num = m ? Number(m[1] ?? m[2]) : null;
    if (num === expected) {
      starts.push({ num, at: line.start + line.text.search(/\S/) });
      expected++;
    }
  }
  if (starts.length < 2) return [];
  return starts.map((s, i) => ({ num: String(s.num), start: s.at, end: trimEndOf(body, starts[i + 1]?.at ?? to) }));
}

function headings(all: Line[], from: number, to: number): Heading[] {
  const out: Heading[] = [];
  for (const line of all) {
    if (line.start < from || line.end > to) continue;
    const text = line.text.trim();
    if (!text || text.length > MAX_HEADING || NUMBERED.test(line.text)) continue;
    // A heading is a title, not a sentence: no full stop at its end, few commas.
    if (/[.;,:]$/.test(text) && !/^[IVX]{1,5}\.$/.test(text)) continue;
    if ((text.match(/,/g) ?? []).length > 2) continue;
    if (!HEADING.test(text) && !/^[IVX]{1,5}\.$/.test(text)) continue;
    const start = line.start + line.text.indexOf(text);
    out.push({ text, start, end: start + text.length });
  }
  // "II." alone on its line names the next line's title.
  return out.map((h) => {
    if (!/^[IVX]{1,5}\.$/.test(h.text)) return h;
    const next = all.find((l) => l.start > h.start && l.text.trim());
    if (!next || next.end > to || next.text.trim().length > MAX_HEADING || /[.;,]$/.test(next.text.trim())) return h;
    return { text: `${h.text} ${next.text.trim()}`, start: h.start, end: next.start + next.text.indexOf(next.text.trim()) + next.text.trim().length };
  });
}

/** Sections by their opening lines (NS, NSS, ÚS), the dissents by findDissents. */
export function deriveStructure(body: string, given?: Section[]): Structure {
  const all = lines(body);
  const trimEnd = (at: number) => trimEndOf(body, at);
  const dissents = findDissents(body);
  const mainEnd = trimEnd(dissents[0]?.start ?? body.length);
  let sections: Section[];
  if (given) sections = given.filter((s) => s.end <= mainEnd || s.kind === "stanovisko");
  else {
    const within = (l: Line) => l.start < mainEnd;
    const firstOduv = all.find((l) => within(l) && opensReasons(l.folded));
    // The opening sentence comes before the reasons: a "takto:" under their heading words something else
    // ("§ 3a zněl takto:", "námitky lze shrnout takto:").
    const opening = openingOf(all, Math.min(mainEnd, body.length * TAKTO_WITHIN, firstOduv?.start ?? Infinity));
    const takto = opening?.line;
    const sbirka = opening ? null : sbirkaVyrokAt(all, firstOduv);
    const oduv = takto ? all.find((l) => within(l) && l.start > takto.start && opensReasons(l.folded)) : firstOduv;
    const pouc = all.find((l) => within(l) && (oduv ? l.start > oduv.start : takto ? l.start > takto.start : true) && POUCENI.test(l.folded));
    // Where the záhlaví ends and the výrok is due.
    const openAt = opening?.vyrokAt ?? sbirka;
    // "takto:" with "Odůvodnění:" right under it. The heading stands a paragraph too high, over a výrok that
    // opens with its point I. ("takto:\nOdůvodnění:\nI. Žaloba se zamítá.\nII. …\nI. Vymezení věci") — or the
    // text left the výrok out and the reasons do start there.
    const under = openAt !== null && oduv && oduv.start <= skipBlank(body, openAt) ? skipBlank(body, oduv.end + 1) : null;
    const misplaced = under !== null && opensWithPoint(body, under);
    const vyrokStart = under === null ? openAt : misplaced ? under : null;
    const heading = misplaced ? undefined : oduv;
    // Or at the end of the výrok's own line: "Návrh se o d m í t á. Odůvodnění:".
    const inline = heading || vyrokStart === null ? null : all.find((l) => within(l) && l.end > vyrokStart && l.text.length < 300 && INLINE_ODUVODNENI.test(l.text) && !opensReasons(l.folded));
    const inlineAt = inline ? inline.start + inline.text.search(INLINE_ODUVODNENI_AT) : -1;
    const announced = heading ? heading.start : inline && inlineAt >= inline.start ? inlineAt : null;
    const poucStart = pouc ? pouc.start : null;
    // The krajské soudy write no "Odůvodnění" over their reasons: they open with a heading numbered like
    // the výrok's points ("I. Žaloba se zamítá. II. … I. Vymezení věci") or with their first numbered
    // paragraph, and the reasons start there.
    const untitled = vyrokStart !== null ? skipBlank(body, vyrokStart) : null;
    // Without the heading the výrok is at most its first paragraph and the next ones while they open with
    // its points (I., II.): what marks the reasons is looked for there.
    const blocksEnd = untitled !== null && announced === null ? vyrokBlocksEnd(body, untitled) : null;
    const before = Math.min(mainEnd, ...[announced, poucStart].filter((e): e is number => e !== null && untitled !== null && e > untitled));
    const titled = untitled !== null ? reasonsAt(body, untitled, before, blocksEnd) : null;
    // Under the misplaced heading the reasons are there for sure: after the výrok's paragraphs at the latest.
    const afterBlocks = misplaced && blocksEnd !== null && skipBlank(body, blocksEnd) < Math.min(mainEnd, poucStart ?? Infinity) ? skipBlank(body, blocksEnd) : null;
    const oduvStart = titled ?? announced ?? afterBlocks;
    const cut = (from: number, ...ends: Array<number | null>) => trimEnd(Math.min(mainEnd, ...ends.filter((e): e is number => e !== null && e > from)));
    sections = [];
    const firstPart = [oduvStart, poucStart].filter((x): x is number => x !== null);
    if (openAt !== null) sections.push({ kind: "zahlavi", start: 0, end: takto ? openAt : trimEnd(openAt) });
    else if (firstPart.length) sections.push({ kind: "zahlavi", start: 0, end: trimEnd(Math.min(...firstPart)) });
    if (vyrokStart !== null) {
      sections.push({ kind: "vyrok", start: skipBlank(body, vyrokStart), end: cut(vyrokStart, oduvStart, poucStart, oduvStart === null ? blocksEnd : null) });
    }
    if (oduvStart !== null) sections.push({ kind: "oduvodneni", start: oduvStart, end: cut(oduvStart, poucStart) });
    if (poucStart !== null) sections.push({ kind: "pouceni", start: poucStart, end: mainEnd });
    sections = sections.filter((s) => s.end > s.start);
  }
  for (const d of dissents) sections.push({ kind: "stanovisko", start: d.start, end: trimEnd(d.end) });
  const reasons = sections.find((s) => s.kind === "oduvodneni");
  // Without an odůvodnění found, the numbering and headings are looked for in the whole main text.
  const area = reasons ?? { start: sections.find((s) => s.kind === "vyrok")?.end ?? 0, end: mainEnd };
  return {
    sections: sections.sort((a, b) => a.start - b.start),
    paragraphs: numberedParagraphs(body, all, area.start, area.end),
    headings: headings(all, area.start, area.end),
  };
}

/** End of the výrok's paragraphs from `start`: the first, then those opening with a point (blank lines between). */
function vyrokBlocksEnd(body: string, start: number): number {
  const blocks = [...body.slice(start).matchAll(/[^\n](?:[^\n]|\n(?!\s*\n))*/g)];
  let end = start + (blocks[0] ? blocks[0].index + blocks[0][0].length : 0);
  // Only points of the kind the výrok opened with: after "I. …" a "1. …" is the reasons' first paragraph,
  // and "I." alone on its line is a heading over them.
  const kind = (text: string) => (/^\s*[IVX]{1,5}\.\s+\S/.test(text) ? "roman" : /^\s*\d{1,2}\.\s+\S/.test(text) ? "arabic" : /^\s*[a-z]\)\s/.test(text) ? "letter" : null);
  const opened = blocks[0] ? kind(blocks[0][0]) : null;
  for (const block of blocks.slice(1)) {
    if (opened === null || kind(block[0]) !== opened || !VYROK_POINT.test(block[0])) break;
    end = start + block.index + block[0].length;
  }
  return end;
}

/**
 * A title numbered "I.": the reasons' first heading ("I. Dosavadní průběh řízení"), whatever it is called.
 * A point of a výrok is a sentence — it has its "se", "je", "nemá" and a full stop, or goes on in the next
 * line. `line` is trimmed, `next` the line with text after it.
 */
const TITLE = /^I\.\s+\p{Lu}\p{Ll}[^.;:!?\d]{1,90}$/u;
const SENTENCE_WORD = /(?<![\p{L}])(?:se|je|jsou|není|nejsou|má|nemá|mají|nemají|soud)(?![\p{L}])/iu;
const NEXT_STARTS = /^(?:\p{Lu}|\d{1,3}\.\s|\[\d)/u;
export function isReasonsTitle(line: string, next: string | undefined): boolean {
  return TITLE.test(line) && !/[,\-–]$/.test(line) && !SENTENCE_WORD.test(line) && next !== undefined && NEXT_STARTS.test(next);
}

/**
 * Does the text at `at` open with a výrok's point I. ("I. Žaloba se zamítá.", the numeral also alone on its
 * line) and not with the reasons' title ("I. Vymezení věci")?
 */
function opensWithPoint(body: string, at: number): boolean {
  const [first, second, third] = body
    .slice(at, at + 3000)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (first === undefined) return false;
  const [point, next] = first === "I." ? [`I. ${second ?? ""}`, third] : [first, second];
  return /^I\.\s+\S/.test(point) && !isReasonsTitle(point, next) && (point.endsWith(".") || SENTENCE_WORD.test(point));
}

/**
 * A heading the reasons open with by its name, numbered or not ("Vymezení věci", "Žalobní body:", "A) Obsah
 * žaloby", "Podání účastníků řízení a osob na řízení zúčastněných"): alone on its line, no sentence, text under it.
 */
const NAMED =
  /^(?:[IVX]{1,5}\.|\d{1,2}\.|[A-Z]\))?\s*(?:(?:stručné\s+)?vymezení\s+(?:věci|sporu|předmětu\s+řízení)|předmět\s+(?:řízení|sporu|věci)|(?:stručný\s+)?obsah\s+(?:žaloby|návrhu|kasační\s+stížnosti)|žalobní\s+(?:body|námitky)|podání\s+účastníků|dosavadní\s+průběh\s+řízení|napaden[éá]\s+rozhodnutí|shrnutí|rekapitulace|skutkov(?:ý\s+stav|é\s+okolnosti))[^.;!?]{0,60}:?$/iu;
function isReasonsHeading(line: string, next: string | undefined): boolean {
  return NAMED.test(line) && !SENTENCE_WORD.test(line) && next !== undefined && NEXT_STARTS.test(next);
}

/** The reasons' paragraphs numbered from 1 ("1. Žalobce se domáhal …", "[1] …"): so many in a row are no list inside a výrok. */
const PARAGRAPH = /^(?:(\d{1,3})\.|\[(\d{1,3})\])\s+\p{Lu}/u;
const PARAGRAPHS_IN_ROW = 4;

/**
 * Where the reasons begin among the lines of [start, end), the výrok's first line apart; null when nothing
 * marks it. A title numbered "I." or a heading by its name; "I." alone on its line numbers the title under
 * it. With `blocksEnd` (no "Odůvodnění" in the text, the výrok's own paragraphs end there) also their first
 * numbered paragraph, after a point that ended with its full stop.
 */
function reasonsAt(body: string, start: number, end: number, blocksEnd: number | null): number | null {
  const found: Array<{ at: number; text: string }> = [];
  let at = start;
  for (const line of body.slice(start, end).split("\n")) {
    if (line.trim()) found.push({ at, text: line.trim() });
    at += line.length + 1;
  }
  // The line after the last one of the range decides too.
  const after = body.slice(end).split("\n").find((line) => line.trim())?.trim();
  const text = (i: number) => (i < found.length ? found[i].text : i === found.length ? after : undefined);
  // Under no "Odůvodnění" only the numbered title is looked for all the way down: a named heading or
  // numbered paragraphs below the výrok's own paragraphs stand among reasons that began before them.
  const lastWeak = blocksEnd === null ? Infinity : (found.find((line) => line.at >= blocksEnd)?.at ?? blocksEnd);
  for (let i = 1; i < found.length; i++) {
    const line = found[i].text;
    if (line === "I." ? isReasonsTitle(`I. ${text(i + 1) ?? ""}`, text(i + 2)) : isReasonsTitle(line, text(i + 1))) return found[i].at;
    if (found[i].at > lastWeak) continue;
    if (isReasonsHeading(line, text(i + 1))) return found[i].at;
    if (blocksEnd !== null && paragraphsFrom(found, i) && /[.!?]$/.test(found[i - 1].text)) return found[i].at;
  }
  return null;
}
function paragraphsFrom(found: Array<{ text: string }>, i: number): boolean {
  const number = (text: string) => {
    const m = PARAGRAPH.exec(text);
    return m ? Number(m[1] ?? m[2]) : null;
  };
  if (number(found[i].text) !== 1) return false;
  let expected = 2;
  for (let j = i + 1; j < found.length && expected <= PARAGRAPHS_IN_ROW; j++) if (number(found[j].text) === expected) expected++;
  return expected > PARAGRAPHS_IN_ROW;
}

/**
 * "Odůvodnění:" closing the výrok's line; without the colon the heading after the výrok's full stop ("Návrh
 * se odmítá. Odůvodnění") or spaced out as headings are ("Návrh se o d m í t á O d ů v o d n ě n í").
 */
const INLINE_ODUVODNENI =
  /[oO]\s*d\s*ů\s*v\s*o\s*d\s*n\s*ě\s*n\s*í\s*:\s*$|[.!?]\s*O\s*d\s*ů\s*v\s*o\s*d\s*n\s*ě\s*n\s*í\s*\.?\s*$|\sO d ů v o d n ě n í\s*\.?\s*$/u;
const INLINE_ODUVODNENI_AT = /[oO]\s*d\s*ů\s*v\s*o\s*d\s*n\s*ě\s*n\s*í\s*[:.]?\s*$/u;

/**
 * The end of the opening sentence among the lines that start before `before`: its line and where the výrok
 * starts — after the line, or in it. The first "takto" that can be it; none once whole sentences have gone
 * by, for the opening sentence is the text's first ("§ 3a zněl takto:" words something else).
 */
function openingOf(all: Line[], before: number): { line: Line; vyrokAt: number } | null {
  let sentences = 0;
  for (let i = 0; i < all.length && all[i].start < before; i++) {
    const line = all[i];
    const text = line.text.trim();
    if (sentences < SENTENCES_BEFORE || WHOLE_OPENING.test(text)) {
      const sameLine = TAKTO_SAME_LINE.exec(line.text);
      if (sameLine && ownSentence(line.text.slice(0, sameLine.index))) return { line, vyrokAt: line.start + sameLine.index + sameLine[0].length };
      if (!sameLine && TAKTO.test(line.folded)) {
        if (line.folded.endsWith(":")) return { line, vyrokAt: line.end + 1 };
        const next = all.slice(i + 1).find((l) => l.text.trim());
        if (next && VYROK_OPENS.test(next.text.trim())) return { line, vyrokAt: line.end + 1 };
      }
    }
    if (closesSentence(text)) sentences++;
  }
  return null;
}

/**
 * With the výrok in the line of the "takto" ("takto: I. Žaloba se zamítá."): are the words before it the
 * opening sentence's? None (the sentence runs from the lines above), or the court's own sentence up to here
 * ("Ústavní soud rozhodl … takto: Návrh se odmítá."). "6. … posoudil soud věc po právní stránce takto:
 * Podle § 2 …" is a paragraph of the reasons.
 */
function ownSentence(prefix: string): boolean {
  if (!prefix.trim()) return true;
  const decided = [...prefix.matchAll(DECIDED)].pop();
  return decided !== undefined && !SENTENCE_INSIDE.test(prefix.slice(decided.index));
}

/** The start of the výrok of a decision worded as in the Sbírka nálezů a usnesení (SBIRKA_TITLE); null when the text is not worded so. */
function sbirkaVyrokAt(all: Line[], oduv: Line | undefined): number | null {
  if (!oduv) return null;
  const first = all.findIndex((l) => l.text.trim());
  if (first < 0) return null;
  // The title alone on its line and the court on the next, or both in one ("Nález pléna Ústavního soudu …").
  const titled = SBIRKA_TITLE.test(all[first].text.trim());
  let i = titled ? all.findIndex((l, n) => n > first && l.text.trim()) : first;
  if (i < 0 || !SBIRKA_COURT.test(all[i].text.trim()) || (!titled && !/^(?:Nález|Usnesení)\s/.test(all[i].text.trim()))) return null;
  // The sentence gives the case's number and ends with that paragraph; some texts break it into paragraphs
  // before ("Ústavního soudu\n\n(II. senátu) ze dne … sp. zn. II. ÚS 344/98 ve věci …").
  let numbered = false;
  for (let paragraphs = 0; paragraphs < SBIRKA_PARAGRAPHS && !numbered && i < all.length; paragraphs++) {
    while (i < all.length && !all[i].text.trim()) i++;
    for (; i < all.length && all[i].text.trim(); i++) numbered ||= /sp\.\s*zn\./.test(all[i].text);
  }
  if (!numbered) return null;
  // "Výrok" alone on a line only names what follows.
  while (i < all.length && (!all[i].text.trim() || all[i].folded === "výrok")) i++;
  return i < all.length && all[i].start < oduv.start ? all[i].start : null;
}

function skipBlank(body: string, at: number): number {
  while (at < body.length && /\s/.test(body[at])) at++;
  return at;
}

/**
 * justice: the sections as parseJusticeDecision joins them (header, verdict, justification,
 * information, "\n\n" between the non-empty ones) — exact offsets, or null when the stored text is
 * not that join (an older parser), and the caller reads the lines instead.
 */
export function justiceParts(body: string, parts: { header: string; verdict: string; justification: string; information: string }): Section[] | null {
  const order: Array<[SectionKind, string]> = [
    ["zahlavi", parts.header],
    ["vyrok", parts.verdict],
    ["oduvodneni", parts.justification],
    ["pouceni", parts.information],
  ];
  const present = order.filter(([, text]) => text.trim());
  const joined = present.map(([, text]) => text).join("\n\n");
  const lead = joined.length - joined.trimStart().length;
  if (joined.trim() !== body) return null;
  const out: Section[] = [];
  let at = -lead;
  for (const [kind, text] of present) {
    const start = Math.max(0, at);
    const end = Math.min(body.length, at + text.length);
    if (end > start) out.push({ kind, start: start + (text.slice(start - at).length - text.slice(start - at).trimStart().length), end: trimEndOf(body, end) });
    at += text.length + 2;
  }
  return out;
}

function trimEndOf(body: string, end: number): number {
  while (end > 0 && /\s/.test(body[end - 1])) end--;
  return end;
}

/** The structure of a stored or fetched decision: justice from its finaldoc JSON where the text is its join, else by the lines. */
export function structureOf(source: string, body: string, raw?: Uint8Array | null): Structure {
  if (source === "justice" && raw?.length) {
    try {
      const parts = justiceParts(body, justiceSectionTexts(JSON.parse(Buffer.from(raw).toString("utf8"))));
      if (parts) return deriveStructure(body, parts);
    } catch {
      // Not the finaldoc JSON: read the lines.
    }
  }
  return deriveStructure(body);
}

/** The výrok's text, for the search in výroky only; null without one. */
export function verdictText(body: string, structure: Structure): string | null {
  const verdict = structure.sections.find((s) => s.kind === "vyrok");
  const text = verdict ? body.slice(verdict.start, verdict.end).trim() : "";
  return text || null;
}
