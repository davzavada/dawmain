import { SourceError, toToolError } from "@/src/sources/shared/errors";
import { justiceCourtCode } from "@/src/sources/justice";
import { withHighlight } from "@/src/sources/ns";
import { DOC_PAGE_CHARS, interleave, parseCaseNumberPrefix, parseInput, uniqueQueries } from "@/src/sources/shared/text";
import {
  getMirrorDecision,
  judgesLine,
  outcomeLine,
  outcomeNames,
  markedExcerpt,
  MIRROR_COURTS,
  MirrorRefusal,
  mirrorDecisionsByCase,
  mirrorProvisions,
  searchMirror,
  type MirrorCitedBySummary,
  type MirrorCourt,
  type MirrorHit,
  type MirrorInstances,
  type MirrorLinkedDecision,
  type MirrorProvisionHit,
  type MirrorProvisionResult,
  type MirrorSearchParams,
} from "@/src/sources/mirror";
import { citeLink, continuationHint, dateRangeError } from "./shared";
import { readDecision } from "./reading";

/**
 * The case-law tools answered from the home mirror instead of the courts —
 * for every caller, wherever the mirror is configured (./index.ts, routed).
 * Same tool names, same parameters: a handler here
 * either answers the call or returns `{ fallback }` with the reason, and the
 * registration wrapper (./index.ts) then runs the live tool, telling the
 * model why. The Czech courts are answered here whenever the mirror can
 * answer: words, operators, every filter the mirror holds data for (form,
 * senate, registry, area, web date, cited provision, own značka), any page.
 * The live court answers only what the mirror cannot: the three NALUS fields
 * it never downloaded (populární název, napadený akt, napadený orgán), two
 * filters whose metadata it holds for part of the decisions only (NSS oblast
 * úpravy, ÚS "published in a Sbírka" — see the specs below), a decision it
 * does not hold (yet), the CJEU — and an outage.
 * Search operators (AND / OR / NOT, NEAR, prefix*, brackets) are NOT among
 * those: the mirror reads them itself (src/mirror/api/boolean.ts) — the
 * Czech courts are answered from the mirror whenever it can answer.
 *
 * Answers are text only (the wrapper strips structuredContent anyway), in
 * the live tools' line format, and every hit names the same *_get_* call —
 * the ids are the courts' own, so either backend can read it.
 */

export type ToolText = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
/**
 * Why a call goes to the live court. Searches are answered from the mirror alone; the court is asked
 * only for what the mirror does not have — a decision or značka it does not hold (new, or missed by
 * the sync: a gap to fix, so it is logged), a source it does not mirror (the CJEU) or a filter whose
 * data it does not hold yet — and when the mirror does not answer at all.
 */
export type FallbackWhy = "missing" | "outage" | "live-only";
export type MirrorAnswer = ToolText | { fallback: string; why: FallbackWhy };
type Args = Record<string, unknown>;
/** The live tool of the same name, for the part of a call the mirror does not hold (the CJEU lane). */
export type LiveCall = (args: Args) => Promise<Record<string, unknown>>;


/** One short line: it heads every answer from the mirror, a dozen times in one research. */
export const MIRROR_NOTE = "[Dawmain mirror: nightly copy of NS, NSS, ÚS and justice.cz — the last day may be missing.]";

/** What a hit line's facts mean — once per list, under the hits. */
export const HIT_LEGEND =
  "(zamítnuto, odmítnuto, zrušeno … = how the case came out, read from its výrok; none = procedural or not known. str. = pages of the whole text: ask for all of them in one turn. cit. = mirrored decisions citing it. The address under a hit opens that decision — its link: put it on the spisová značka wherever you name the decision.)";

/** The call that reads a hit — one tool for the four sources (./caselaw-get.ts). */
export function readCall(source: MirrorCourt, id: string): string {
  return `caselaw_get_decision source: ${source}, id: ${id}`;
}

const FORM: Record<string, string> = {
  rozsudek: "rozsudek",
  usneseni: "usnesení",
  nalez: "nález",
  stanovisko: "stanovisko",
  jine: "jiné",
};

function text(lines: string[], isError = false): ToolText {
  return { content: [{ type: "text", text: lines.join("\n") }], ...(isError ? { isError: true } : {}) };
}

/** The mirror does not hold it: the court may (a decision of the last day, or one the sync missed). */
const missing = (reason: string): MirrorAnswer => ({ fallback: reason, why: "missing" });
/** The mirror did not answer: the court answers instead. */
const outage = (error: unknown): MirrorAnswer => ({
  fallback: `the Dawmain database did not answer (${error instanceof Error ? error.message : String(error)})`,
  why: "outage",
});
/** What the mirror holds no data for (yet): the court's own search answers it. */
const liveOnly = (reason: string): MirrorAnswer => ({ fallback: reason, why: "live-only" });
/** A call that cannot be answered as given — said here, nobody is asked. */
const invalid = (message: string): ToolText => text([message], true);
const INVERTED = "date_from is after date_to — swap them.";
/** The deepest page of a search with words (the mirror's MAX_OFFSET). */
const RANKED_MAX_OFFSET = 2000;
const INVERTED_PUBLISHED = "published_from is after published_to — swap them.";

/** Unset = what the schema's default leaves: nothing, false, [] or the given default. */
function isSet(value: unknown, fallback?: unknown): boolean {
  if (value === undefined || value === null || value === false || value === "") return false;
  if (Array.isArray(value) && value.length === 0) return false;
  return value !== fallback;
}

