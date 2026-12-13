/** Size discipline: every tool result must stay digestible for an LLM. */

/** Max characters of one document page returned by a *_get_* tool.
 * Czech legal text tokenizes at ~2.5 chars/token, so a page must stay well
 * under MCP clients' ~25k-token output caps or the WHOLE response gets
 * rejected and the model reads nothing (measured live: 60k chars tripped the
 * cap). 45k chars ≈ 18k tokens: every page arrives reliably, a typical
 * decision fits in 1–2 pages, and the auto-continue hint chains the rest. */
export const DOC_PAGE_CHARS = 45_000;
/** Max characters of a single search-result snippet. */
export const SNIPPET_CHARS = 400;

export interface CharPage {
  text: string;
  page: number;
  total_pages: number;
  total_chars: number;
  has_more: boolean;
}

/** How far back from the page limit a break may be moved to land between paragraphs or words. */
const PAGE_BREAK_REACH = 0.2;

/**
 * Where the pages of `text` start. A page holds at most `pageChars`; its end
 * is moved back to the last line break in its final fifth, else to the last
 * space there, so a page never ends inside a word (measured: Pl. ÚS 24/10
 * ended page 1 on "svobodné vo" and opened page 2 with "lby chování") and
 * rarely inside a paragraph — a quotation then does not straddle two
 * answers. Text with neither (one unbroken run) is cut at the limit. The
 * pages joined give the text back, character for character. Pure.
 */
export function pageStarts(text: string, pageChars = DOC_PAGE_CHARS): number[] {
  const starts = [0];
  let at = 0;
  while (text.length - at > pageChars) {
    const limit = at + pageChars;
    const floor = limit - Math.floor(pageChars * PAGE_BREAK_REACH);
    const line = text.lastIndexOf("\n", limit - 1);
    const space = line >= floor ? line : text.lastIndexOf(" ", limit - 1);
    at = space >= floor ? space + 1 : limit;
    starts.push(at);
  }
  return starts;
}

/** Slice a long text into character pages (1-based `page`), broken between paragraphs or words (pageStarts). */
export function charPage(text: string, page: number, pageChars = DOC_PAGE_CHARS): CharPage {
  const total_chars = text.length;
  const starts = pageStarts(text, pageChars);
  const total_pages = starts.length;
  const clamped = Math.min(Math.max(1, page), total_pages);
  return {
    text: text.slice(starts[clamped - 1], starts[clamped] ?? total_chars),
    page: clamped,
    total_pages,
    total_chars,
    has_more: clamped < total_pages,
  };
}

/** Trim a snippet to the cap, on a word boundary where possible. */
export function snippet(text: string, max = SNIPPET_CHARS): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut) + "…";
}

/** Czech-friendly date helpers: tools accept ISO (YYYY-MM-DD), sources vary. */
export function isoToCzech(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new Error(`Not an ISO date: ${iso}`);
  return `${Number(m[3])}.${Number(m[2])}.${m[1]}`;
}

/**
 * DD.MM.YYYY / D. M. YYYY / DD/MM/YYYY → ISO. Returns null if unparsable.
 * (NALUS prints "7. 7. 2026", NS result rows "07.07.2026".)
 */
