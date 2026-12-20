import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { READ_ONLY, assertDateRange, isoDate, rangeContinuationHint, toolFailure } from "./shared";
import {
  NOT_FOUND_HINT,
  actNamed,
  buildStaleUrl,
  futureVersions,
  getAct,
  getActExtent,
  getActOverview,
  getActText,
  getHistory,
  getSection,
  getSectionContext,
  notFoundIn,
  parseSectionLabel,
  resolveVersionForRead,
  searchActs,
  sectionSegment,
  type ActVersion,
  type EsbirkaContext,
  type GroupHeading,
  type SectionContext,
  type SectionLabel,
  type SectionPlace,
  type SectionResult,
} from "@/src/sources/esbirka";
import {
  contextClause,
  contextLines,
  elsewhereNote,
  groupedContextLines,
  implementingLines,
  originLegend,
  repealLine,
  sameProvision,
  wordingOriginSuffix,
  type ContextOptions,
} from "./esbirka-context";
import { DOC_PAGE_CHARS, charPage, snippet } from "@/src/sources/shared/text";
import { SourceError } from "@/src/sources/shared/errors";
import { todayIso } from "@/src/sources/slovlex-base";

/** MCP tools over the e-Sbírka client. Thin: schema → client call → shaping. */

const actIdentity = {
  year: z.number().int().min(1918).max(2100).describe("Year of the act, e.g. 2012 for 89/2012 Sb."),
  number: z.number().int().min(1).describe("Number of the act, e.g. 89 for 89/2012 Sb."),
  collection: z
    .string()
    // Interpolated into a SPARQL IRI downstream — letters only, no delimiters.
    .regex(/^[a-z]{2,4}$/, "Collection code is 2–4 lowercase letters, e.g. 'sb'")
    .default("sb")
    .describe("Collection code: 'sb' (Sbírka zákonů, default), 'sm' (mezinárodní smlouvy), …"),
};

const fail = toolFailure("e-Sbírka");

/** The `date` that reads the act as announced in the Sbírka, before any amendment. */
const ANNOUNCED_DATE = "0000-00-00";

/** Sections one esbirka_get_text call reads at most. */
export const MAX_SECTIONS = 10;

/**
 * `section` as the labels to read: one ("§ 2291"), a list ("2288, 2291",
 * "čl. 10; čl. 36") or a range of §§ ("§ 2288-2291"). Neighbouring
 * provisions are read together — a definition and its exceptions, a rule and
 * the §§ it refers to — and one § per call made each of them a round trip
 * with its own header and future-version warning. A range or a list wider
 * than MAX_SECTIONS is refused: past that the act is read by page. Pure.
 */
export function expandSections(section: string): string[] {
  const out: string[] = [];
  for (const part of section.split(/[,;]/).map((p) => p.trim()).filter(Boolean)) {
    const range = /^(?:§+\s*)?(\d{1,5})\s*[-–]\s*(?:§\s*)?(\d{1,5})$/u.exec(part);
    if (!range) {
      out.push(part);
      continue;
    }
    const [from, to] = [Number(range[1]), Number(range[2])];
    if (to < from || to - from >= MAX_SECTIONS) {
      throw new SourceError(
        "e-Sbírka",
        "INPUT_INVALID",
        `"${part}" is not a range of at most ${MAX_SECTIONS} sections.`,
        `Pass a shorter range ('§ ${from}-${from + MAX_SECTIONS - 1}'), or omit 'section' and read the act page by page.`,
      );
    }
    for (let n = from; n <= to; n++) out.push(`§ ${n}`);
  }
  const unique = [...new Set(out)];
  if (unique.length > MAX_SECTIONS) {
    throw new SourceError("e-Sbírka", "INPUT_INVALID", `${unique.length} sections in one call — at most ${MAX_SECTIONS}.`, "Split the list, or omit 'section' and read the act page by page.");
  }
  return unique;
}

/**
 * The labels to read once the lettered §§ are known: after § N come its
 * "Na", "Nb" … when § N+1 was asked for too (a range, or a list naming both),
 * unless the call names them itself. `between` are the ones added. Pure.
 */
export function withLetteredBetween(labels: string[], letteredOf: (label: string) => string[]): { ordered: string[]; between: string[] } {
  const plain = (label: string) => label.replace(/^§\s*/u, "").trim().toLowerCase();
  const asked = new Set(labels.map(plain));
  const ordered: string[] = [];
  const between: string[] = [];
  for (const label of labels) {
    ordered.push(label);
    const value = plain(label);
    if (!/^[0-9]+$/.test(value) || !asked.has(String(Number(value) + 1))) continue;
    for (const extra of letteredOf(label)) {
      if (asked.has(extra.toLowerCase())) continue;
      ordered.push(`§ ${extra}`);
      between.push(`§ ${extra}`);
    }
  }
  return { ordered, between };
}

/** "in force 2026-01-01 – 2026-12-31 (AKTUALNI)" — which wording a quotation is. */
/** Up to this many text pages a model is told to read the act whole when the question is its scope. */
const READ_WHOLE_MAX_PAGES = 2;