/** The first parameter the mirror cannot honour, as the fallback reason; null = all fine. */
function unsupported(args: Args, handled: readonly string[], defaults: Record<string, unknown> = {}): string | null {
  for (const [key, value] of Object.entries(args)) {
    if (handled.includes(key)) continue;
    if (isSet(value, defaults[key])) return `the Dawmain database does not hold the data of the "${key}" filter yet`;
  }
  return null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Characters of the passage a hit line carries. */
const BRIEF_CHARS = 220;

/** A marked word as the comparison sees it: the same stem in two cases counts once. */
function termKey(word: string): string {
  return word.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().slice(0, 5);
}

/**
 * The hit's passage in one line: the stretch of the mirror's excerpt that
 * holds the most DIFFERENT query words (the first such stretch on a tie). A
 * hit line used to say which decision it is and nothing of what it says, so
 * telling a relevant hit from a stray one meant opening it (15–45k
 * characters). Cutting around the first marked word showed whatever came
 * first — "všech «bytem» XY" from the parties' addresses while the passage on
 * «výpověď» z «nájmu» «bytu» sat further on in the same excerpt. Cut at word
 * boundaries. Pure — exported for the tests.
 */
export function briefExcerpt(hit: Pick<MirrorHit, "excerpt" | "highlights">, max = BRIEF_CHARS): string {
  const marked = markedExcerpt(hit);
  if (marked.length <= max) return marked;
  const marks = [...marked.matchAll(/«([^»]*)»/g)].map((m) => ({ at: m.index, end: m.index + m[0].length, key: termKey(m[1]) }));
  const lead = Math.floor(max / 4);
  let best = Math.max(0, (marks[0]?.at ?? 0) - lead);
  let bestScore = 0;
  for (const mark of marks) {
    const from = Math.max(0, mark.at - lead);
    const score = new Set(marks.filter((m) => m.at >= from && m.end <= from + max).map((m) => m.key)).size;
    if (score > bestScore) {
      bestScore = score;
      best = from;
    }
  }
  let start = best;
  if (start > 0) start = marked.indexOf(" ", start) + 1 || start;
  let end = Math.min(marked.length, start + max);
  if (end < marked.length) end = Math.max(marked.lastIndexOf(" ", end), start + Math.floor(max / 2));
  return `${start > 0 ? "…" : ""}${marked.slice(start, end).trim()}${end < marked.length ? "…" : ""}`;
}

/**
 * The court, where the tag and the spisová značka do not already say it: the
 * lane's own court goes without saying ("[NS] … — Nejvyšší soud" told nothing,
 * forty characters a hit), a rozšířený senát, a krajský soud in the NSS index
 * and every obecný soud are named. Pure — exported for the tests.
 */
export function courtLabel(hit: { source: MirrorCourt; court: string | null; caseNumber?: string | null }): string | null {
  const court = hit.court?.trim();
  // The velký senát of the Nejvyšší soud sits under 31 (civil and commercial) and 15 T… (criminal):
  // its decisions bind the other senáty, and in a list nothing else told them from an ordinary one.
  if (hit.source === "ns" && (!court || /^Nejvyšší soud\b/i.test(court)) && isNsGrandChamber(hit.caseNumber)) return "velký senát";
  if (!court) return null;
  if (hit.source === "ns" && /^Nejvyšší soud\b/i.test(court)) return null;
  if (hit.source === "us") return null;
  if (hit.source === "nss" && /^Nejvyšší správní soud/i.test(court)) {
    return /rozšířen|RS NSS/i.test(court) ? "rozšířený senát" : null;
  }
  return court;
}

/** "31 Cdo 2273/2022", "31 ICdo 36/2020", "15 Tdo 832/2016" — a značka of the velký senát of the Nejvyšší soud. Pure. */
export function isNsGrandChamber(caseNumber: string | null | undefined): boolean {
  return /^\s*(?:31\s*[A-Za-zČč]{2,5}|15\s*T[a-z]{1,3})\s+\d+\/\d{2,4}/u.test(caseNumber ?? "");
}

/** "1 str." / "~3 str." — the pages the whole text takes (the pager breaks between paragraphs, hence ~). Pure. */
export function sizeNote(chars: number | null | undefined): string | null {
  if (typeof chars !== "number" || !(chars > 0)) return null;
  const pages = Math.ceil(chars / DOC_PAGE_CHARS);
  return pages <= 1 ? "1 str." : `~${pages} str.`;
}

/**
 * "zrušeno" / "vyhověno, zamítnuto" — how a hit came out, for the list. A dovolání rejected and a judgment
 * set aside look alike in a hit list (both "usnesení" or "rozsudek" of one day), and which it is decides
 * whether the decision is worth a reading. "jine" (procedural, or nothing the rules read) is left out:
 * it would stand on every eighth NS hit and say nothing. Pure — exported for the tests.
 */
export function outcomeNote(codes: string[] | null | undefined): string | null {
  const told = (codes ?? []).filter((code) => code !== "jine");
  return told.length ? outcomeNames(told) : null;
}

/** " · zrušeno · ~2 str. · cit. 37×" — what the mirror knows of a decision beside the match; "" from an API that predates it. */
function factsNote(hit: { chars?: number | null; citedBy?: number; outcome?: string[] | null }): string {
  const parts = [outcomeNote(hit.outcome), sizeNote(hit.chars), typeof hit.citedBy === "number" && hit.citedBy > 0 ? `cit. ${hit.citedBy}×` : null].filter(Boolean);
  return parts.length ? ` · ${parts.join(" · ")}` : "";
}

/**
 * One hit, with the link that opens the decision under it; `brief` adds its
 * passage (the hits without a read_top preview below the list). The links
 * were dropped once to save a quarter of the list's characters, on the
 * reasoning that a decision is cited only after the *_get_* call that returns
 * its link — but an answer also names decisions it only met in a list
 * (unread ones, a preview that settled the question), and those then came
 * without links (12/2026).
 */
function hitLine(hit: MirrorHit, index: number, withSource: boolean, brief = false): string {
  const facts = [hit.form ? (FORM[hit.form] ?? hit.form) : null, hit.date].filter(Boolean).join(", ");
  const tag = withSource ? `[${hit.source.toUpperCase()}] ` : "";
  const court = courtLabel(hit);
  const passage = brief && hit.excerpt ? `\n   ${hit.inDissent ? "(odlišné stanovisko) " : ""}${briefExcerpt(hit)}` : "";
  return `${index + 1}. ${tag}${hit.caseNumber ?? "?"}${hit.category ? ` [${hit.category}]` : ""}${facts ? ` (${facts})` : ""}${court ? ` — ${court}` : ""}${factsNote(hit)} → ${readCall(hit.source, hit.id)}${hit.url ? `\n   ${hit.url}` : ""}${passage}`;
}

function previewLines(hits: MirrorHit[], readTop: number, withSource: boolean): string[] {
  const shown = hits.slice(0, readTop).filter((hit) => hit.excerpt);
  if (!shown.length) return [];
  return [
    "",
    ...shown.map(
      (hit) =>
        `── ${withSource ? `[${hit.source.toUpperCase()}] ` : ""}${hit.caseNumber ?? hit.id}${hit.inDissent ? " (in an odlišné stanovisko)" : ""}\n${markedExcerpt(hit)}`,
    ),
  ];
}

/** What a variant found: its hits, whether any decision held ALL its words ("or" = none did), and whether its quoted words were required as a phrase. */
interface VariantCount {
  hits: number;
  anyWord: boolean;
  phrase: boolean;
}

/**
 * What the reader is told when a variant put words in quotation marks. The
 * mirror says itself that it required them as a phrase (`phrase` of its
 * answer), so nothing is claimed for an API that still read them as words.
 * An empty list is then the answer: the reader has to know it was not
 * widened to the separate words, or it tries the same phrase again.
 */
const PHRASE_NOTE =
  "Words in quotation marks were searched as a phrase — side by side, in that order, in any inflection — with the query's other words beside it; nothing was loosened to the separate words.";
const PHRASE_EMPTY =
  'No decision in the mirror holds the "phrase" in quotation marks (its words side by side, in that order, in any inflection) with the query\'s other words — the search was NOT loosened to the separate words. Drop the quotation marks to search the words anywhere in the text, or try another wording of the phrase.';
const NO_HITS = "No hits in the mirror — broaden the query or add variants.";

function askedPhrase(perVariant: Array<VariantCount | null>): boolean {
  return perVariant.some((v) => v?.phrase);
}

/** "5 · 5 any-word · ✗" — per variant, in the order searched. */
function perVariantNote(perVariant: Array<VariantCount | null>): string {
  return perVariant.map((v) => (v === null ? "✗" : `${v.hits}${v.anyWord && v.hits ? " any-word" : ""}`)).join(" · ");
}

/**
 * The line that says what the count is worth. The mirror returns the best
 * `limit` and no total, so a full list means "at least"; and when no decision
 * holds every word of a variant the mirror ranks by how many it holds — hits
 * that share one common word with the question. The reader has to know, or it
 * reads fifteen strays as the case law.
 */
function countNote(shown: number, limit: number, perVariant: Array<VariantCount | null>, byDate = false): string {
  const answered = perVariant.filter((v): v is VariantCount => v !== null);
  // `byDate` (us_search without sort: "relevance"): the mirror took the NEWEST matches, not the best —
  // "the best 20" over such a list sent readers to a recent usnesení as the leading decision (12/2026).
  const full = byDate
    ? shown >= limit
      ? `the newest ${shown} of the decisions that match — by date, NOT by relevance (sort: "relevance" puts the best match first; there may be more — narrow rather than page)`
      : `${shown}${shown > 1 ? ', newest first (sort: "relevance" ranks them)' : ""}`
    : shown >= limit
      ? `the best ${shown} (there may be more — narrow rather than page)`
      : `${shown}`;
  const allAnyWord = shown > 0 && answered.length > 0 && answered.every((v) => v.anyWord || !v.hits);
  return `${full}${allAnyWord ? " ⚠ no decision holds ALL the words — these hold SOME; use fewer, more distinctive words or a \"phrase\"" : ""}`;
}

/**
 * A query no court could be asked either: its operators do not parse (an
 * unclosed bracket, a NOT with nothing to find). The mirror says what is wrong;
 * that goes back to the caller as the answer — sent on to the live court, the
 * NS box guessed at the expression and answered something the reader never
 * asked (measured 11/2026: `nájem AND (výpověď` → "≥1000 matches").
 */
export class QuerySyntaxError extends Error {}
const UNREADABLE = "the query could not be read: ";

/** The mirror's reason when it refused the query's own syntax, else null. */
function syntaxReason(error: unknown): string | null {
  return error instanceof MirrorRefusal && error.status === 400 && error.reason.startsWith(UNREADABLE) ? error.reason.slice(UNREADABLE.length) : null;
}

function syntaxAnswer(error: QuerySyntaxError): ToolText {
  return text(
    [
      `The query could not be read — ${error.message}.`,
      'Operators are AND, OR, NOT, NEAR, SENTENCE, PARAGRAPH in capitals, brackets in pairs, a prefix as word* (three letters or more), a "phrase" in quotation marks; NOT needs something to find beside it. Correct the expression and call again.',
    ],
    true,
  );
}

/** Every variant searched, merged round-robin (as the live tools do). */
async function searchVariants(
  variants: string[],
  base: Omit<MirrorSearchParams, "q">,
): Promise<{ hits: MirrorHit[]; failures: string[]; perVariant: Array<VariantCount | null>; total?: number }> {
  const runs = variants.length ? variants : [undefined];
  const settled = await Promise.allSettled(runs.map((q) => searchMirror({ ...base, ...(q ? { q } : {}) })));
  const lists: MirrorHit[][] = [];
  const failures: string[] = [];
  const perVariant: Array<VariantCount | null> = [];
  let total: number | undefined;
  settled.forEach((result, i) => {
    if (result.status === "fulfilled") {
      if (typeof result.value.total === "number") total = result.value.total;
      lists.push(result.value.hits);
      perVariant.push({ hits: result.value.hits.length, anyWord: result.value.channel === "or", phrase: result.value.phrase === true });
    } else {
      perVariant.push(null);
      const reason = result.reason instanceof SourceError ? result.reason.message : String(result.reason);
      failures.push(runs[i] ? `variant "${runs[i]}": ${reason}` : reason);
    }
  });
  if (!lists.length) {
    // Nothing answered, and at least one variant because its expression does not parse: that is the
    // reader's to correct, not a reason to ask the court.
    const unreadable = settled.flatMap((result, i) => {
      const reason = result.status === "rejected" ? syntaxReason(result.reason) : null;
      return reason ? [`${runs.length > 1 ? `variant "${runs[i]}": ` : ""}${reason}`] : [];
    });
    if (unreadable.length) throw new QuerySyntaxError(unreadable.join("; "));
    throw new Error(failures.join("; ") || "the mirror did not answer");
  }
  return { hits: interleave(lists, (hit) => `${hit.source}:${hit.id}`), failures, perVariant, ...(total !== undefined ? { total } : {}) };
}

// ── decisions citing one provision ──────────────────────────────────────────

/** Characters of the text around the citation that a provision hit carries. */
const PROVISION_BRIEF_CHARS = 260;

function provisionLine(hit: MirrorProvisionHit, index: number, withSource: boolean): string {
  const facts = [hit.form ? (FORM[hit.form] ?? hit.form) : null, hit.date].filter(Boolean).join(", ");
  const tag = withSource ? `[${hit.source.toUpperCase()}] ` : "";
  const court = courtLabel(hit);
  const names = hit.mentions > 1 ? ` · names the provision ${hit.mentions}×` : "";
  const excerpt = hit.excerpt.length > PROVISION_BRIEF_CHARS ? `${hit.excerpt.slice(0, hit.excerpt.lastIndexOf(" ", PROVISION_BRIEF_CHARS))}…` : hit.excerpt;
  return `${index + 1}. ${tag}${hit.caseNumber ?? "?"}${hit.category ? ` [${hit.category}]` : ""}${facts ? ` (${facts})` : ""}${court ? ` — ${court}` : ""}${factsNote(hit)}${names} → ${readCall(hit.source, hit.id)}${hit.url ? `\n   ${hit.url}` : ""}${excerpt ? `\n   …${excerpt}` : ""}`;
}

/** What the mirror is asked for: an act id with a provision, or a whole citation it reads itself. */
export type ProvisionRequest = { act: string; provision: string } | { cite: string };

const ARTICLE_WORD = /^\s*(?:článku|článek|čl\.?|article|art\.?)\s*/i;
/** Acts divided into články, by how the caller names them. */
const ARTICLE_ACT = /nařízení|směrnic|rozhodnutí|smlouv|úmluv|listin|ústav|charter|gdpr|s?feu|\bseu\b|eúlp|brusel|řím/i;
const EU_KIND = /(nařízení|směrnic\p{L}*|rozhodnutí)/iu;

/**
 * How one provision of one act is put to the mirror — the index holds Czech
 * acts (zak:89/2012), international treaties (sm:…) and EU law (CELEX; the
 * treaties and the Charter by name), and decisions cite all of them.
 *
 *  - číslo/rok of the Sbírka ("89/2012", "sm:12/2005") and a CELEX number
 *    ("32016R0679") are ids: sent as act + provision.
 *  - anything else — "GDPR", "SFEU", "Listina EU", "Úmluva", "o. z.",
 *    "nařízení (EU) 2016/679", "směrnice 2004/48/ES" — is a citation the
 *    mirror reads with its own parser and registry of names: sent as cite.
 *
 * "2016/1148" is NOT číslo/rok: read as act 2016 of the year 1148 it found
 * nothing, without a word. An EU number since 2015 written without "(EU)" gets
 * it ("nařízení 2016/679" → "nařízení (EU) 2016/679" — the parser reads only
 * the official form); with no kind named, the act cannot be told (regulations
 * and directives share one numbering) and the call is refused with the forms
 * that work. A provision without § / čl. takes the mark its act uses.
 * Returns the refusal as a string. Pure — exported for the tests.
 */
export function provisionRequest(actRaw: string, provisionRaw: string): ProvisionRequest | string {
  const act = actRaw.trim().replace(/\s+/g, " ");
  const bare = provisionRaw.trim().replace(/\s+/g, " ");
  const marked = /^\s*§/.test(bare) ? bare : ARTICLE_WORD.test(bare) ? bare.replace(ARTICLE_WORD, "čl. ") : null;
  const withMark = (article: boolean) => marked ?? `${article ? "čl." : "§"} ${bare}`;

  const celex = /^(?:eu:)?([0-9]{5}[A-Z]{1,2}(?:[0-9]{4}|\/TXT))$/i.exec(act);
  if (celex) return { act: `eu:${celex[1].toUpperCase()}`, provision: withMark(true) };
  const sbirka = /^(zak:|sm:)?(\d{1,4})\/(\d{4})(?:\s*Sb\.(?:\s*m\.\s*s\.)?)?$/i.exec(act);
  if (sbirka) {
    const year = Number(sbirka[3]);
    if (year >= 1918 && year <= 2100) {
      const prefix = (sbirka[1] ?? (/m\.\s*s\./i.test(act) ? "sm:" : "")).toLowerCase();
      return { act: `${prefix}${Number(sbirka[2])}/${sbirka[3]}`, provision: withMark(prefix === "sm:") };
    }
  }
  const euNumber = /\b((?:19|20)\d{2})\/(\d{1,4})\b/.exec(act);
  if (euNumber && !EU_KIND.test(act)) {
    return `"${act}" does not say which act it is. Pass the Sbírka number as číslo/rok ("89/2012"), or an EU act with its kind or CELEX number: "nařízení (EU) 2016/679", "směrnice 2004/48/ES", "32016R0679" — or a name the courts use: "GDPR", "SFEU", "Listina EU", "Úmluva".`;
  }
  // Since 2015 EU acts are numbered "(EU) rok/číslo"; the parser reads the official form only.
  const official =
    euNumber && Number(euNumber[1]) >= 2015 && !/\((?:EU|ES|EHS|Euratom)[^)]*\)/i.test(act) && !/\/(?:EU|ES|EHS)\b/i.test(act)
      ? act.replace(EU_KIND, "$1 (EU)")
      : act;
  return { cite: `${withMark(ARTICLE_ACT.test(act))} ${official}` };
}

