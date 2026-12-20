import { z } from "zod";
import { decidedParams } from "./decided";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  citeLink,
  READ_ONLY,
  assertDateRange,
  continuationHint,
  isoDate,
  toolFailure, type ToolAnswer } from "./shared";
import { readDecision } from "./reading";
import {
  JUSTICE_COURT_CODES,
  JUSTICE_DOC_TYPES,
  formatCaseNumber,
  getJusticeDecision,
  parseSection,
  searchJustice,
  type JusticeCaseNumber,
  type JusticeSearchPage,
} from "@/src/sources/justice";
import { snippet } from "@/src/sources/shared/text";

const fail = toolFailure("rozhodnuti.justice.cz");

/** Years searched when the caller gives no date and no spisová značka. */
export const DEFAULT_WINDOW_YEARS = 5;

/**
 * The decision-date floor applied when the call names no date of either kind
 * and no spisová značka: full text over the whole archive is what times out,
 * and a značka lookup must reach every year. Pure — unit-tested.
 */
export function defaultDecidedFrom(
  input: { date_from?: string; date_to?: string; published_from?: string; published_to?: string; case_number?: string },
  today: Date = new Date(),
): string | undefined {
  if (input.date_from || input.date_to || input.published_from || input.published_to || input.case_number) {
    return undefined;
  }
  const floor = new Date(today);
  floor.setUTCFullYear(floor.getUTCFullYear() - DEFAULT_WINDOW_YEARS);
  return floor.toISOString().slice(0, 10);
}

/** Czech names for the decision types, so the schema reads as law, not as enum. */
const TYPE_LABELS: Record<string, string> = {
  JUDGEMENT: "rozsudek",
  ORDER_T: "trestní příkaz",
  RESOLUTION: "usnesení",
};

/**
 * The decision's own metadata as text lines — the soud, značka, date, judge,
 * outcome, the provisions it applied and what it did to the decision below.
 * Clients read the text only, so none of this may live in structured output
 * alone. Pure — unit-tested.
 */
export function justiceDecisionHeader(metadata: Record<string, unknown>): string[] {
  const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  const type = str(metadata.type);
  const caseNumber = formatCaseNumber(metadata.caseNumber as JusticeCaseNumber | undefined);
  const solver = (metadata.solver ?? {}) as Record<string, unknown>;
  const judge = [solver.titlesBefore, solver.firstName, solver.lastName, solver.titlesAfter]
    .map(str)
    .filter(Boolean)
    .join(" ");
  const regulations = list(metadata.regulations)
    .map((entry) => entry as Record<string, unknown>)
    .map((entry) => `§ ${entry.paragraphNumber} ${entry.lexNumber}/${entry.lexYear}`)
    .filter((entry) => !entry.includes("undefined"));
  const affects = list(metadata.affectedDocs)
    .map((entry) => entry as Record<string, unknown>)
    .map((entry) => {
      const types = list(entry.affectedTypes ?? entry.types).join("/");
      const mark = formatCaseNumber(entry.caseNumber as JusticeCaseNumber | undefined);
      return [types, mark, str(entry.courtCode) ? `(${entry.courtCode})` : ""].filter(Boolean).join(" ");
    })
    .filter(Boolean);
  return [
    [caseNumber ?? "?", str(metadata.courtCode), type ? (TYPE_LABELS[type] ?? type) : undefined, str(metadata.decisionAt)]
      .filter(Boolean)
      .join(" — "),
    str(metadata.ecli) ? `ECLI: ${metadata.ecli}` : null,
    str(metadata.caseSubject) ? `Předmět: ${metadata.caseSubject}` : null,
    judge ? `Soudce: ${judge}${str(solver.function) ? ` (${solver.function})` : ""}` : null,
    list(metadata.caseResultType).length ? `Výsledek: ${list(metadata.caseResultType).join(", ")}` : null,
    regulations.length ? `Aplikované předpisy: ${regulations.join("; ")}` : null,
    affects.length ? `Mění/potvrzuje: ${affects.join("; ")}` : null,
    str(metadata.publishedAt) ? `Zveřejněno: ${metadata.publishedAt}` : null,
  ].filter((line): line is string => Boolean(line));
}

