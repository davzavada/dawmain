import { z } from "zod";
import { deriveStructure, type Structure } from "@/src/mirror/structure";
import { DOC_PAGE_CHARS, pageOrExcerpt, pageStarts, type DocumentView } from "@/src/sources/shared/text";

/**
 * Reading one Czech decision: a page, `find` excerpts, or — `paragraphs` —
 * the numbered body (bod 24, [24]) of its reasoning.
 *
 * Going back to a passage used to cost a whole page (45k characters) or a
 * `find` on a word the passage had to contain. A decision the model has read
 * is cited by bod, and so are the decisions it cites: `paragraphs: "24-31"`
 * returns those paragraphs alone. The numbering is read from the text itself
 * (deriveStructure — the same parse the mirror stores), so the live path and
 * the mirror path answer alike. Decisions without numbered paragraphs (most
 * of NS before ~2015, old NSS) say so and point at find and the pages.
 *
 * A decision read from the mirror comes with the parts the mirror stored
 * (`stored`), and those are used when they fit the text. For NS, NSS and ÚS
 * they are this same parse. For the obecné soudy they are not: justice.cz
 * gives záhlaví, výrok, odůvodnění and poučení as fields of its own, and the
 * mirrored text is those joined with nothing between them — no "takto:", no
 * "Odůvodnění:" — so the lines alone find a výrok in 28 texts of 6 000
 * (measured 12/2026), and an outline of such a decision showed none.
 */

/** `stored` when it is a structure whose spans lie inside a text of `length` characters, else null. Pure. */
function fitting(stored: Structure | null | undefined, length: number): Structure | null {
  if (!stored || !Array.isArray(stored.sections) || !Array.isArray(stored.paragraphs) || !Array.isArray(stored.headings)) return null;
  const inside = (span: { start: number; end?: number }) =>
    Number.isInteger(span?.start) && span.start >= 0 && span.start <= length && (span.end === undefined || (Number.isInteger(span.end) && span.end >= span.start && span.end <= length));
  return [...stored.sections, ...stored.paragraphs, ...stored.headings].every(inside) ? stored : null;
}

/** The parts of `text`: the mirror's stored ones where given and fitting, else read from the lines. */
function structureFor(text: string, stored?: Structure | null): Structure {
  return fitting(stored, text.length) ?? deriveStructure(text);
}

export const PARAGRAPHS_DESCRIPTION =
  "Return only these numbered paragraphs (body) of the reasoning — '24' or '24-31' — instead of pages: the cheap way back to a passage already read, or to the bod a citation names. Decisions without numbered paragraphs answer that they have none.";

export const paragraphsSchema = z
  .string()
  .regex(/^\s*\d{1,3}\s*(?:[-–]\s*\d{1,3}\s*)?$/, "One paragraph number or a range: '24' or '24-31'")
  .optional()
  .describe(PARAGRAPHS_DESCRIPTION);

function note(text: string, total: number): DocumentView {
  return { mode: "excerpt", text, page: 1, total_pages: 1, total_chars: total, has_more: false };
}

/** However long the header beside it, page 1 keeps at least this much of the text. */
const MIN_FIRST_PAGE_CHARS = DOC_PAGE_CHARS / 5;

/**
 * Where the pages of a decision start when page 1 shares its limit with
 * `headChars` of header — the právní věta, which the mirror's header prints
 * with page 1 and which runs to 28 000 characters (NS; ÚS 19 500, 12/2026):
 * added on top of a full page, the answer was a page and a half. Page 1 is
 * shorter by the header, every later page is a full one; the breaks fall
 * between paragraphs or words as pageStarts puts them, and the pages joined
 * still give the text back. Without a header these are pageStarts' pages. Pure.
 */
export function decisionPageStarts(text: string, headChars = 0): number[] {
  const first = Math.max(MIN_FIRST_PAGE_CHARS, DOC_PAGE_CHARS - Math.max(0, Math.floor(headChars)));
  if (first >= DOC_PAGE_CHARS) return pageStarts(text);
  if (text.length <= first) return [0];
  const second = pageStarts(text, first)[1];
  return [0, ...pageStarts(text.slice(second)).map((start) => start + second)];
}