/**
 * One court's decisions citing a provision — the most cited first where the
 * mirror can order them so; when that query runs out of time (a provision
 * cited by thousands), newest first. Any other refusal is the caller's.
 */
async function provisionLane(
  court: MirrorCourt,
  base: ProvisionRequest & { from?: string; to?: string; limit: number; offset?: number },
  sort: "cited" | "newest",
): Promise<MirrorProvisionResult> {
  try {
    return await mirrorProvisions({ ...base, sources: [court], sort });
  } catch (error) {
    if (sort === "cited" && error instanceof MirrorRefusal && error.status === 504) {
      return mirrorProvisions({ ...base, sources: [court], sort: "newest" });
    }
    throw error;
  }
}

function orderNote(result: MirrorProvisionResult, asked: "cited" | "newest"): string {
  if (result.sortedBy === "cited") return "most cited first";
  return asked === "cited" && result.total > result.hits.length ? "newest first (too many to order by citations — narrow with dates)" : "newest first";
}

/** The provision as it was asked for, with the act's id as the mirror resolved it — the reader sees which act was searched. */
function provisionName(request: ProvisionRequest, resolved?: MirrorProvisionResult): string {
  const asked = "cite" in request ? request.cite : `${request.provision} of ${request.act}`;
  const id = resolved?.act && "cite" in request ? ` (${resolved.act.replace(/^zak:/, "").replace(/^eu:/, "CELEX ")})` : "";
  return `${asked}${id}`;
}