export function czechToIso(czech: string): string | null {
  const m = /^\s*(\d{1,2})[./]\s*(\d{1,2})[./]\s*(\d{4})\s*$/.exec(czech);
  if (!m) return null;
  const [day, month] = [Number(m[1]), Number(m[2])];
  // Range check keeps US-format dates (MM/DD/YYYY, e.g. 05/20/2026) from
  // being misread as day.month — the caller can then try the US parser.
  if (day < 1 || day > 31 || month < 1 || month > 12) return null;
  return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

/**
 * Targeted excerpts: windows of text around every match of `term`,
 * diacritics- and case-insensitive (per-char NFD fold keeps offsets 1:1).
 * Lets the model jump to the relevant passages of a long decision instead
 * of paging through all of it — the token-economical read.
 *
 * A window reaches back to the start of the paragraph that holds the match
 * when that start is near, so the paragraph's own number — "24.", "[24]",
 * the CJEU's bare "24" line — heads the excerpt: the bod a citation needs,
 * read from the text rather than guessed. At most MAX_EXCERPT_WINDOWS
 * windows are shown; the rest are counted, and the pages stay one call away.
 */
const EXCERPT_CONTEXT_CHARS = 500;
/** How far back a window may grow to reach the start of its paragraph. */
const PARAGRAPH_REACH_CHARS = 1_200;
export const MAX_EXCERPT_WINDOWS = 8;
/** A matched line shorter than this is taken for a heading, and its excerpt runs on into the text below it. */
const HEADING_LINE_CHARS = 100;

function foldChar(char: string): string {
  // Astral characters (surrogate pairs) occupy TWO UTF-16 units — emit them
  // unchanged so folded offsets stay 1:1 with the original string.
  if (char.length === 2) return char;
  return char.normalize("NFD")[0]?.toLowerCase() ?? char;
}

/** Folds of the non-ASCII characters met so far — foldChar is pure, and a
 * decision uses a few hundred distinct ones; bounded so an exotic text
 * cannot grow it without limit. */
const FOLD_MEMO = new Map<string, string>();
const FOLD_MEMO_MAX = 4_096;

/**
 * foldChar over a whole text. ASCII (the bulk of any Czech text) is
 * lower-cased directly and everything else is memoised: one NFD normalize
 * per character made a 300k-character decision cost ~30 ms per fold.
 * Output is identical to folding char by char, offsets 1:1. Exported for
 * the tests.
 */
export function foldText(text: string): string {
  const parts: string[] = [];
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code < 128) {
      parts.push(code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : char);
      continue;
    }
    let folded = FOLD_MEMO.get(char);
    if (folded === undefined) {
      folded = foldChar(char);
      if (FOLD_MEMO.size < FOLD_MEMO_MAX) FOLD_MEMO.set(char, folded);
    }
    parts.push(folded);
  }
  return parts.join("");
}

export interface ExcerptResult {
  matches: number;
  /** Windows joined with a […] separator; capped at `maxWindows` and one page. */
  text: string;
  /** Windows the matches form (nearby matches share one). */
  windows: number;
  /** Windows actually in `text`. */
  shown: number;
  /** The one window shown was longer than the cap and was cut short. */
  cut: boolean;
  truncated: boolean;
}

export function findExcerpts(
  text: string,
  term: string,
  contextChars = EXCERPT_CONTEXT_CHARS,
  maxTotalChars = DOC_PAGE_CHARS,
  maxWindows = MAX_EXCERPT_WINDOWS,
  paragraphReach = PARAGRAPH_REACH_CHARS,
): ExcerptResult {
  if (!term.trim()) return { matches: 0, text: "", windows: 0, shown: 0, cut: false, truncated: false };
  return findExcerptsFolded(text, foldText(text), term, contextChars, maxTotalChars, maxWindows, paragraphReach);
}

/** findExcerpts over a text already folded (`haystack` = foldText(text)):
 * a caller trying several terms on one text folds it once. */