/** The numbered paragraphs `spec` names ("24", "24-31"), whole, as many as one page holds. Pure. */
export function readParagraphs(text: string, spec: string, stored?: Structure | null, headChars = 0): DocumentView {
  const m = /^\s*(\d{1,3})\s*(?:[-–]\s*(\d{1,3})\s*)?$/.exec(spec);
  const pages = decisionPageStarts(text, headChars).length;
  const whole = `page 1${pages > 1 ? ` of ${pages}` : ""}`;
  if (!m) return note(`"${spec}" is not a paragraph number or range — pass '24' or '24-31'.`, text.length);
  const paragraphs = structureFor(text, stored).paragraphs;
  if (!paragraphs.length) {
    return note(`This decision has no numbered paragraphs the tool can tell apart — locate the passage with find: "term", or read ${whole}.`, text.length);
  }
  const last = Number(paragraphs[paragraphs.length - 1].num);
  const from = Number(m[1]);
  const to = Math.min(last, Math.max(from, Number(m[2] ?? m[1])));
  const first = paragraphs.findIndex((p) => Number(p.num) === from);
  if (first < 0) return note(`No bod ${from} in this decision: its numbered paragraphs run 1–${last}.`, text.length);
  let end = first;
  while (
    end + 1 < paragraphs.length &&
    Number(paragraphs[end + 1].num) <= to &&
    paragraphs[end + 1].end - paragraphs[first].start <= DOC_PAGE_CHARS
  ) {
    end++;
  }
  const shownTo = Number(paragraphs[end].num);
  const body = text.slice(paragraphs[first].start, Math.min(paragraphs[end].end, paragraphs[first].start + DOC_PAGE_CHARS));
  const range = from === shownTo ? `Bod ${from}` : `Body ${from}–${shownTo}`;
  const more = shownTo < to ? ` The range asked for runs to ${to}: continue with paragraphs: "${shownTo + 1}-${to}".` : "";
  return note(`${body}\n\n(${range} of 1–${last} — a part of the decision; the whole text: ${whole}.${more})`, text.length);
}

export const OUTLINE_DESCRIPTION =
  "Return the outline instead of the text: the decision's parts (záhlaví, výrok, odůvodnění, poučení) with the výrok in full — how the case ended, in one short answer — then the headings of the reasoning with their paragraph (bod) ranges and sizes.";

export const outlineSchema = z.boolean().optional().describe(OUTLINE_DESCRIPTION);

const SECTION_NAMES: Record<string, string> = {
  zahlavi: "záhlaví",
  vyrok: "výrok",
  oduvodneni: "odůvodnění",
  pouceni: "poučení",
  stanovisko: "odlišné stanovisko",
};

/** Most of a výrok an outline quotes; a longer one is cut and its paragraphs named. */
const OUTLINE_VERDICT_CHARS = 2_500;
/** Most headings an outline lists. */
const OUTLINE_HEADINGS = 40;

function size(chars: number): string {
  return chars < 1_000 ? `${chars} znaků` : `${(chars / 1_000).toFixed(chars < 10_000 ? 1 : 0)}k znaků`;
}

/** "body 12–19" of the paragraphs starting inside [from, to); "" when none do. */
function bodyRange(paragraphs: Array<{ num: string; start: number }>, from: number, to: number): string {
  const inside = paragraphs.filter((p) => p.start >= from && p.start < to);
  if (!inside.length) return "";
  const first = inside[0].num;
  const last = inside[inside.length - 1].num;
  return first === last ? `bod ${first}` : `body ${first}–${last}`;
}

/**
 * The outline of a decision: its parts with their sizes, the výrok in full,
 * and under the reasoning its headings with the body they cover. A long
 * decision is half procedural history and the parties' submissions; the
 * outline shows where the court's own assessment starts ("IV. Posouzení
 * věci — body 23–41"), so going back, or screening a 100k-character nález,
 * does not start with page 1. Read from the text (deriveStructure), or the
 * mirror's stored parts where the caller has them. Pure.
 */