const PROVISION_FORMS =
  'applies_act takes the Sbírka number ("89/2012"), a CELEX number ("32016R0679"), or the act as the courts cite it ("nařízení (EU) 2016/679", "směrnice 2004/48/ES", "GDPR", "SFEU", "Listina EU", "Úmluva", "o. z."); applies_provision "§ 2291", "§ 2291 odst. 2" or "čl. 6 odst. 1".';

/** applies_act + applies_provision on caselaw_search: the top courts' decisions citing that provision, court by court. */
async function caselawByProvision(args: Args, act: string | undefined, provision: string | undefined): Promise<MirrorAnswer> {
  if (!act || !provision) {
    return text(
      [
        `applies_act and applies_provision go together — one provision of one act. ${PROVISION_FORMS}`,
      ],
      true,
    );
  }
  const from = str(args.date_from);
  const to = str(args.date_to);
  const inverted = dateRangeError(from, to);
  if (inverted) return text([inverted], true);
  const request = provisionRequest(act, provision);
  if (typeof request === "string") return text([request], true);
  const requested = Array.isArray(args.sources) && args.sources.length ? (args.sources as string[]) : null;
  const lanes = CASELAW_LANES.filter((lane) => (requested ? requested.includes(lane) : true));
  if (!lanes.length) return text(["applies_act / applies_provision search the Czech courts (nss, ns, us) — also for EU law, as those courts cite it; the CJEU's own case law is searched with sdeu_search."], true);
  const limit = Math.min(10, Math.max(1, num(args.per_source_limit, 5)));
  const settled = await Promise.all(
    lanes.map(async (lane) => {
      try {
        return { lane, ok: true as const, result: await provisionLane(lane, { ...request, from, to, limit }, "cited") };
      } catch (error) {
        return { lane, ok: false as const, error };
      }
    }),
  );
  // A provision the mirror cannot read is the same refusal from every lane: say it once, as an input error.
  const refusal = settled.find((lane) => !lane.ok && lane.error instanceof MirrorRefusal && lane.error.status === 400);
  if (refusal && !refusal.ok) return text([`${(refusal.error as MirrorRefusal).message} ${PROVISION_FORMS}`], true);
  if (settled.every((lane) => !lane.ok)) {
    return text(
      [
        `The mirror did not answer (${settled.map((lane) => (lane.ok ? "" : lane.error instanceof Error ? lane.error.message : String(lane.error))).join("; ")}).`,
        `Meanwhile: put the provision into the query as a phrase (query: '"§ 2291" …'), or use nss_search / justice_search with their own applies_act.`,
      ],
      true,
    );
  }
  const statusLines = settled.map((lane) => {
    if (!lane.ok) return `✗ ${lane.lane.toUpperCase()}: ${lane.error instanceof Error ? lane.error.message : String(lane.error)}`;
    const scope = lane.lane === "nss" ? " — the NSS index, krajské soudy included" : "";
    return `✓ ${lane.lane.toUpperCase()}: ${lane.result.total} decision${lane.result.total === 1 ? "" : "s"} cite it — ${orderNote(lane.result, "cited")}${scope}`;
  });
  const items: MirrorProvisionHit[] = [];
  for (let rank = 0; rank < limit; rank++) {
    for (const lane of settled) if (lane.ok && lane.result.hits[rank]) items.push(lane.result.hits[rank]);
  }
  return text([
    MIRROR_NOTE,
    `Decisions citing ${provisionName(request, settled.find((lane) => lane.ok)?.result)}${from || to ? ` (decided ${from ?? "…"} – ${to ?? "…"})` : ""}:`,
    ...statusLines,
    // The CJEU is not in the index of cited provisions: say so rather than leave its lane out unmentioned.
    ...((requested ? requested.includes("sdeu") : args.include_eu === true)
      ? ["– SDEU: not searched by provision — the CJEU's own case law: sdeu_search with the words of the provision."]
      : []),
    "",
    ...(items.length ? items.map((hit, i) => provisionLine(hit, i, true)) : ["No mirrored decision of these courts cites it — check the act and the provision, or search the provision as a phrase in the query."]),
    ...(items.length ? ["", HIT_LEGEND] : []),
  ]);
}

// ── caselaw_search ──────────────────────────────────────────────────────────

const CASELAW_LANES: MirrorCourt[] = ["nss", "ns", "us"];

/** The text of a live tool's answer, or null when it failed or carried none. */
function liveText(result: Record<string, unknown> | null): string | null {
  if (!result || result.isError) return null;
  const parts = Array.isArray(result.content) ? (result.content as Array<{ type?: string; text?: string }>) : [];
  const joined = parts.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n").trim();
  return joined || null;
}

async function caselawSearch(args: Args, live?: LiveCall): Promise<MirrorAnswer> {
  const act = str(args.applies_act);
  const provision = str(args.applies_provision);
  const variants = uniqueQueries(str(args.query), args.queries as string[] | undefined);
  // The provision alone: each court's decisions citing it, the most cited first. With words beside
  // it, it is a filter of the search — the words are looked for among the decisions citing it.
  if ((act || provision) && !variants.length) return caselawByProvision(args, act, provision);
  let applies: Partial<MirrorSearchParams> = {};
  if (act || provision) {
    if (!act || !provision) return text([`applies_act and applies_provision go together — one provision of one act. ${PROVISION_FORMS}`], true);
    const request = provisionRequest(act, provision);
    if (typeof request === "string") return text([request], true);
    applies = request;
  }
  if (!variants.length) return invalid("caselaw_search needs a query (or applies_act with applies_provision) — to list decisions by date, judge or outcome use ns_search, nss_search, us_search.");
  const from = str(args.date_from);
  const to = str(args.date_to);
  if (dateRangeError(from, to)) return invalid(INVERTED);
  const requested = Array.isArray(args.sources) && args.sources.length ? (args.sources as string[]) : null;
  const wantsEu = requested ? requested.includes("sdeu") : args.include_eu === true;
  // The CJEU is not mirrored: a call that is about it alone goes live whole.
  const lanes = CASELAW_LANES.filter((lane) => (requested ? requested.includes(lane) : true));
  if (!lanes.length) return liveOnly("the CJEU is not in the Dawmain database");
  const limit = Math.min(10, Math.max(1, num(args.per_source_limit, 5)));
  const readTop = Math.min(3, Math.max(0, num(args.read_top, 0)));
  // The CJEU is not mirrored: its lane is asked of the court itself, alongside the mirror's lanes, so
  // include_eu still means one call (it used to answer "search it with sdeu_search" — a round of its own).
  const cjeu = wantsEu && live ? live({ ...args, sources: ["sdeu"], include_eu: true }).catch(() => null) : null;

  const settled = await Promise.all(
    lanes.map(async (lane) => {
      try {
        const run = await searchVariants(variants, {
          sources: [lane],
          from,
          to,
          regional: lane === "nss" && args.include_regional === true,
          limit,
          ...applies,
        });
        return { lane, ok: true as const, ...run, hits: run.hits.slice(0, limit) };
      } catch (error) {
        return { lane, ok: false as const, error: error instanceof Error ? error.message : String(error), syntax: error instanceof QuerySyntaxError ? error : undefined };
      }
    }),
  );
  // The same expression failed to parse in every lane: one answer saying what is wrong with it.
  const unreadable = settled.find((lane) => !lane.ok && lane.syntax);
  if (unreadable && !unreadable.ok && unreadable.syntax && settled.every((lane) => !lane.ok)) return syntaxAnswer(unreadable.syntax);
  if (settled.every((lane) => !lane.ok)) {
    return outage(settled.map((lane) => (lane.ok ? "" : lane.error)).join("; "));
  }
  const statusLines = settled.map((lane) => {
    if (!lane.ok) return `✗ ${lane.lane.toUpperCase()}: ${lane.error} — retry with ${lane.lane}_search`;
    const per = variants.length > 1 ? ` (per variant: ${perVariantNote(lane.perVariant)})` : "";
    const scope = lane.lane === "nss" ? (args.include_regional === true ? " — NSS + krajské soudy" : " — NSS only") : "";
    return `✓ ${lane.lane.toUpperCase()}: ${countNote(lane.hits.length, limit, lane.perVariant)}${per}${scope}${lane.failures.length ? ` ⚠ ${lane.failures.join("; ")}` : ""}`;
  });
  const items: MirrorHit[] = [];
  for (let rank = 0; rank < limit; rank++) {
    for (const lane of settled) if (lane.ok && lane.hits[rank]) items.push(lane.hits[rank]);
  }
  const cjeuText = cjeu ? liveText(await cjeu) : null;
  const quotedPhrase = settled.some((lane) => lane.ok && askedPhrase(lane.perVariant));
  return text([
    MIRROR_NOTE,
    `Variants searched in parallel: ${variants.map((v) => `"${v}"`).join(", ")}${act && provision ? ` — among the decisions citing ${"cite" in applies ? applies.cite : `${applies.provision} of ${applies.act}`}` : ""}`,
    ...statusLines,
    ...(items.length && quotedPhrase ? [PHRASE_NOTE] : []),
    ...(wantsEu && !cjeuText ? ["– SDEU: did not answer just now — search it with sdeu_search."] : []),
    "",
    ...(items.length ? items.map((hit, i) => hitLine(hit, i, true, i >= readTop)) : [quotedPhrase ? PHRASE_EMPTY : NO_HITS]),
    ...previewLines(items, readTop, true),
    ...(items.length ? ["", HIT_LEGEND] : []),
    ...(cjeuText ? ["", "── SDEU — answered live by the court (its own numbering; read with sdeu_get_document):", cjeuText] : []),
  ]);
}