/**
 * The justice_search answer text. Paging is spelled in the parameter's own
 * 0-based terms and the next call is named outright: a 1-based "page 1/47"
 * label sent the model to page: 2 for the second page (skipping page: 1),
 * and to page: 47 for the last, which is past the end — where an empty page
 * used to read "No decisions matched", a false nothing-found (live 2026-09:
 * 234 hits at limit 5, page: 47). Hits carry the publication date (the
 * default sort key, and what published_from monitoring reports), the ECLI and
 * the date of the decision they affected: clients see only this text.
 * Pure — unit-tested.
 */
export function justiceSearchText(
  result: JusticeSearchPage,
  { page, limit, sort }: { page: number; limit: number; sort?: "published" | "decided" },
): string {
  const first = page * limit + 1;
  if (!result.hits.length) {
    if (result.total === 0) {
      return "No decisions matched. This database starts 2020-10 and holds mostly first-instance civil decisions — broaden the query, widen the dates, or try caselaw_search for NS/NSS/ÚS case law.";
    }
    const last = Math.max(0, result.totalPages - 1);
    if (page >= result.totalPages) {
      return `Page ${page} is past the end: ${result.total} decisions fill pages 0–${last} at limit ${limit}. Call page: ${last} or lower (same arguments).`;
    }
    // In range but empty: parseJusticeSearch drops rows without a uuid.
    return `${result.total} decisions matched, but page ${page} returned no readable rows (a row without a uuid cannot be opened, so it is skipped)${page < last ? ` — try page: ${page + 1} (same arguments)` : ""}.`;
  }
  const lines = result.hits.map((hit, i) => {
    const affects = hit.affects
      .map((a) => `${a.types.join("/")} ${a.caseNumber ?? "?"} (${a.court ?? "?"}${a.date ? `, ${a.date}` : ""})`)
      .join("; ");
    return [
      `${first + i}. ${hit.caseNumber ?? "?"} — ${hit.court ?? "?"}${hit.type ? ` (${TYPE_LABELS[hit.type] ?? hit.type})` : ""}${hit.decidedAt ? ` ${hit.decidedAt}` : ""}${hit.publishedAt ? `, zveř. ${hit.publishedAt}` : ""}`,
      hit.ecli ? `   ${hit.ecli}` : null,
      hit.subject ? `   ${snippet(hit.subject, 120)}` : null,
      affects ? `   mění/potvrzuje: ${affects}` : null,
      hit.verdict ? `   výrok: ${snippet(hit.verdict, 220)}` : null,
      `   id ${hit.uuid}\n   ${hit.url}`,
    ]
      .filter(Boolean)
      .join("\n");
  });
  const order = sort === "decided" ? "decision date" : "publication date (zveř.)";
  return [
    `${result.total} decisions by ${order}, newest first — hits ${first}–${first + result.hits.length - 1} (page: ${page}, last page: ${Math.max(0, result.totalPages - 1)}):`,
    ...lines,
    ...(page + 1 < result.totalPages ? [`More: page: ${page + 1} (same arguments).`] : []),
    "Full text: caselaw_get_decision {source: 'justice', id}.",
  ].join("\n");
}

/**
 * A query that is one "quoted phrase" and nothing else, for the live portal:
 * asked as its phrase mode (match: "phrase"), without the marks. The Dawmain
 * database reads words in quotation marks as a phrase
 * (src/mirror/api/boolean.ts, quotedQuery); the same call answered by the
 * court during an outage has to mean the same, and the portal's own way to
 * ask for a phrase is this mode — whether it also reads quotation marks in
 * "all words" is not documented. A phrase with further words has no form the
 * portal takes and goes as written; any_word and phrase stay as asked. Pure.
 */