const GOVERNED_ELSEWHERE = "the common provisions that close its část / hlava / díl, definitions, exceptions";

/**
 * "It sits in část 2, hlava 4 „ZNALECKÝ POSUDEK“ (§ 39 – § 61). The group
 * heading nearest above it: „Odevzdání bytu“ (it stands over § 2242)." The
 * group heading is said by where it stands, not by what it covers: e-Sbírka
 * does not say where a group of §§ ends. Pure.
 */
export function placeSentence(place: SectionPlace | null | undefined, group?: GroupHeading | null): string {
  const span = place?.first && place.last ? (place.first === place.last ? ` (${place.first} alone)` : ` (${place.first} – ${place.last})`) : "";
  const where = place ? ` It sits in ${place.path}${place.heading ? ` „${place.heading}“` : ""}${span}.` : "";
  return `${where}${group ? ` The group heading nearest above it: „${group.heading}“ (it stands over ${group.over}).` : ""}`;
}

/**
 * The text a section read answers with: the section, and what stands around
 * it in the act. A SHORT act (one text page) follows whole, so that the
 * provisions governing the section from elsewhere — § 61 of vyhláška
 * 503/2020 for its § 44 — are in front of the reader without asking; whether
 * to ask was the step that got skipped. A longer act says where the section
 * sits and how long the act is. `shown` names what was read ("§ 44").
 * Never fails the read: fragment page 0 is cached by the section scan, and
 * when it cannot be had the answer says the rest was not read.
 */
export async function withActAround(
  staleUrl: string,
  shown: string,
  sectionText: string,
  place?: SectionPlace | null,
  footnotes?: string[] | null,
  group?: GroupHeading | null,
): Promise<{ body: string; whole: boolean; actChars?: number }> {
  // The footnotes the provisions refer to stand at the act's end — with the
  // whole act they are in it already; otherwise they follow the provisions.
  const quoted = `${sectionText}${footnoteBlock(footnotes)}`;
  const isAre = shown.startsWith("these ") ? "are" : "is";
  let extent: Awaited<ReturnType<typeof getActExtent>>;
  try {
    extent = await getActExtent(staleUrl);
  } catch {
    return {
      body: `${quoted}\n\n— Only ${shown} ${isAre} quoted; the rest of the act could not be read now. Provisions elsewhere in it can govern ${shown} — ${GOVERNED_ELSEWHERE}. —`,
      whole: false,
    };
  }
  if (extent.whole !== null) {
    const chars = extent.whole.length;
    const all = `the whole act follows — it is short (${chars.toLocaleString("en-US")} characters), nothing of this version is left out. Provisions elsewhere in it can govern ${shown}: ${GOVERNED_ELSEWHERE}. Check them before you conclude who or what ${shown} applies to. Do not call again for another provision of this act.`;
    // The section first, for the reader who wanted only it — unless that
    // would repeat a third of the act or more, or push the answer past a page.
    const repeat = sectionText.length * 3 <= chars && sectionText.length + chars <= DOC_PAGE_CHARS;
    return {
      body: repeat ? `${sectionText}\n\n— WHOLE ACT: ${all} —\n\n${extent.whole}` : `— WHOLE ACT, ${shown} within it: ${all} —\n\n${extent.whole}`,
      whole: true,
      actChars: chars,
    };
  }
  const where = placeSentence(place, group);
  const ends =
    place?.first && place.last && place.first !== place.last
      ? ` When the question is who or what ${shown} applies to, read at least where that ${place.unit.split(" ")[0]} opens and closes (${place.first}, ${place.last}).`
      : "";
  if (extent.chars !== null && extent.textPages !== null) {
    const size = `The whole act has ${extent.chars.toLocaleString("en-US")} characters (${extent.textPages} text pages; omit 'section' to read it)`;
    const advice =
      extent.textPages <= READ_WHOLE_MAX_PAGES
        ? `: when the question is who or what ${shown} applies to, read it whole.`
        : `.${ends}`;
    return {
      body: `${quoted}\n\n— Only ${shown} ${isAre} quoted.${where} Provisions elsewhere in the act can govern ${isAre === "are" ? "them" : "it"} — ${GOVERNED_ELSEWHERE}. ${size}${advice} —`,
      whole: false,
      actChars: extent.chars,
    };
  }
  return {
    body: `${quoted}\n\n— Only ${shown} ${isAre} quoted, of a long act.${where} Provisions elsewhere in the act can govern ${isAre === "are" ? "them" : "it"} — ${GOVERNED_ELSEWHERE}.${ends} —`,
    whole: false,
  };
}

/** "Poznámky pod čarou:" with the footnotes a provision refers to — or the word that they could not be read. Pure. */
export function footnoteBlock(footnotes: string[] | null | undefined): string {
  if (footnotes === null) return "\n\n(The footnotes these provisions refer to could not be read now — they stand at the end of the act.)";
  if (!footnotes?.length) return "";
  return `\n\nPoznámky pod čarou:\n${footnotes.join("\n")}`;
}