// ── per-court search tools ──────────────────────────────────────────────────

/** One page of a court's list: its size, the hits before it, and the call that asks for the next. */
interface PageSpec {
  limit: number;
  offset: number;
  next: (shown: number) => string;
}

interface CourtSearchSpec {
  court: MirrorCourt;
  /**
   * Parameters the mirror answers. Anything else that is set sends the call to
   * the live court — only for what the mirror holds no data for at all (the
   * NALUS číselník fields: populární název, napadený akt, napadený orgán).
   */
  handled: readonly string[];
  defaults: Record<string, unknown>;
  /** Mirror parameters from the call; a string = fall back with that reason; a ToolText = the answer (an input error). */
  extra?: (args: Args) => Partial<MirrorSearchParams> | string | ToolText;
  page: (args: Args) => PageSpec;
}

const COMMON = ["query", "queries", "case_number", "date_from", "date_to", "published_from", "published_to", "read_top", "limit", "judge", "judge_role", "outcome"];

/** Who decided and how it came out (./decided.ts) as the mirror takes them; a ToolText = an input error. */
function decidedFilters(args: Args): Partial<MirrorSearchParams> | ToolText {
  const judge = str(args.judge);
  const judgeRole = str(args.judge_role) as MirrorSearchParams["judgeRole"] | undefined;
  if (judgeRole && !judge) return text(["judge_role needs judge — a surname or a full name ('Šimíček', 'Vojtěch Šimíček')."], true);
  const outcomes = Array.isArray(args.outcome) ? (args.outcome as unknown[]).filter((value): value is string => typeof value === "string" && value !== "") : [];
  return { ...(judge ? { judge } : {}), ...(judge && judgeRole ? { judgeRole } : {}), ...(outcomes.length ? { outcomes } : {}) };
}

const NS_CATEGORIES = /^[A-E]$/;
const NS_TYPES: Record<string, string> = { rozsudek: "rozsudek", usnesení: "usneseni", stanovisko: "stanovisko" };
const US_TYPES: Record<string, string> = { nález: "nalez", usnesení: "usneseni", stanovisko: "stanovisko" };
/** justice.cz document types as the mirror stores the form (a trestní příkaz is among "jiné"). */
const JUSTICE_TYPES: Record<string, string> = { JUDGEMENT: "rozsudek", RESOLUTION: "usneseni", ORDER_T: "jine" };
const NSS_COURTS: Record<string, MirrorSearchParams["courtClass"]> = { nss: "nss", "rozsireny-senat": "rozsireny", krajske: "krajske", karne: "karne" };
const JUSTICE_MATCH: Record<string, MirrorSearchParams["match"]> = { all_words: "all", any_word: "any", phrase: "phrase" };

/**
 * The CELEX id of an EU act from the number the courts write: "2016/679",
 * "1049/2001" (a regulation before 2015 is number/year), "2004/48/ES". The
 * four-digit part that can be a year of the Communities is the year; when
 * both can (2015/2283), the first is — the form in use since 2015 and the
 * only one directives ever had. null = not a number of that shape. Pure —
 * exported for the tests.
 */
export function euCelex(kind: "R" | "L", value: string): string | null {
  const m = /^\s*(\d{1,4})\s*\/\s*(\d{1,4})\b/.exec(value);
  if (!m) return null;
  const isYear = (n: string): boolean => n.length === 4 && Number(n) >= 1958 && Number(n) <= 2100;
  // "95/46": acts of the last century carry a two-digit year first.
  const short = m[1].length === 2 && Number(m[1]) >= 58 ? `19${m[1]}` : null;
  const [year, number] = isYear(m[1]) ? [m[1], m[2]] : isYear(m[2]) ? [m[2], m[1]] : short ? [short, m[2]] : [null, null];
  if (!year || !number) return null;
  return `3${year}${kind}${number.padStart(4, "0")}`;
}

/**
 * "17(2)(a)" → "17 odst. 2 písm. a)" — the compact form nss_search takes for a
 * provision; anything else as it is, its whitespace collapsed. Pure — exported for the tests.
 */
export function expandCompactProvision(value: string): string {
  const input = parseInput(value);
  const m = /^(\d+[a-z]?) ?(?:\((\d+)\))? ?(?:\(([a-z]{1,2})\))?$/i.exec(input);
  if (!m || (!m[2] && !m[3])) return input;
  return `${m[1]}${m[2] ? ` odst. ${m[2]}` : ""}${m[3] ? ` písm. ${m[3]})` : ""}`;
}

/** The provision with the mark its act uses, when the caller gave none. */
function markedProvision(value: string, article: boolean): string {
  const text = expandCompactProvision(value);
  if (/^\s*§/.test(text)) return text;
  if (ARTICLE_WORD.test(text)) return text.replace(ARTICLE_WORD, "čl. ");
  return `${article ? "čl." : "§"} ${text}`;
}

/**
 * nss_search's applies_* filters as the mirror's cited-provision filter. The
 * NSS form names the applied act by its kind (a Sb. act, a treaty, an EU
 * regulation or directive); the mirror indexes every act a decision cites
 * under one id. A treaty is in the Sbírka mezinárodních smluv since 2000 and
 * in the Sbírka zákonů before (the Úmluva: 209/1992 Sb.).
 */
function nssApplies(args: Args): Partial<MirrorSearchParams> | string {
  const given = (["applies_act", "applies_treaty", "applies_eu_regulation", "applies_eu_directive"] as const).filter((key) => str(args[key]));
  const provision = str(args.applies_provision);
  if (!given.length) return provision ? "applies_provision without an applies_* act" : {};
  if (given.length > 1) return "several applies_* filters at once";
  const key = given[0];
  const value = str(args[key]) as string;
  let act: string | null;
  if (key === "applies_eu_regulation") act = euCelex("R", value);
  else if (key === "applies_eu_directive") act = euCelex("L", value);
  else {
    const m = /^\s*(\d{1,4})\s*\/\s*(\d{4})\b/.exec(value);
    act = m ? `${key === "applies_treaty" && Number(m[2]) >= 2000 ? "sm:" : ""}${Number(m[1])}/${m[2]}` : null;
  }
  if (!act) return `Could not read ${key}: "${value}" — give it as číslo/rok ('106/1999') or, for EU law, as '2016/679'.`;
  return { act, ...(provision ? { provision: markedProvision(provision, key !== "applies_act") } : {}) };
}