export function quotedAsPhrase<M extends string>(query: string | undefined, match: M): { query: string | undefined; match: M | "phrase" } {
  const marks = /["„“”‟«»]/;
  const text = query?.trim() ?? "";
  // Plain string tests, not one pattern over the whole query: its length is not bounded here.
  if (match !== "all_words" || text.length < 3 || !marks.test(text[0]) || !marks.test(text[text.length - 1])) return { query, match };
  const inner = text.slice(1, -1).trim();
  return inner && !marks.test(inner) ? { query: inner, match: "phrase" } : { query, match };
}

export function registerJustice(server: McpServer): void {
  server.registerTool(
    "justice_search",
    {
      title: "Obecné soudy: search decisions",
      description:
        "FULL-TEXT search of Czech general-court decisions (okresní, krajské, vrchní — plus NS/NSS/ÚS copies) in the Ministry of Justice database. The query also reads AND / OR / NOT (capitals), brackets, a prefix* and NEAR (within ten words). Also by the judge who decided (judge, judge_role) and by how the case came out (outcome) — both answered from the Dawmain mirror, with or without a query. Czech queries; match: all_words (default), any_word, phrase. Also filters by spisová značka, court (court_codes), decision type, decision date, publication date, and — the citator these courts otherwise lack — applies_act '89/2012' + applies_section '§ 2201' finds decisions that APPLIED that provision, with no keywords at all. Hits carry a uuid for caselaw_get_decision (source: justice) and how the case came out — for an appellate decision what it did to the ruling below (potvrzeno / změněno / zrušeno); the decision's header then names that ruling, and on a first-instance decision the appellate decisions that reviewed it. Data starts 2020-10, mostly first-instance civil decisions; party names are anonymized. The search covers the whole archive, whatever the dates. With words the hits come by relevance; without, newest first by the day of PUBLICATION (sort: 'decided' = by the day of the decision). An act or a § belongs in applies_act/applies_section, not in query. For NS/NSS/ÚS case law prefer caselaw_search, whose indexes are richer.",
      inputSchema: z.object({
        query: z.string().optional().describe("Czech full-text query over the decision texts."),
        match: z
          .enum(["all_words", "any_word", "phrase"])
          .default("all_words")
          .describe("How the query terms combine."),
        case_number: z
          .string()
          .optional()
          .describe("Spisová značka, e.g. '8 Co 60/2025' — matched field by field."),
        court_codes: z
          .array(z.string())
          .max(20)
          .optional()
          .describe(
            "Court codes (OR). OS… = okresní soud, OSPH01–10 = obvodní soudy pro Prahu, KS… = krajský, MS… = městský, VSOL/VSPH = vrchní, NS/NSS/US. E.g. ['KSBR','MSPH']. An invalid code returns the full list.",
          ),
        types: z
          .array(z.enum(JUSTICE_DOC_TYPES))
          .optional()
          .describe("JUDGEMENT = rozsudek, RESOLUTION = usnesení, ORDER_T = trestní příkaz."),
        ...decidedParams,
        date_from: isoDate
          .optional()
          .describe("Decision date from (ISO) — when the court decided. Omitted = the whole archive (from 2020-10)."),
        date_to: isoDate.optional().describe("Decision date to (ISO)."),
        published_from: isoDate
          .optional()
          .describe("Publication date from (ISO) — for monitoring what is newly published."),
        published_to: isoDate.optional().describe("Publication date to (ISO)."),
        applies_act: z
          .string()
          .optional()
          .describe(
            "Only decisions applying this act — 'číslo/rok', e.g. '89/2012' (o. z.), '99/1963' (o. s. ř.), '40/2009' (tr. zákoník). Works without keywords.",
          ),
        applies_section: z
          .string()
          .optional()
          .describe(
            "Narrows applies_act to one §, e.g. '§ 2201' or '2201'. Requires applies_act. The index records the § only — an 'odst. 1' tail is ignored (the answer says so).",
          ),
        sort: z
          .enum(["published", "decided"])
          .default("published")
          .describe("Newest first by publication date (default) or by decision date."),
        limit: z.number().int().min(1).max(50).default(20),
        // Bounded: past Java's int (page × limit), the Spring backend answers
        // HTTP 500 (live: page 3 000 000 000), which read as an outage. Page
        // 1 000 000 at limit 50 still answers normally (2026-09), and the
        // whole archive is ~600k decisions, so no real page is cut off.
        page: z.number().int().min(0).max(1_000_000).default(0).describe("Result page (0-indexed)."),
      }),
      outputSchema: z.object({
        total: z.number(),
        count: z.number(),
        page: z.number(),
        total_pages: z.number(),
        has_more: z.boolean(),
        default_date_from: z
          .string()
          .optional()
          .describe("Set when the 5-year default window was applied: the decision-date floor used."),
        items: z.array(
          z.object({
            uuid: z.string(),
            caseNumber: z.string().optional(),
            ecli: z.string().optional(),
            court: z.string().optional(),
            type: z.string().optional(),
            decidedAt: z.string().optional(),
            publishedAt: z.string().optional(),
            judge: z.string().optional(),
            subject: z.string().optional(),
            affects: z.array(
              z.object({
                caseNumber: z.string().optional(),
                court: z.string().optional(),
                date: z.string().optional(),
                types: z.array(z.string()),
              }),
            ),
            url: z.string(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({
      query,
      match,
      case_number,
      court_codes,
      types,
      date_from,
      date_to,
      published_from,
      published_to,
      applies_act,
      applies_section,
      sort,
      limit,
      page,
    }) => {
      try {
        const defaultFrom = defaultDecidedFrom({ date_from, date_to, published_from, published_to, case_number });
        assertDateRange("rozhodnuti.justice.cz", date_from, date_to);
        assertDateRange("rozhodnuti.justice.cz", published_from, published_to, "published");
        const asked = quotedAsPhrase(query, match);
        const result = await searchJustice(
          {
            query: asked.query,
            match: asked.match,
            caseNumber: case_number,
            courtCodes: court_codes,
            types,
            decidedFrom: date_from ?? defaultFrom,
            decidedTo: date_to,
            publishedFrom: published_from,
            publishedTo: published_to,
            appliesAct: applies_act,
            appliesSection: applies_section,
            sort,
          },
          page,
          limit,
        );
        const output = {
          total: result.total,
          count: result.hits.length,
          page: result.page,
          total_pages: result.totalPages,
          has_more: page + 1 < result.totalPages,
          ...(defaultFrom ? { default_date_from: defaultFrom } : {}),
          // The výrok is often longer than a search result should carry; the
          // full text is one caselaw_get_decision (source: justice) away.
          items: result.hits.map(({ verdict: _verdict, ...hit }) => hit),
        };
        const windowNote = defaultFrom
          ? `⚠ Default window: only decisions issued from ${defaultFrom} (the last ${DEFAULT_WINDOW_YEARS} years), because no date was given — older decisions (the archive starts 2020-10) are NOT in these results. For the whole archive pass date_from: "2020-10-01". Say this in the memo.`
          : null;
        // The search already validated the label, so this cannot throw here.
        const section = applies_section && applies_act ? parseSection(applies_section) : undefined;
        const sectionNote = section?.dropped
          ? `applies_section filtered by § ${section.paragraph} only — the index records the §, not "${section.dropped}"; check that part when reading.`
          : null;
        const body = justiceSearchText(result, { page, limit, sort });
        const text = [windowNote, sectionNote, body].filter(Boolean).join("\n\n");
        return { content: [{ type: "text", text }], structuredContent: output };
      } catch (error) {
        return fail(error);
      }
    },
  );
}

/**
 * One obecné soudy (rozhodnuti.justice.cz) decision: a page of its text, `find` excerpts, numbered
 * paragraphs or the outline. caselaw_get_decision (./caselaw-get.ts) is the
 * tool that calls it — one read tool for the four Czech sources.
 */
export async function readJusticeDecision({ uuid, find, paragraphs, outline, page }: { uuid: string; find?: string; paragraphs?: string; outline?: boolean; page: number }): Promise<ToolAnswer> {
  try {
    const decision = await getJusticeDecision(uuid);
    const paged = readDecision(decision.text, { page, find, paragraphs, outline });
    const output = {
      uuid: decision.uuid,
      url: decision.url,
      metadata: decision.metadata,
      page: paged.page,
      total_pages: paged.total_pages,
      has_more: paged.has_more,
      matches: paged.matches,
      text: paged.text,
    };
    return {
      content: [
        {
          type: "text",
          text: `${[...justiceDecisionHeader(decision.metadata), citeLink(decision.url)].join("\n")}\n\n${paged.text}${continuationHint(paged)}`,
        },
      ],
      structuredContent: output,
    };
  } catch (error) {
    return fail(error);
  }
}