/**
 * A read without a date asks for the law of today. When the act is repealed,
 * or not in force yet, the version line alone ("MINULE") is easy to read past
 * — measured on § 409 of the obchodní zákoník.
 *
 * Two labels were false (audit 12/2026). An act e-Sbírka holds only as
 * promulgated (type VYHLASENE: 15 545 acts, every international treaty among
 * them) was told "not in force yet" — the Convention, 209/1992 Sb. — though
 * only ten of them take effect in the future: the type says which wording it
 * is, the act's own effectiveness (actEffectiveFrom) says whether it is law.
 * And a read by a date before that effectiveness (§ 2235 of the Civil Code on
 * 2013-06-30) got no warning at all. Where e-Sbírka gives no effectiveness,
 * nothing is said about it. `today` is the day in Prague. Pure.
 */
export function notInForceNote(version: ActVersion | null, date: string | undefined, today: string = todayIso()): string | null {
  if (!version) return null;
  // e-Sbírka gives the day of a repeal in advance (54 acts in 12/2026, most to 2027-01-01): until that day the act is law.
  const repealComing = version.repealed && version.repealed.slice(0, 10) > today ? repealLine(version.repealed, version.repealedBy, today, version.actEffectiveFrom) : null;
  if (version.repealed && !repealComing) {
    const by = version.repealedBy ? ` (by ${version.repealedBy})` : "";
    return `⚠ This act is REPEALED${by} — no longer law since ${version.repealed}. The text below is ${date ? `its wording on ${date}` : "its last wording"}; cite it only for facts governed by it.`;
  }
  const rest = notYetOrPastNote(version, date, today);
  return [rest, repealComing].filter(Boolean).join("\n") || null;
}

/** notInForceNote for an act that is not repealed today. Pure. */
function notYetOrPastNote(version: ActVersion, date: string | undefined, today: string): string | null {
  const effective = version.actEffectiveFrom;
  if (effective && (date ?? today) < effective) {
    if (!date) return `⚠ This act is not in force yet (effective ${effective}). The text below is its published wording.`;
    // "Promulgated" is said only of a day the act was out on: e-Sbírka may answer a date before the promulgation with the wording as announced.
    const out = version.announced ?? version.from;
    const promulgated = out !== undefined && out <= date;
    return `⚠ On ${date} this act was ${promulgated ? "promulgated but " : ""}NOT yet effective: it ${effective > today ? "takes" : "took"} effect on ${effective}. The text below is ${promulgated ? "the promulgated wording of that time" : "its promulgated wording"}, not law in effect on ${date}.`;
  }
  if (version.type === "VYHLASENE") {
    const since = effective ? ` (the act has been effective since ${effective})` : " (e-Sbírka gives no effectiveness date with it)";
    return `ℹ This is the act's wording AS PROMULGATED${since}: e-Sbírka holds no consolidated wording of it, so later changes, if any, are not worked into the text below.`;
  }
  if (date) return null;
  if (version.type === "MINULE" && version.to) return `⚠ This act is NOT in force today: its last version ended ${version.to}. The text below is that last version.`;
  if (version.type === "BUDOUCI") return `⚠ This act is not in force yet${version.from ? ` (effective ${version.from})` : ""}. The text below is its published wording.`;
  return null;
}

/** The structured side of withActAround. */
function actAroundFields(around: Awaited<ReturnType<typeof withActAround>> | null): { whole_act?: boolean; act_chars?: number } {
  if (!around) return {};
  return { ...(around.whole ? { whole_act: true } : {}), ...(around.actChars !== undefined ? { act_chars: around.actChars } : {}) };
}

/**
 * The version line of a read: its span and e-Sbírka's type. A version's span
 * starts on the day of promulgation, so it is "in force" only from the act's
 * effectiveness on: the as-announced wording and a wording that ended before
 * the act took effect (MINULE_NEUCINNE — the Civil Code 2012-03-22 –
 * 2013-12-31) were labelled "in force" too (audit 12/2026). Pure.
 */
export function versionLabel(version: ActVersion | null): string | null {
  if (!version?.from && !version?.type) return null;
  const effective = version.actEffectiveFrom;
  const range = version.from ? `${version.from}${version.to ? ` – ${version.to}` : " – (open)"}` : "";
  let span = range ? `in force ${range}` : "";
  if (version.type === "VYHLASENE") {
    // The day of promulgation where the detail gives it: the as-announced span starts on another day for a few acts.
    const promulgated = version.announced ?? version.from;
    span = [promulgated ? `promulgated ${promulgated}` : "as promulgated", effective ? `effective from ${effective}` : ""].filter(Boolean).join(", ");
  } else if (range && (version.type === "MINULE_NEUCINNE" || (effective && version.to && version.to < effective))) {
    span = `promulgated, not yet effective ${range}${effective ? `; effective from ${effective}` : ""}`;
  }
  return [span, version.type ? `(${version.type})` : ""].filter(Boolean).join(" ");
}

/**
 * The versions a reader of TODAY's wording must hear about: published,
 * not yet in force. Only for the current version — a historical wording is
 * superseded by definition. Best-effort: a failing history costs the note,
 * never the text.
 */