const COURT_SEARCH: Record<string, CourtSearchSpec> = {
  ns_search: {
    court: "ns",
    handled: [...COMMON, "offset", "category", "type", "court"],
    defaults: {},
    page: (args) => {
      const limit = Math.min(50, Math.max(1, num(args.limit, 20)));
      const offset = Math.max(0, num(args.offset, 0));
      return { limit, offset, next: (shown) => `offset: ${offset + shown}` };
    },
    extra: (args) => {
      const category = str(args.category)?.toUpperCase();
      if (category && !NS_CATEGORIES.test(category)) return "unknown NS category";
      const type = str(args.type);
      if (type && !NS_TYPES[type]) return `unknown type ${type}`;
      const court = str(args.court);
      return {
        ...(category ? { categories: [category] } : {}),
        ...(type ? { type: NS_TYPES[type] } : {}),
        ...(court ? { court } : {}),
      };
    },
  },
  nss_search: {
    court: "nss",
    // `area` (oblast úpravy) is not here yet: the mirror reads it from the court's own metadata, which it
    // holds for 86 % of the NSS decisions only (11/2026: those fetched before the column existed lack it,
    // though the raw pages are stored). Until that is rebuilt a search by area would silently miss the rest.
    handled: [...COMMON, "page", "court", "registry", "applies_act", "applies_treaty", "applies_eu_regulation", "applies_eu_directive", "applies_provision"],
    defaults: {},
    page: (args) => {
      const page = Math.max(1, num(args.page, 1));
      return { limit: 20, offset: (page - 1) * 20, next: () => `page: ${page + 1}` };
    },
    extra: (args) => {
      const court = str(args.court);
      if (court && !NSS_COURTS[court]) return `unknown court ${court}`;
      const applies = nssApplies(args);
      if (typeof applies === "string") return applies;
      const registry = str(args.registry);
      return {
        // A class of the NSS index is asked for by name; without one the search is the NSS itself.
        ...(court ? { courtClass: NSS_COURTS[court], regional: true } : {}),
        ...(registry ? { registry } : {}),
        ...applies,
      };
    },
  },
  us_search: {
    court: "us",
    // `only_published` is not here yet: whether a decision is in a Sbírka stands in NALUS's citation line,
    // which gains its SbNU reference only when the volume comes out, months or years after the decision.
    // The mirror reads the line when it stores the decision (and `mirror us-rows` when run), so it would
    // leave out what was published since.
    handled: [...COMMON, "page", "sort", "types", "ecli", "include_dissents"],
    defaults: {},
    page: (args) => {
      const page = Math.max(0, num(args.page, 0));
      return { limit: 20, offset: page * 20, next: () => `page: ${page + 1}` };
    },
    extra: (args) => {
      const types = Array.isArray(args.types) ? (args.types as string[]) : [];
      const unknown = types.find((type) => !US_TYPES[type]);
      if (unknown) return `unknown type ${unknown}`;
      const ecli = str(args.ecli);
      return {
        sort: args.sort === "relevance" ? ("relevance" as const) : ("newest" as const),
        ...(types.length ? { types: types.map((type) => US_TYPES[type]) } : {}),
        // An ECLI names one decision, like its spisová značka.
        ...(ecli ? { ownCase: ecli } : {}),
        // include_dissents: the mirror's text of a decision holds its odlišná stanoviska, and a hit
        // found in one says so — there is nothing to switch on.
      };
    },
  },
  justice_search: {
    court: "justice",
    handled: [...COMMON, "page", "sort", "court_codes", "match", "types", "applies_act", "applies_section"],
    defaults: {},
    page: (args) => {
      const limit = Math.min(50, Math.max(1, num(args.limit, 20)));
      const page = Math.max(0, num(args.page, 0));
      return { limit, offset: page * limit, next: () => `page: ${page + 1}` };
    },
    extra: (args) => {
      let courtCodes: string[];
      try {
        // An unknown code answers with the whole list, as live: the mirror would find nothing for it.
        courtCodes = [...new Set((Array.isArray(args.court_codes) ? (args.court_codes as unknown[]) : []).map((code) => justiceCourtCode(String(code))))];
      } catch (error) {
        if (!(error instanceof SourceError)) throw error;
        const { content, isError } = toToolError(error);
        return { content, isError };
      }
      const types = Array.isArray(args.types) ? (args.types as string[]) : [];
      const unknown = types.find((type) => !JUSTICE_TYPES[type]);
      if (unknown) return `unknown type ${unknown}`;
      const match = str(args.match);
      if (match && !JUSTICE_MATCH[match]) return `unknown match ${match}`;
      const act = str(args.applies_act);
      const section = str(args.applies_section);
      if (section && !act) return text(["applies_section needs applies_act (číslo/rok, e.g. '89/2012')."], true);
      let applies: Partial<MirrorSearchParams> = {};
      if (act && section) {
        const request = provisionRequest(act, section);
        if (typeof request === "string") return text([request], true);
        applies = request;
      } else if (act) {
        applies = { act };
      }
      return {
        // With words the list is by relevance; without, newest first — by the day of publication
        // (the live tool's default) or of the decision.
        sort: str(args.query) || (Array.isArray(args.queries) && args.queries.length) ? ("relevance" as const) : ("newest" as const),
        newestBy: args.sort === "decided" ? ("decided" as const) : ("published" as const),
        ...(courtCodes.length ? { courtCodes } : {}),
        ...(types.length ? { types: [...new Set(types.map((type) => JUSTICE_TYPES[type]))] } : {}),
        ...(match && JUSTICE_MATCH[match] !== "all" ? { match: JUSTICE_MATCH[match] } : {}),
        ...applies,
      };
    },
  },
};

/**
 * case_number (or an ÚS ecli) = THAT decision: the mirror's own_case filter
 * matches the značka as the decision's own (decision_key — the same keys
 * /v1/by-case reads), never the decisions citing it, so alone it lists the
 * decisions carrying it with their links and výrok. A značka the mirror does
 * not hold goes to the court: a decision of the last day is there first, and
 * any other is a gap of the sync.
 */