function findExcerptsFolded(
  text: string,
  haystack: string,
  term: string,
  contextChars: number,
  maxTotalChars: number,
  maxWindows: number,
  paragraphReach: number,
): ExcerptResult {
  const needle = foldText(term.trim());
  if (!needle) return { matches: 0, text: "", windows: 0, shown: 0, cut: false, truncated: false };

  const windows: Array<[number, number]> = [];
  let index = haystack.indexOf(needle);
  let matches = 0;
  while (index !== -1 && matches < 200) {
    matches++;
    const matchEnd = index + needle.length;
    const paragraphStart = text.lastIndexOf("\n", index - 1) + 1;
    const start = index - paragraphStart <= paragraphReach ? paragraphStart : Math.max(0, index - contextChars);
    const paragraphEnd = text.indexOf("\n", matchEnd);
    let end = Math.min(
      text.length,
      paragraphEnd === -1 ? matchEnd + contextChars : Math.min(paragraphEnd, matchEnd + contextChars),
    );
    // A match in a heading ("K § 2291:", "Článek 17") is a line of its own: the excerpt was the bare
    // heading and none of what it heads. A short line that does not end like a sentence takes the text
    // after it, up to the context length, ended at a line break or a word.
    if (end - start < HEADING_LINE_CHARS && end < text.length && !/[.;,!?…]\s*$/.test(text.slice(start, end))) {
      const limit = Math.min(text.length, matchEnd + contextChars);
      const line = text.lastIndexOf("\n", limit - 1);
      const space = text.lastIndexOf(" ", limit - 1);
      end = limit === text.length ? limit : line > end ? line : space > end ? space : limit;
    }
    const last = windows[windows.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else windows.push([start, end]);
    index = haystack.indexOf(needle, matchEnd);
  }
  if (!matches) return { matches: 0, text: "", windows: 0, shown: 0, cut: false, truncated: false };

  const SEPARATOR = "\n\n[…]\n\n";
  const parts: string[] = [];
  let used = 0;
  let cut = false;
  for (const [start, end] of windows) {
    if (parts.length >= maxWindows) break;
    // An ellipsis only where the window cuts into running text.
    const piece = `${start > 0 && text[start - 1] !== "\n" ? "…" : ""}${text.slice(start, end)}${end < text.length && text[end] !== "\n" ? "…" : ""}`;
    const cost = piece.length + (parts.length ? SEPARATOR.length : 0);
    if (used + cost > maxTotalChars) {
      // Never answer "N matches" with nothing to show for them.
      if (!parts.length) {
        parts.push(`${piece.slice(0, maxTotalChars)}…`);
        cut = true;
      }
      break;
    }
    parts.push(piece);
    used += cost;
  }
  return {
    matches,
    text: parts.join(SEPARATOR),
    windows: windows.length,
    shown: parts.length,
    cut,
    truncated: cut || parts.length < windows.length,
  };
}

/** Distinct, trimmed query variants — at most `cap` (case-insensitive dedupe). */
export function uniqueQueries(
  query: string | undefined,
  queries: string[] | undefined,
  cap = 3,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of [query, ...(queries ?? [])]) {
    // Runs of whitespace collapsed: every engine tokenises on whitespace, so
    // "náhrada  škody" and "náhrada škody" are one search — run twice, they
    // cost a whole extra search per court and split the caches' keys.
    const trimmed = candidate?.replace(/\s+/g, " ").trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= cap) break;
  }
  return out;
}

/** Highest per-variant total — with several variants the union is unknowable. */
export function maxTotal(totals: Array<number | null>): number | null {
  const known = totals.filter((total): total is number => total !== null);
  return known.length ? Math.max(...known) : null;
}

/**
 * Round-robin merge of per-variant hit lists: rank 0 of every list, then
 * rank 1, and so on; the first occurrence of a key wins. Concatenating the
 * lists instead lets the first variant fill the page on its own, so the
 * other formulations — fetched at full cost — never reach the reader.
 * Pure — unit-tested.
 */
export function interleave<T>(lists: T[][], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  const longest = lists.reduce((max, list) => Math.max(max, list.length), 0);
  for (let rank = 0; rank < longest; rank++) {
    for (const list of lists) {
      const item = list[rank];
      if (item === undefined) continue;
      const k = key(item);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item);
    }
  }
  return out;
}


export interface CaseNumberParts {
  /** Senát — absent in marks that carry none (Cpjn, Tpjn…). */
  senate: string | null;
  /** Rejstříková značka, verbatim: "Co", "Cdo", "Afs". */
  registry: string;
  number: string;
  year: string;
}

/**
 * Split "8 Co 60/2025" into the four parts both NS (Domino [spzn1]–[spzn4])
 * and rozhodnuti.justice.cz (caseNumberSenate/Registry/Index/Year) index
 * separately. Trailing decorations ("-174", "- II.") are ignored: they are
 * the page number or a docket suffix, not part of the indexed značka.
 * Pure — unit-tested.
 */
export function parseCaseNumber(raw: string): CaseNumberParts | null {
  const m = /^\s*(?:(\d{1,3})\s+)?(\p{L}+)\s+(\d+)\s*\/\s*(\d{4})/u.exec(raw);
  if (!m) return null;
  return { senate: m[1] ?? null, registry: m[2], number: m[3], year: m[4] };
}

/** The senát and/or the rejstřík of a spisová značka without its number and year. */
export interface CaseNumberPrefix {
  senate: string | null;
  registry: string | null;
}