export function readOutline(text: string, stored?: Structure | null, headChars = 0): DocumentView {
  const { sections, paragraphs, headings } = structureFor(text, stored);
  const pages = decisionPageStarts(text, headChars).length;
  const whole = `page 1${pages > 1 ? `–${pages}` : ""}`;
  if (!sections.length && !headings.length && !paragraphs.length) {
    return note(`No parts the tool can tell apart in this decision (${size(text.length)}, ${pages} ${pages === 1 ? "page" : "pages"}) — locate a passage with find: "term", or read ${whole}.`, text.length);
  }
  const lines: string[] = [`Osnova — the whole text: ${size(text.length)}, ${pages} ${pages === 1 ? "page" : "pages"}.`];
  for (const section of sections) {
    const name = SECTION_NAMES[section.kind] ?? section.kind;
    const range = section.kind === "oduvodneni" ? bodyRange(paragraphs, section.start, section.end) : "";
    lines.push(`■ ${name} — ${size(section.end - section.start)}${range ? `, ${range}` : ""}`);
    if (section.kind === "vyrok") {
      const verdict = text.slice(section.start, section.end).trim();
      lines.push(verdict.length > OUTLINE_VERDICT_CHARS ? `${verdict.slice(0, OUTLINE_VERDICT_CHARS)}… (cut — the výrok whole is on page 1)` : verdict);
    }
    if (section.kind === "oduvodneni") lines.push(...headingLines(headings, paragraphs, section.end));
  }
  // No odůvodnění found: the headings and numbering were read from the whole main text.
  if (!sections.some((s) => s.kind === "oduvodneni")) {
    const range = paragraphs.length ? bodyRange(paragraphs, 0, text.length) : "";
    if (range) lines.push(`■ numbered paragraphs: ${range}`);
    lines.push(...headingLines(headings, paragraphs, text.length));
  }
  const how = paragraphs.length ? `paragraphs: "from-to" reads a part, ` : `find: "term" locates a passage, `;
  lines.push("", `(An outline, not a reading: ${how}${whole} the whole decision.)`);
  return note(lines.join("\n"), text.length);
}

function headingLines(
  headings: Array<{ text: string; start: number }>,
  paragraphs: Array<{ num: string; start: number }>,
  end: number,
): string[] {
  const shown = headings.slice(0, OUTLINE_HEADINGS);
  const out = shown.map((heading, i) => {
    const to = headings[i + 1]?.start ?? end;
    const range = bodyRange(paragraphs, heading.start, to);
    return `  · ${heading.text} — ${range ? `${range}, ` : ""}${size(to - heading.start)}`;
  });
  if (headings.length > shown.length) out.push(`  · … and ${headings.length - shown.length} more headings`);
  return out;
}

/**
 * One entry point of the Czech *_get_decision tools: `outline` first, then `paragraphs`, then `find`, then the page.
 * `stored`: the decision's parts as the mirror holds them (offsets into this same `text`), where the caller has them.
 * `headChars`: what the header prints beside page 1 and counts into its limit (decisionPageStarts) — the same
 * number on every call for one decision, or its pages would not join.
 */
export function readDecision(
  text: string,
  opts: { page: number; find?: string; paragraphs?: string; outline?: boolean; headChars?: number },
  stored?: Structure | null,
): DocumentView {
  if (opts.outline) return readOutline(text, stored, opts.headChars);
  if (opts.paragraphs?.trim()) return readParagraphs(text, opts.paragraphs, stored, opts.headChars);
  if (opts.headChars && !opts.find?.trim()) {
    const starts = decisionPageStarts(text, opts.headChars);
    const page = Math.min(Math.max(1, opts.page), starts.length);
    return {
      mode: "page",
      text: text.slice(starts[page - 1], starts[page] ?? text.length),
      page,
      total_pages: starts.length,
      total_chars: text.length,
      has_more: page < starts.length,
    };
  }
  return pageOrExcerpt(text, opts.page, opts.find);
}