async function courtSearch(name: string, args: Args): Promise<MirrorAnswer> {
  const spec = COURT_SEARCH[name];
  const refused = unsupported(args, spec.handled, spec.defaults);
  if (refused) return liveOnly(refused);
  const variants = uniqueQueries(str(args.query), args.queries as string[] | undefined);
  const given = str(args.case_number);
  // "23 Cdo", "23", "Cdo": the senát's or rejstřík's decisions, a listing — not one značka.
  const prefix = given ? parseCaseNumberPrefix(given) : null;
  const caseNumber = prefix ? undefined : given;
  const own = spec.extra?.(args) ?? {};
  if (typeof own === "string") return invalid(own);
  if ("content" in own) return own;
  const decided = decidedFilters(args);
  if ("content" in decided) return decided;
  const extra: Partial<MirrorSearchParams> = {
    ...own,
    ...decided,
    ...(prefix?.senate ? { senate: prefix.senate } : {}),
    // The Nejvyšší soud writes its registries without diacritics ("29 NSCR 25/2011"), lawyers with
    // ("29 NSČR"): asked as written by a lawyer, the list of a senát's decisions came back empty.
    ...(prefix?.registry ? { registry: spec.court === "ns" ? prefix.registry.normalize("NFD").replace(/[\u0300-\u036f]/g, "") : prefix.registry } : {}),
  };
  const from = str(args.date_from);
  const to = str(args.date_to);
  if (dateRangeError(from, to)) return invalid(INVERTED);
  const publishedFrom = str(args.published_from);
  const publishedTo = str(args.published_to);
  if (dateRangeError(publishedFrom, publishedTo, "published")) return invalid(INVERTED_PUBLISHED);
  const page = spec.page(args);
  // Words rank the hits: past the first RANKED_MAX_OFFSET a search is narrowed, not walked. A listing pages to its end.
  if (variants.length && page.offset > RANKED_MAX_OFFSET)
    return invalid(`A search with words pages through its first ${RANKED_MAX_OFFSET} hits — narrow it (dates, court, judge, outcome, a closer query) instead of paging deeper. Without words, the list by date pages to its end.`);
  const { sort: _sort, newestBy: _newestBy, ownCase: extraCase, ...filters } = extra;
  const ownCase = caseNumber ?? extraCase;
  const filtered = Boolean(from || to || publishedFrom || publishedTo || Object.keys(filters).length);
  // Nothing to search for and nothing to filter by: the live tool says what a call needs.
  if (!variants.length && !ownCase && !filtered) return invalid(`${name} needs a query, a case_number or a filter (dates, judge, outcome …).`);
  let run;
  try {
    run = await searchVariants(variants, {
      sources: [spec.court],
      from,
      to,
      ...(publishedFrom ? { publishedFrom } : {}),
      ...(publishedTo ? { publishedTo } : {}),
      limit: page.limit,
      ...(page.offset ? { offset: page.offset } : {}),
      ...extra,
      ...(ownCase ? { ownCase } : {}),
    });
  } catch (error) {
    if (error instanceof QuerySyntaxError) return syntaxAnswer(error);
    return outage(error);
  }
  const hits = run.hits.slice(0, page.limit);
  // Nothing under a značka: if the mirror holds no decision carrying it at all (not just none passing
  // the other filters), the court is asked — a decision of the last day, or one the sync missed.
  if (ownCase && !hits.length && page.offset === 0) {
    let held = !filtered && !variants.length ? 0 : -1;
    if (held < 0) {
      try {
        held = (await mirrorDecisionsByCase(ownCase, [spec.court])).length;
      } catch (error) {
        return outage(error);
      }
    }
    if (!held) return missing(`the Dawmain database holds no ${spec.court.toUpperCase()} decision with the spisová značka "${ownCase}"`);
  }
  const readTop = Math.min(3, Math.max(0, num(args.read_top, 0)));
  const first = page.offset + 1;
  const last = page.offset + hits.length;
  // Without words the mirror lists what passes the filters and counts it; with words it returns the best.
  const listing = !variants.length && typeof run.total === "number";
  const head = listing
    ? `${spec.court.toUpperCase()}: ${run.total} decision${run.total === 1 ? "" : "s"}, newest first${_newestBy === "published" ? " by the day of publication" : ""}${hits.length ? ` — ${first}–${last}` : ""}`
    : `${spec.court.toUpperCase()}: ${countNote(hits.length, page.limit, run.perVariant, _sort === "newest")}${page.offset ? ` — hits ${first}–${last}` : ""}${
        variants.length > 1 ? ` (per variant: ${perVariantNote(run.perVariant)})` : ""
      }`;
  const more = listing ? last < (run.total as number) : hits.length >= page.limit;
  const quotedPhrase = askedPhrase(run.perVariant);
  return text([
    MIRROR_NOTE,
    `${head}${run.failures.length ? ` ⚠ ${run.failures.join("; ")}` : ""}`,
    ...(hits.length && quotedPhrase ? [PHRASE_NOTE] : []),
    "",
    ...(hits.length
      ? hits.map((hit, i) => hitLine(hit, page.offset + i, false, i >= readTop || listing))
      : [page.offset ? "No further hits — the list ends before this page." : listing ? "No decision in the mirror passes these filters." : quotedPhrase ? PHRASE_EMPTY : NO_HITS]),
    ...previewLines(hits, listing ? 0 : readTop, false),
    ...(more && hits.length ? [`More: ${page.next(hits.length)} (same arguments).`] : []),
    ...(hits.length ? ["", HIT_LEGEND] : []),
  ]);
}

// ── *_get_decision ──────────────────────────────────────────────────────────

/** Characters of the právní věta an outline carries (the whole of it comes with page 1). */
const OUTLINE_SENTENCE_CHARS = 600;

const COURT_NAMES: Array<[MirrorCourt, string]> = [
  ["us", "ÚS"],
  ["ns", "NS"],
  ["nss", "NSS"],
  ["justice", "obecné soudy"],
];

/** "ÚS 1, NS 4, obecné soudy 32" — who cites a decision, the courts that bind first. Pure. */
export function citedByCourts(bySource: Partial<Record<MirrorCourt, number>>): string {
  return COURT_NAMES.filter(([court]) => bySource[court])
    .map(([court, label]) => `${label} ${bySource[court]}`)
    .join(", ");
}

/**
 * Who cites the decision, in its header: whether the Ústavní soud or a velký
 * senát took it up is asked of every decision an answer rests on, and used to
 * cost a caselaw_citations call each. Pure — exported for the tests.
 */
const CONTESTED_KIND: Record<string, string> = {
  rozsudek: "rozsudek",
  usneseni: "usnesení",
  nalez: "nález",
  prikaz: "příkaz",
  rozkaz: "rozkaz",
  rozhodnuti: "rozhodnutí",
};
const REVIEWS: Record<string, string> = { prezkum: "Napadené rozhodnutí", oprava: "Opravuje", doplneni: "Doplňuje", predchozi: "Soud prvního stupně" };
const REVIEWED: Record<string, string> = { prezkum: "Přezkoumáno", oprava: "Opraveno", doplneni: "Doplněno", predchozi: "Vyšší instance" };
/** Lines per direction: an ústavní stížnost names a handful of decisions, a much-corrected judgment as many usnesení. */
const INSTANCES_SHOWN = 8;

/**
 * The chain of instances as header lines: below, what the decision reviews (with the call that reads it where the
 * mirror holds it); above, who reviewed it and how that ended. Pure — exported for the tests.
 */
export function instanceLines(instances: MirrorInstances): string[] {
  const lines: string[] = [];
  for (const c of instances.contested.slice(0, INSTANCES_SHOWN)) {
    const what = [c.kind ? (CONTESTED_KIND[c.kind] ?? c.kind) : null, c.court, c.date, `${c.relation === "predchozi" && !c.date ? "sp. zn." : "č. j."} ${c.reference}`].filter(Boolean).join(", ");
    const held = c.decisions[0];
    lines.push(`${REVIEWS[c.relation] ?? REVIEWS.prezkum}: ${what}${held ? ` → ${readCall(held.source, held.id)}` : " (v zrcadle není)"}`);
  }
  if (instances.contested.length > INSTANCES_SHOWN) lines.push(`… a dalších ${instances.contested.length - INSTANCES_SHOWN} napadených rozhodnutí`);
  for (const r of instances.reviewedBy.slice(0, INSTANCES_SHOWN)) {
    const facts = [r.form ? (FORM[r.form] ?? r.form) : null, r.date].filter(Boolean).join(", ");
    const court = courtLabel(r);
    const outcome = r.relation === "prezkum" && r.outcome?.length ? `, výsledek: ${outcomeNames(r.outcome)}` : "";
    lines.push(
      `${REVIEWED[r.relation] ?? REVIEWED.prezkum}: [${r.source.toUpperCase()}] ${r.caseNumber ?? "?"}${facts ? ` (${facts})` : ""}${court ? ` — ${court}` : ""}${outcome} → ${readCall(r.source, r.id)}`,
    );
  }
  if (instances.reviewedBy.length > INSTANCES_SHOWN) lines.push(`… a dalších ${instances.reviewedBy.length - INSTANCES_SHOWN} rozhodnutí, která je přezkoumala`);
  return lines;
}

export function citedByLine(citedBy: MirrorCitedBySummary, court: MirrorCourt, id: string): string {
  if (!citedBy.total) return "Citováno: žádné rozhodnutí v zrcadle je necituje.";
  const top = citedBy.top ? `; of them ${citedBy.top} stanovisko / plénum ÚS / velký senát NS / rozšířený senát NSS` : "";
  // Not the court taking the decision up: the mirror leaves these out of `top` (src/mirror/api/citations.ts DISSENT_ONLY).
  const dissent = citedBy.dissentOnly ? `; ${citedBy.dissentOnly} of the ${citedBy.total} only in an odlišné stanovisko` : "";
  return `Citováno: ${citedBy.total}× (${citedByCourts(citedBy.bySource)}${top}${dissent}) → caselaw_citations source: ${court}, id: ${id}`;
}

/**
 * The decision a spisová značka names, for a read by `case_number`: its id
 * when one decision of that court carries it, the list to choose from when
 * several do (a case with more decisions), null when the mirror holds none.
 * Looking a značka up used to be a call of its own before every read
 * (`ns_search {case_number}` → id → read: six extra calls in three of five
 * test researches, 11/2026).
 */