/**
 * A spisová značka given only in part: "23 Cdo" (that senát's decisions in
 * that rejstřík), "23" (every decision of the senát), "Cdo" (the rejstřík),
 * as asked for "the latest decisions of 23 Cdo". Matched as a whole značka it
 * found nothing in the mirror, and the NS box read it as the phrase "23 Cdo",
 * listing every decision that CITES a 23 Cdo case (12/2026: 13 331 in no
 * order, against the senát's own 6 394). Null for a full značka or anything
 * else. Pure — unit-tested.
 */
export function parseCaseNumberPrefix(raw: string): CaseNumberPrefix | null {
  const bare = raw.replace(/^\s*(?:sp\.\s*zn\.|č\.\s*j\.)\s*/iu, "").trim();
  // The Ústavní soud: "Pl. ÚS", "IV. ÚS" — the plénum or a senát in Roman numerals.
  const us = /^(pl|iv|i{1,3})\.?\s*ús$/iu.exec(bare);
  if (us) return { senate: us[1].toLowerCase() === "pl" ? "Pl" : us[1].toUpperCase(), registry: "ÚS" };
  const m = /^(?:(\d{1,3})(?:\s*(\p{L}{1,10}))?|(\p{L}{1,10}))$/u.exec(bare);
  if (!m) return null;
  return { senate: m[1] ?? null, registry: m[2] ?? m[3] ?? null };
}

/** First occurrence wins; order preserved. */
export function dedupeBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export interface SearchPreview {
  matches: number;
  excerpt: string;
}

/**
 * Search-result preview: excerpts around the first query variant that matches
 * (diacritics-insensitive), else the head of the text. Small on purpose —
 * a preview earns a full *_get_decision read, it does not replace one.
 */
/** Words that are search syntax, never document content — the Domino/Verity
 * operator vocabulary the NS box speaks, shared with the NS query builder so
 * the two can never fall out of step. */
export const SEARCH_OPERATORS = new Set([
  "AND",
  "OR",
  "NOT",
  "NEAR",
  "SENTENCE",
  "PARAGRAPH",
  "ACCRUE",
  "EXACTCASE",
  "TERMWEIGHT",
]);

/**
 * Turn a search expression into strings that can be found inside a document.
 * A query may carry engine syntax — "exact phrases", (grouping), wildcards,
 * AND/OR/NOT — none of which appears in the text, so matching the raw query
 * finds nothing and the preview falls back to the document head.
 *
 * Priority: quoted phrases first (most precise), then each expression stripped
 * of syntax, then single words long enough to mean something. Pure.
 */