async function pendingVersions(
  version: ActVersion | null,
  collection: string,
  year: number,
  number: number,
): Promise<string[]> {
  if (version?.type !== "AKTUALNI") return [];
  const future = await futureVersions(collection, year, number).catch(() => []);
  return version.from ? future.filter((date) => date > version.from!) : future;
}

function futureNote(future: string[]): string | null {
  if (!future.length) return null;
  return `⚠ A future version of this act is already published and takes effect ${future.join(", ")} — this wording may change then; to read it, call again with date: "${future[0]}".`;
}

/** How long the comparison with the future version may hold an answer back. */
const FUTURE_COMPARE_MS = 6_000;

interface FutureDiff {
  /** The future version compared with: the last one published. */
  date: string;
  changed: string[];
  same: string[];
}

/**
 * Whether the sections just read differ in the future version already
 * published. "A future version takes effect 2027-01-01 — this wording may
 * change" stood over every § of the Civil Code, and a research then read the
 * section a second time with that date to learn it was the same (two of five
 * test researches, 11/2026). Compared with the LAST published version, so a
 * change in any of them shows. Null when the comparison did not finish in
 * time or failed — the general warning is then given instead.
 */
async function compareWithFuture(
  future: string[],
  collection: string,
  year: number,
  number: number,
  read: Array<{ label: string; text: string }>,
): Promise<FutureDiff | null> {
  const date = future.at(-1);
  if (!date || !read.length) return null;
  const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
  const run = (async (): Promise<FutureDiff> => {
    const version = await resolveVersionForRead(collection, year, number, date);
    const differs = await Promise.all(
      read.map(({ label, text }) =>
        getSection(collection, year, number, date, label, { version }).then(
          (then) => squash(then.text) !== squash(text),
          (error: unknown) => {
            // Gone from the future version: repealed or renumbered.
            if (error instanceof SourceError && error.kind === "NOT_FOUND") return true;
            throw error;
          },
        ),
      ),
    );
    return { date, changed: read.filter((_, i) => differs[i]).map((r) => r.label), same: read.filter((_, i) => !differs[i]).map((r) => r.label) };
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), FUTURE_COMPARE_MS);
  });
  try {
    return await Promise.race([run.catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

function futureDiffNote(future: string[], diff: FutureDiff | null): string | null {
  if (!future.length) return null;
  if (!diff) return futureNote(future);
  const published = `A future version of this act is already published (effective ${future.join(", ")})`;
  if (!diff.changed.length) return `${published}: ${diff.same.join(", ")} ${diff.same.length > 1 ? "read" : "reads"} the same in it — no need to read it again with that date.`;
  return (
    `⚠ ${published}: ${diff.changed.join(", ")} ${diff.changed.length > 1 ? "DIFFER" : "DIFFERS"} in it (changed or no longer there) — read the new wording with date: "${diff.date}".` +
    (diff.same.length ? ` ${diff.same.join(", ")} ${diff.same.length > 1 ? "read" : "reads"} the same.` : "")
  );
}

/** "§ 52" / "čl. 10": a provision as the answer names it. Pure. */
function shownLabel(label: SectionLabel): string {
  return label.kind === "paragraph" ? `§ ${label.value}` : `čl. ${label.value}`;
}

/** What the context of one provision is judged against: the day, the wording the copy read, and whether the act is repealed by that day. Pure. */
function contextOptions(context: EsbirkaContext, version: ActVersion | null): ContextOptions {
  const repealed = Boolean(version?.repealed && version.repealed.slice(0, 10) <= context.today);
  return { today: context.today, version: context.version, lastFrom: context.wordings.lastFrom, ...(repealed ? { repealed } : {}) };
}

/** The context's entry for one provision; undefined when the copy did not follow it. Pure. */
function contextOf(context: EsbirkaContext | null, label: SectionLabel | null): SectionContext | undefined {
  if (!context || !label) return undefined;
  const segment = sectionSegment(label);
  return context.sections.find((section) => section.segment === segment);
}

/**
 * A NOT_FOUND of one provision, said as what is the case: the provision was
 * in the act until a day, comes with a later wording, or was never in it
 * (elsewhereNote) — after the message that names the act and the wording
 * looked in. Without the copy's context the error stays as it came. Any
 * other error is returned untouched.
 */
function explainMissing(error: unknown, context: EsbirkaContext | null, label: SectionLabel | null, staleUrl: string, version: ActVersion | null): unknown {
  if (!(error instanceof SourceError) || error.kind !== "NOT_FOUND" || !context || !label) return error;
  const note = elsewhereNote(contextOf(context, label), shownLabel(label), context);
  if (!note) return error;
  const wording = versionLabel(version);
  return new SourceError("e-Sbírka", "NOT_FOUND", `${notFoundIn(shownLabel(label), staleUrl, version)}${wording ? `, the wording ${wording}` : ""}. ${note.message}`, note.hint);
}

export function registerEsbirka(server: McpServer): void {
  server.registerTool(
    "esbirka_search",
    {
      title: "e-Sbírka: search legislation",
      description:
        "FULL-TEXT search of Czech legislation in the official e-Sbírka (Collection of Laws). Modes: all words (default — every word must occur), exact phrase, any word; optional excluded words. Ranked by relevance; an act's common name finds it first ('občanský zákoník' → 89/2012). Returns acts with their staleUrl identifiers (e.g. /sb/2012/89). Use Czech queries without punctuation (e-Sbírka refuses some phrases with 'č.' or 'Sb.'). It finds ACTS, not sections — to read a provision use esbirka_get_text. For a known act number, prefer esbirka_get_act.",
      inputSchema: z.object({
        query: z.string().min(2).describe("Czech full-text query, e.g. 'náhrada škody zaměstnance'."),
        match: z
          .enum(["all_words", "phrase", "any_word"])
          .default("all_words")
          .describe("How the query terms combine: all_words = every word must occur."),
        exclude_words: z.string().optional().describe("Words that must NOT occur."),
        date_from: isoDate
          .optional()
          .describe(
            "e-Sbírka's own 'předmětné datum' filter, from (ISO). Its meaning is undocumented and it does NOT select the acts in force on a date (tested: a single day and an open range both missed the Civil Code) — to read the law as of a date use esbirka_get_text with 'date' instead.",
          ),
        date_to: isoDate.optional().describe("'Předmětné datum' to (ISO) — see date_from."),
        limit: z.number().int().min(1).max(25).default(10).describe("Results per page."),
        offset: z.number().int().min(0).default(0).describe("Result offset for pagination."),
      }),
      outputSchema: z.object({
        total: z.number().int(),
        count: z.number().int(),
        offset: z.number().int(),
        has_more: z.boolean(),
        items: z.array(
          z.object({
            staleUrl: z.string(),
            nazev: z.string(),
            kod: z.string().optional(),
            stav: z.string().optional(),
            datum: z.string().optional(),
            url: z.string(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({ query, match, exclude_words, date_from, date_to, limit, offset }) => {
      try {
        assertDateRange("e-Sbírka", date_from, date_to);
        const result = await searchActs(query, offset, limit, {
          match,
          excludeWords: exclude_words,
          dateFrom: date_from,
          dateTo: date_to,
        });
        const output = {
          total: result.total,
          count: result.items.length,
          offset,
          has_more: offset + result.items.length < result.total,
          items: result.items.map((item) => ({ ...item, url: `https://e-sbirka.gov.cz${item.staleUrl}` })),
        };
        const lines = output.items.map(
          (item, i) =>
            `${offset + i + 1}. ${item.staleUrl} — ${snippet(item.nazev, 160)}${item.stav ? ` [${item.stav}]` : ""}\n   ${item.url}`,
        );
        // A page past the end of a query that DID match must not read as "no
        // match" — that sends the model off to reformulate a working query.
        const text = result.items.length
          ? `Found ${result.total} acts (showing ${offset + 1}–${offset + result.items.length}):\n${lines.join("\n")}`
          : result.total > 0
            ? `No more acts: "${query}" matched ${result.total}, and offset ${offset} is past the last one — use an offset below ${result.total}.`
            : `No acts matched "${query}". Try different Czech terms, fewer words (every word must occur by default), or the act's common name.`;
        return { content: [{ type: "text", text }], structuredContent: output };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "esbirka_get_act",
    {
      title: "e-Sbírka: act metadata & versions",
      description:
        "Metadata of one Czech act: official name, full citation, the citation with all amendments ('ve znění zákona č. …'), ELI, effective dates, and its history of time versions (znění) including published future ones (BUDOUCI). Identify the act by number/year, e.g. 89/2012 Sb. → number 89, year 2012.",
      inputSchema: z.object({
        ...actIdentity,
        date: isoDate.optional().describe("Optional: describe the time version in force on this date."),
      }),
      outputSchema: z.object({
        staleUrl: z.string(),
        nazev: z.string(),
        uplnaCitace: z.string().optional(),
        uplnaCitaceSNovelami: z.string().optional().describe("The citation with every amendment, as e-Sbírka writes it."),
        eli: z.string().optional(),
        datumUcinnostiOd: z.string().optional(),
        datumCasVyhlaseni: z.string().optional(),
        datumUcinnostiZneniOd: z.string().optional(),
        datumUcinnostiZneniDo: z.string().optional(),
        typZneni: z.string().optional(),
        versions: z.array(
          z.object({
            datumUcinnostiOd: z.string().optional(),
            datumUcinnostiDo: z.string().optional(),
            typZneni: z.string().optional(),
            cisloZneni: z.number().optional(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({ year, number, collection, date }) => {
      try {
        const staleUrl = buildStaleUrl(collection, year, number, date);
        // The overview comes from the database's copy alone (the acts that made each wording, the implementing
        // regulations): e-Sbírka's API has no such answer, so without the copy those lines are simply not there.
        const [detail, history, overview] = await Promise.all([
          getAct(staleUrl, true),
          getHistory(buildStaleUrl(collection, year, number)).catch(() => []),
          getActOverview(collection, year, number),
        ]);
        const versions = history.map(({ staleUrl: _ignored, ...rest }) => rest);
        const output = { ...detail, staleUrl: detail.staleUrl || staleUrl, versions };
        const keyOf = (url: string | undefined): string => /\/(\d{4}-\d{2}-\d{2})$/.exec(url ?? "")?.[1] ?? "";
        const versionLine = (v: (typeof versions)[number], key: string): string =>
          `  • od ${v.datumUcinnostiOd ?? "?"}${v.datumUcinnostiDo ? ` do ${v.datumUcinnostiDo}` : ""}${v.typZneni ? ` (${v.typZneni})` : ""}${wordingOriginSuffix(overview?.origins[key])}`;
        const keys = history.slice(0, 30).map((v) => keyOf(v.staleUrl));
        const versionLines = versions.slice(0, 30).map((v, i) => versionLine(v, keys[i]));
        // The wording asked for by 'date', when it is older than the thirty listed: its own line, with the acts that made it.
        const askedKey = date ? keyOf(output.staleUrl) : "";
        const askedAt = askedKey ? history.findIndex((v) => keyOf(v.staleUrl) === askedKey) : -1;
        const askedLine = askedAt >= 30 ? `\n  the wording asked for (date: "${date}"):\n${versionLine(versions[askedAt], askedKey)}` : "";
        const legend = originLegend(overview?.origins, askedLine ? [...keys, askedKey] : keys);
        const text = [
          `${detail.nazev}`,
          repealLine(detail.datumZruseni, detail.rusiciDokument, todayIso(), detail.datumUcinnostiOd),
          detail.uplnaCitace ? `Citace: ${detail.uplnaCitace}` : null,
          detail.uplnaCitaceSNovelami ? `Citace se změnami: ${detail.uplnaCitaceSNovelami}` : null,
          `staleUrl: ${output.staleUrl}`,
          detail.datumUcinnostiOd ? `Účinnost od: ${detail.datumUcinnostiOd}` : null,
          versions.length
            ? `Znění (${versions.length}, newest first):\n${versionLines.join("\n")}${versions.length > 30 ? `\n  … ${versions.length - 30} older versions not listed — pass 'date' for the one in force then` : ""}${askedLine}${legend ? `\n  ${legend}` : ""}`
            : null,
          ...implementingLines(overview?.implementing),
          `Portál: https://e-sbirka.gov.cz${output.staleUrl}`,
          `Text: use esbirka_get_text with the same identifiers${date ? "" : " (add 'date' for a historical version)"}.`,
        ]
          .filter(Boolean)
          .join("\n");
        return { content: [{ type: "text", text }], structuredContent: output };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "esbirka_get_text",
    {
      title: "e-Sbírka: consolidated text",
      description:
        "Consolidated text of a Czech act as of a date — one section (§), several ('§ 2288-2291', '2235, 2291'), one article (čl.), or the whole act page by page (~45k-character pages). Pass 'section' ('§ 1721', '1721', '3a') or an article ('čl. 36' — Ústava, Listina and other acts divided into articles, or 'čl. I' of an amending act); omit it to page through the act. A section of a SHORT act (one text page) comes with the whole act under it, so the provisions that govern it from elsewhere in the act — common provisions of its část/hlava, definitions, exceptions — are read with it; for a longer act the answer says where the section sits and how long the act is. Without 'date' you get the version in force TODAY; pass the date of the facts to read the wording that governed them; '0000-00-00' means the as-announced version. Every answer names the version it quotes (in force from–to) and says whether the sections read differ in a future version already published.",
      inputSchema: z.object({
        ...actIdentity,
        date: z
          .union([isoDate, z.literal(ANNOUNCED_DATE)])
          .optional()
          .describe("Time version in force on this date. Omit for the version in force today; '0000-00-00' = the as-announced version."),
        section: z
          .string()
          .optional()
          .describe("One section — '§ 12', '12' or '3a' — or one article — 'čl. 36', 'čl. I'; several in one call as a range ('§ 2288-2291') or a list ('2235, 2291', 'čl. 10, čl. 36'), at most 10. Omit for the whole act."),
        page: z.number().int().min(1).default(1).describe("Page of the act text (or of a long section)."),
      }),
      outputSchema: z.object({
        staleUrl: z.string(),
        url: z.string(),
        section: z.string().optional(),
        version_from: z.string().optional().describe("The quoted version is in force from this date…"),
        version_to: z.string().optional().describe("…until this date (absent = open-ended)."),
        version_type: z.string().optional().describe("AKTUALNI (in force today), MINULE (past), BUDOUCI (future), VYHLASENE (as announced)…"),
        future_versions: z
          .array(z.string())
          .optional()
          .describe("Effective dates of published versions not yet in force — the wording may change on them."),
        page: z.number().int(),
        total_pages: z.number().int(),
        total_pages_estimated: z.boolean().optional().describe("True while later parts of a long act are unread — total_pages is then an estimate."),
        has_more: z.boolean(),
        text: z.string(),
        whole_act: z.boolean().optional().describe("True when a section read carries the whole (short) act under the section."),
        act_chars: z.number().int().optional().describe("Characters of the whole act, when known."),
      }),
      annotations: READ_ONLY,
    },
    async ({ year, number, collection, date, section, page }) => {
      try {
        const labels = section ? expandSections(section) : [];
        if (section && labels.length > 1) {
          // Several provisions of one version: the version once, the sections
          // three at a time (each may scan the act's fragment pages), one
          // header and one future-version warning for all of them.
          const version = await resolveVersionForRead(collection, year, number, date);
          const futureRun = pendingVersions(version, collection, year, number);
          const staleUrl = version?.staleUrl ?? buildStaleUrl(collection, year, number, date);
          const results = new Map<string, SectionResult | null>();
          const readAll = async (wanted: string[]) => {
            for (let i = 0; i < wanted.length; i += 3) {
              const batch = await Promise.all(
                wanted.slice(i, i + 3).map((label) =>
                  getSection(collection, year, number, date, label, { version }).then(
                    (result) => result,
                    (error: unknown) => {
                      if (error instanceof SourceError && error.kind === "NOT_FOUND") return null;
                      throw error;
                    },
                  ),
                ),
              );
              batch.forEach((result, k) => results.set(wanted[i + k], result));
            }
          };
          await readAll(labels);
          // "§ 76-78" names whole numbers, and § 77a and § 77b lie between
          // them: whoever asks for § 77 and § 78 asks for what stands between.
          const { ordered, between } = withLetteredBetween(labels, (label) => results.get(label)?.lettered ?? []);
          await readAll(between);
          const texts: string[] = [];
          const read: Array<{ label: string; text: string }> = [];
          const missing: string[] = [];
          const footnotes: string[] = [];
          let footnotesUnread = false;
          for (const label of ordered) {
            const result = results.get(label);
            if (!result) {
              missing.push(label);
              continue;
            }
            texts.push(result.text);
            read.push({ label, text: result.text });
            if (result.footnotes === null) footnotesUnread = true;
            for (const note of result.footnotes ?? []) if (!footnotes.includes(note)) footnotes.push(note);
          }
          // One question to the copy for all of them, the lettered ones between included.
          const parsed = new Map(ordered.map((label) => [label, parseSectionLabel(label)]));
          const [future, context] = await Promise.all([
            futureRun,
            getSectionContext(collection, year, number, version?.date, [...parsed.values()].filter((label): label is SectionLabel => label !== null)),
          ]);
          // Where each provision that is not there is to be found — said only where the copy followed it.
          const elsewhere = missing.flatMap((label) => {
            const wanted = parsed.get(label) ?? null;
            const note = wanted && context ? elsewhereNote(contextOf(context, wanted), shownLabel(wanted), context) : null;
            return note ? [`${shownLabel(wanted!)}: ${note.message} ${note.hint}`] : [];
          });
          if (!texts.length) {
            const wording = versionLabel(version);
            throw new SourceError(
              "e-Sbírka",
              "NOT_FOUND",
              `None of ${labels.join(", ")} is in ${actNamed(staleUrl, version)}${wording ? `, the wording ${wording}` : ""}.${elsewhere.length ? ` ${elsewhere.join(" ")}` : ""}`,
              NOT_FOUND_HINT,
            );
          }
          const paged = charPage(texts.join("\n\n"), page);
          const header = [`${staleUrl} ${ordered.filter((label) => !missing.includes(label)).join(", ")}`, versionLabel(version)].filter(Boolean).join(" — ");
          // The copy's context for every provision read, or the comparison with the future version as before: half a
          // context would leave it open whether the provisions it is silent on change.
          const clauses: Array<{ shown: string; clause: string }> = [];
          for (const { label, text } of context ? read : []) {
            const wanted = parsed.get(label) ?? null;
            const about = contextOf(context, wanted);
            const clause = wanted && about && sameProvision(about, text) ? contextClause(about, contextOptions(context!, version)) : null;
            if (wanted && clause) clauses.push({ shown: shownLabel(wanted), clause });
          }
          const placed = clauses.length === read.length ? groupedContextLines(clauses) : null;
          const diff = !placed && future.length ? await compareWithFuture(future, collection, year, number, read) : null;
          const note = [
            notInForceNote(version, date),
            ...(placed ?? [futureDiffNote(future, diff)]),
            between.length ? `${between.join(", ")} ${between.length > 1 ? "lie" : "lies"} between the sections asked for — included.` : "",
            missing.length ? `Not in this act and time version: ${missing.join(", ")}.` : "",
            ...elsewhere,
          ]
            .filter(Boolean)
            .join("\n");
          const locator = [`section: ${JSON.stringify(section)}`, date ? `date: "${date}"` : ""].filter(Boolean).join(", ");
          // What stands around them — only with the whole of what was asked (a paged read continues first).
          const around =
            paged.total_pages === 1
              ? await withActAround(staleUrl, "these provisions", paged.text, null, footnotesUnread && !footnotes.length ? null : footnotes)
              : null;
          return {
            content: [
              {
                type: "text",
                text: `${header}:${note ? `\n${note}` : ""}\n\n${around ? around.body : paged.text}${rangeContinuationHint(locator, paged.page, paged.total_pages)}`,
              },
            ],
            structuredContent: {
              ...actAroundFields(around),
              staleUrl,
              url: `https://e-sbirka.gov.cz${staleUrl}`,
              section,
              ...(version?.from ? { version_from: version.from } : {}),
              ...(version?.to ? { version_to: version.to } : {}),
              ...(version?.type ? { version_type: version.type } : {}),
              ...(future.length ? { future_versions: future } : {}),
              page: paged.page,
              total_pages: paged.total_pages,
              has_more: paged.has_more,
              text: paged.text,
            },
          };
        }
        if (section) {
          // The version first (one detail request, cached), then the section
          // and the future-version lookup side by side: the history needs only
          // the version type, not the text. An invalid label makes no request
          // at all — getSection rejects it before any I/O.
          const label = parseSectionLabel(section);
          const version = label ? await resolveVersionForRead(collection, year, number, date) : null;
          // Where the provision stands in time, asked of the copy beside the read (it never rejects, and waits no
          // longer than its own limit). A provision that is not there is answered from it too.
          const contextRun = label ? getSectionContext(collection, year, number, version?.date, [label]) : Promise.resolve(null);
          const [result, future] = await Promise.all([
            getSection(collection, year, number, date, section, label ? { version } : undefined).catch(async (error: unknown) => {
              throw explainMissing(error, await contextRun, label, version?.staleUrl ?? buildStaleUrl(collection, year, number, date), version);
            }),
            pendingVersions(version, collection, year, number),
          ]);
          const context = await contextRun;
          const staleUrl = result.version?.staleUrl ?? buildStaleUrl(collection, year, number, date);
          const paged = charPage(result.text, page);
          const output = {
            staleUrl,
            url: `https://e-sbirka.gov.cz${staleUrl}`,
            section,
            ...(result.version?.from ? { version_from: result.version.from } : {}),
            ...(result.version?.to ? { version_to: result.version.to } : {}),
            ...(result.version?.type ? { version_type: result.version.type } : {}),
            ...(future.length ? { future_versions: future } : {}),
            page: paged.page,
            total_pages: paged.total_pages,
            has_more: paged.has_more,
            text: paged.text,
          };
          const shown = label ? shownLabel(label) : section;
          const header = [`${staleUrl} ${shown}`, versionLabel(result.version)].filter(Boolean).join(" — ");
          // The copy's context only for the very text read (sameProvision); it says what the future wordings do to
          // the provision, so the comparison with the future version is then not run.
          const about = contextOf(context, label);
          const placed = context && about && sameProvision(about, result.text) ? contextLines(about, shown, contextOptions(context, result.version)) : null;
          const diff = !placed?.future && future.length ? await compareWithFuture(future, collection, year, number, [{ label: shown, text: result.text }]) : null;
          const note = [notInForceNote(result.version, date), ...(placed?.lines ?? []), placed?.future ? null : futureDiffNote(future, diff)].filter(Boolean).join("\n");
          // The next window repeats the section (and the date): "page: 2" alone
          // would read page 2 of the WHOLE act — of today's version, without date.
          const locator = [`section: ${JSON.stringify(section)}`, date ? `date: "${date}"` : ""].filter(Boolean).join(", ");
          const around = paged.total_pages === 1 ? await withActAround(staleUrl, shown, paged.text, result.place, result.footnotes, result.group) : null;
          return {
            content: [
              {
                type: "text",
                text: `${header}:${note ? `\n${note}` : ""}\n\n${around ? around.body : paged.text}${rangeContinuationHint(locator, paged.page, paged.total_pages)}`,
              },
            ],
            structuredContent: { ...output, ...actAroundFields(around) },
          };
        }

        // Whole act, in pages cut to what a client accepts.
        const version = await resolveVersionForRead(collection, year, number, date);
        const staleUrl = version?.staleUrl ?? buildStaleUrl(collection, year, number, date);
        const [actPage, future] = await Promise.all([
          getActText(staleUrl, page),
          pendingVersions(version, collection, year, number),
        ]);
        const output = {
          staleUrl,
          url: `https://e-sbirka.gov.cz${staleUrl}`,
          ...(version?.from ? { version_from: version.from } : {}),
          ...(version?.to ? { version_to: version.to } : {}),
          ...(version?.type ? { version_type: version.type } : {}),
          ...(future.length ? { future_versions: future } : {}),
          page: actPage.page,
          total_pages: actPage.totalPages,
          ...(actPage.totalPagesExact ? {} : { total_pages_estimated: true }),
          has_more: actPage.hasMore,
          text: actPage.text,
        };
        const of = `${actPage.totalPagesExact ? "" : "~"}${actPage.totalPages}`;
        const header = [`${staleUrl} — text page ${actPage.page}/${of}`, versionLabel(version)].filter(Boolean).join(" — ");
        const note = [notInForceNote(version, date), futureNote(future)].filter(Boolean).join("\n");
        return {
          content: [
            {
              type: "text",
              // A dated read continues with its date — dropped, the next page
              // would silently come from today's version.
              text: `${header}:${note ? `\n${note}` : ""}\n\n${actPage.text}${actPage.hasMore ? `\n\n(continue with ${date ? `date: "${date}", ` : ""}page: ${actPage.page + 1}; to read one provision, pass section: "§ N" instead)` : ""}`,
            },
          ],
          structuredContent: output,
        };
      } catch (error) {
        return fail(error);
      }
    },
  );
}