export async function resolveCaseNumber(court: MirrorCourt, caseNumber: string): Promise<{ id: string } | ToolText | null> {
  const found = await mirrorDecisionsByCase(caseNumber, [court]);
  if (!found.length) return null;
  if (found.length === 1) return { id: found[0].id };
  return text([
    MIRROR_NOTE,
    `${found.length} ${court.toUpperCase()} decisions carry the spisová značka "${caseNumber}" — read the one you mean by its id:`,
    "",
    ...found.map((d, i) => {
      const facts = [d.form ? (FORM[d.form] ?? d.form) : null, d.date].filter(Boolean).join(", ");
      const named = courtLabel({ source: court, court: d.court, caseNumber: d.caseNumber ?? caseNumber });
      return `${i + 1}. ${d.caseNumber ?? caseNumber}${facts ? ` (${facts})` : ""}${named ? ` — ${named}` : ""}${factsNote(d)} → ${readCall(court, d.id)}`;
    }),
  ]);
}

async function getDecision(args: Args): Promise<MirrorAnswer> {
  const court = MIRROR_COURTS.find((c) => c === args.source);
  let id = str(args.id);
  // An unknown court or nothing naming the decision: the live tool says what is wrong with the call.
  if (!court) return invalid("source must be ns, nss, us or justice.");
  const caseNumber = str(args.case_number);
  // "23 Cdo" names a senát's decisions, not one to read: the court would not find it either.
  if (!id && caseNumber && parseCaseNumberPrefix(caseNumber))
    return text([`"${caseNumber}" is only a part of a spisová značka — it names many decisions, not one. List them newest first with ${court}_search {case_number: "${caseNumber}"} (with date_from or a query beside it), then read one by its id.`], true);
  if (!id && caseNumber) {
    let resolved;
    try {
      resolved = await resolveCaseNumber(court, caseNumber);
    } catch (error) {
      return outage(error);
    }
    if (!resolved) return missing(`the Dawmain database holds no ${court.toUpperCase()} decision with the spisová značka "${caseNumber}"`);
    if ("content" in resolved) return resolved;
    id = resolved.id;
  }
  if (!id) return invalid("Name the decision: id (from a search hit) or case_number.");
  // An ÚS decision named by ECLI: the mirror keys ÚS by sz and knows each decision's ECLI.
  if (court === "us" && /^ECLI:/i.test(id)) {
    let resolved;
    try {
      resolved = await resolveCaseNumber(court, id);
    } catch (error) {
      return outage(error);
    }
    if (!resolved) return missing(`the Dawmain database holds no ÚS decision with the ECLI ${id}`);
    if ("content" in resolved) return resolved;
    id = resolved.id;
  }
  let decision;
  try {
    decision = await getMirrorDecision(court, id);
    // NS UNIDs are hex: the mirror keeps the court's spelling, a model may not.
    if (!decision && court === "ns") {
      const other = id === id.toUpperCase() ? id.toLowerCase() : id.toUpperCase();
      decision = await getMirrorDecision(court, other);
    }
  } catch (error) {
    return outage(error);
  }
  if (!decision) return missing("the Dawmain database does not hold this decision (yet)");
  if (!decision.text) return missing("the Dawmain database has no text of this decision");
  const find = str(args.find);
  const asked = Math.max(1, num(args.page, 1));
  const paragraphs = str(args.paragraphs);
  const outline = args.outline === true;
  const sentence = decision.legalSentence?.trim() || null;
  const paged = readDecision(
    decision.text,
    {
      page: asked,
      find,
      paragraphs,
      outline,
      // The právní věta stands in the header of page 1 and counts into that page's limit.
      headChars: sentence?.length ?? 0,
    },
    // The parts as the mirror stores them: for the obecné soudy the court's own, which the text does not show.
    decision.structure,
  );
  // A page past the end is not the last page again: the reader has it already.
  if (!find && !paragraphs && !outline && "total_pages" in paged && asked > (paged.total_pages as number))
    return invalid(`This decision has ${paged.total_pages} page${paged.total_pages === 1 ? "" : "s"} only — page ${asked} does not exist; page ${paged.total_pages} is its end.`);
  // For NS with 'find', the link opens the document scrolled to the term, as
  // the live tool's does (./ns.ts) — only when the term is there.
  const link = court === "ns" && find && paged.matches ? withHighlight(decision.url, [find]) : decision.url;
  const gone = decision.goneAt ? `⚠ The court no longer publishes this decision (since ${decision.goneAt.slice(0, 10)}).` : null;
  // The whole header once — with page 1 of a plain read, the rule the live ÚS tool has (./nalus.ts,
  // firstRead). It came with every call: a find, one bod or the outline of a nález carried its právní
  // věta again each time (ÚS up to 19 500 characters, NS 28 600; bod 20 of III. ÚS 808/22 is 290
  // characters and its answer was 3 900 — 12/2026). The server keeps no memory of a conversation, so
  // the rule goes by the kind of call, and every short header says how the whole one is asked for.
  if (asked !== 1 || find || paragraphs || outline) {
    const mark = decision.caseNumbers.length ? decision.caseNumbers.join("; ") : decision.caseNumber;
    const facts = [decision.court, decision.date].filter(Boolean).join(", ");
    // Cut between words where there is a space to cut at.
    const space = sentence ? sentence.lastIndexOf(" ", OUTLINE_SENTENCE_CHARS) : -1;
    const cut = sentence && sentence.length > OUTLINE_SENTENCE_CHARS ? sentence.slice(0, space > 0 ? space : OUTLINE_SENTENCE_CHARS) : null;
    const brief = [
      `${mark ? `Spisová značka: ${mark} — ` : ""}${facts ? `${facts} — ` : ""}${citeLink(link, link !== decision.url)}`,
      // The outline is for screening: the start of the holding belongs to it, the whole of it to page 1.
      outline && sentence ? `Právní věta${cut ? ` (first ${cut.length} of ${sentence.length} characters — whole in the header of page: 1)` : ""}: ${cut ? `${cut}…` : sentence}` : null,
      gone,
      `(Short header. The full one — soudci, výsledek, instance, ${sentence && !outline ? "právní věta, " : ""}who cites it — comes with page: 1 alone, without find, paragraphs or outline.)`,
    ].filter(Boolean);
    return text([MIRROR_NOTE, ...(brief as string[]), "", `${paged.text}${continuationHint(paged)}`]);
  }
  const meta = [
    decision.caseNumbers.length ? `Spisová značka: ${decision.caseNumbers.join("; ")}` : decision.caseNumber ? `Spisová značka: ${decision.caseNumber}` : null,
    // Right under the značka it belongs on, not below a long právní věta.
    citeLink(link, link !== decision.url),
    decision.court ? `Soud: ${decision.court}` : null,
    decision.judges?.length ? `Soudci: ${judgesLine(decision.judges)}` : null,
    decision.date ? `Datum rozhodnutí: ${decision.date}` : null,
    decision.form ? `Druh: ${FORM[decision.form] ?? decision.form}` : null,
    decision.outcome?.codes.length ? `Výsledek: ${outcomeLine(decision.outcome)}` : null,
    ...(decision.instances ? instanceLines(decision.instances) : []),
    decision.category ? `Kategorie: ${decision.category}` : null,
    decision.ecli ? `ECLI: ${decision.ecli}` : null,
    decision.published ? `Zveřejněno: ${decision.published}` : null,
    sentence ? `Právní věta: ${sentence}` : null,
    decision.citedBy ? citedByLine(decision.citedBy, court, decision.id) : null,
    gone,
  ].filter(Boolean);
  return text([MIRROR_NOTE, ...(meta as string[]), "", `${paged.text}${continuationHint(paged)}`]);
}

// ── the routing table ───────────────────────────────────────────────────────

export const MIRROR_TOOLS: Record<string, (args: Args, live?: LiveCall) => Promise<MirrorAnswer>> = {
  caselaw_search: caselawSearch,
  ...Object.fromEntries(Object.keys(COURT_SEARCH).map((name) => [name, (args: Args) => courtSearch(name, args)])),
  caselaw_get_decision: getDecision,
};