export function excerptTerms(queries: Array<string | undefined>): string[] {
  const phrases: string[] = [];
  const stripped: string[] = [];
  const words: string[] = [];
  for (const raw of queries) {
    if (!raw?.trim()) continue;
    for (const match of raw.matchAll(/"([^"]+)"/g)) phrases.push(match[1]);
    const tokens = raw
      .replace(/["()[\]{}*?]/g, " ")
      .split(/\s+/)
      .filter((token) => token && !SEARCH_OPERATORS.has(token.toUpperCase()));
    if (tokens.length) stripped.push(tokens.join(" "));
    for (const token of tokens) if (token.length >= 4) words.push(token);
  }
  const out: string[] = [];
  for (const candidate of [...phrases, ...stripped, ...words]) {
    const term = candidate.trim();
    if (term.length >= 3 && !out.includes(term)) out.push(term);
  }
  return out;
}

/**
 * A preview is small on purpose — it earns a full read, it does not replace
 * one — and says nothing when no query term occurs: the head of a decision
 * that never mentions the terms cost 2 400 characters and told the reader
 * only what the hit list already did.
 */
export function previewExcerpt(
  text: string,
  terms: string[],
  contextChars = 300,
  maxChars = 1_200,
): SearchPreview {
  // Folded once for every term — up to ~9 terms for 3 variants, and the
  // no-match case (each term tried) is the common one.
  let haystack: string | undefined;
  for (const term of terms) {
    if (!term?.trim()) continue;
    haystack ??= foldText(text);
    const result = findExcerptsFolded(text, haystack, term, contextChars, maxChars, 2, contextChars);
    if (result.matches) return { matches: result.matches, excerpt: result.text };
  }
  return { matches: 0, excerpt: "" };
}

export interface DocumentView extends CharPage {
  mode: "page" | "excerpt";
  /** Number of `find` matches (excerpt mode only). */
  matches?: number;
}

/** `find` on a one-page text answers with the whole text once the excerpts would be this share of it. */
const WHOLE_INSTEAD_SHARE = 0.5;
/** Below this a text is a few paragraphs either way. */
const WHOLE_INSTEAD_MIN_CHARS = 3_000;

/** One entry point for *_get_* tools: full-text page, or `find` excerpts. */
export function pageOrExcerpt(text: string, page: number, find?: string): DocumentView {
  if (find?.trim()) {
    const result = findExcerpts(text, find);
    // Every excerpt answer says what it is and where the whole text is:
    // `find` locates passages, it does not stand in for reading a decision
    // an argument rests on.
    const pages = pageStarts(text).length;
    // A short text most of which the excerpts would repeat: the whole text
    // costs barely more, and the reader does not load it a second time to
    // read it in full (measured: 9.2k of excerpts from a 15.5k decision).
    if (
      result.matches &&
      pages === 1 &&
      text.length >= WHOLE_INSTEAD_MIN_CHARS &&
      result.text.length >= text.length * WHOLE_INSTEAD_SHARE
    ) {
      return {
        mode: "page",
        matches: result.matches,
        text: `${text}\n\n(The whole text, not excerpts: "${find.trim()}" occurs ${result.matches}× and its passages make up most of this short document.)`,
        page: 1,
        total_pages: 1,
        total_chars: text.length,
        has_more: false,
      };
    }
    const whole = `the whole text: page 1${pages > 1 ? ` of ${pages}` : ""}`;
    const rest = result.truncated
      ? `\n\n(${result.shown} of ${result.windows} passages shown${result.cut ? ", cut short" : ""}, ${result.matches} matches in all — narrow the term, or read ${whole}.)`
      : `\n\n(Excerpts only, ${result.matches} ${result.matches === 1 ? "match" : "matches"} — ${whole}; a decision you rely on, read in full.)`;
    return {
      mode: "excerpt",
      matches: result.matches,
      // A zero-match answer must say so explicitly — an empty string reads
      // as a broken fetch, and Czech terms inflect, so hint at the fix.
      text: result.matches
        ? `${result.text}${rest}`
        : `No occurrences of "${find.trim()}" in this document (${text.length} chars searched; matching is case- and diacritics-insensitive). Inflected languages: retry with a shorter word stem or a synonym — or read the pages.`,
      page: 1,
      total_pages: 1,
      total_chars: text.length,
      has_more: result.truncated,
    };
  }
  return { mode: "page", ...charPage(text, page) };
}

/** Longest input an anchored parser reads (a citation, a provision, a spisová značka, a page range). */
export const PARSE_INPUT_CHARS = 200;

/**
 * Input for an anchored parser: whitespace runs as one space, trimmed, at
 * most `max` characters. The parsers' patterns put optional parts between
 * `\s*`s; over a long run of whitespace they try every split of it and take
 * cubic time (the 12/2026 security review: "1" and 8 000 spaces held the
 * server's one thread for minutes). With no two spaces in a row and a
 * bounded length they cannot. Linear. Pure.
 */
export function parseInput(value: string, max = PARSE_INPUT_CHARS): string {
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * `token` without what comes before its first and after its last character
 * matching `keep` (a test of one character, without the g flag). The regex
 * form /^[^…]+|[^…]+$/g is quadratic on a long run of other characters
 * inside the token ("x", 10 000 dashes, "x"): it tries every start in the run
 * and reads to its end. Linear. Pure.
 */
export function stripEdges(token: string, keep: RegExp): string {
  const chars = Array.from(token);
  let start = 0;
  let end = chars.length;
  while (start < end && !keep.test(chars[start])) start += 1;
  while (end > start && !keep.test(chars[end - 1])) end -= 1;
  return start === 0 && end === chars.length ? token : chars.slice(start, end).join("");
}
