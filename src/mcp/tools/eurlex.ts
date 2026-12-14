import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  FIND_DESCRIPTION,
  READING_DESCRIPTION,
  READ_ONLY,
  continuationHint,
  isoDate,
  rangeContinuationHint,
  toolFailure,
} from "./shared";
import {
  EU_ARTICLES_MAX,
  type EuConsolidation,
  type EurlexSearchPage,
  consolidationTarget,
  extractEuArticles,
  getConsolidations,
  getEurlexDocument,
  parseEuArticles,
  getLegislativeHistory,
  searchEurlex,
} from "@/src/sources/eurlex";
import { normalizeCelex } from "@/src/sources/cellar";
import { SourceError } from "@/src/sources/shared/errors";
import { charPage, pageOrExcerpt, snippet } from "@/src/sources/shared/text";

const fail = toolFailure("EUR-Lex (Cellar)");

/**
 * Which wording of an act a read returned, and where the one in force is.
 * `versions` null = Cellar did not say. `today` (ISO) splits the versions
 * already applicable from those consolidated to a future date. Pure —
 * exported for the tests.
 */
export function consolidationNote(celex: string, versions: EuConsolidation[] | null, today: string): { note: string; current?: string } {
  const target = consolidationTarget(celex);
  if (!target) return { note: "" };
  const current = versions?.find((version) => version.date <= today) ?? versions?.[0];
  if (target.consolidatedOn) {
    const base = `\n(Consolidated version of ${target.consolidatedOn} — the act with its amendments worked in; the Official Journal texts are the authentic ones.)`;
    if (versions && current && current.celex !== celex && current.date > target.consolidatedOn) {
      return { note: `${base}\n⚠ A newer consolidated version exists: celex "${current.celex}" (${current.date}) — read that for the wording in force.`, current: current.celex };
    }
    return { note: base };
  }
  if (versions === null) {
    return { note: "\n⚠ This is the act as FIRST PUBLISHED in the Official Journal; later amendments are not in it. Whether it was amended could not be checked now — look for a consolidated version (celex '0…-YYYYMMDD') before you cite it as the law in force." };
  }
  if (!current) return { note: "\n(The act as published in the Official Journal; Cellar holds no consolidated version of it — it has not been amended, or is not consolidated.)" };
  const others = versions.filter((version) => version.celex !== current.celex).slice(0, 3).map((version) => version.date);
  return {
    note: `\n⚠ This is the act as FIRST PUBLISHED in the Official Journal: amendments made since, and articles inserted later, are not in this text. The consolidated wording: celex "${current.celex}" (consolidated ${current.date}${others.length ? `; other versions: ${others.join(", ")}` : ""}). Read the provisions you cite there.`,
    current: current.celex,
  };
}

/**
 * Procedure paperwork rather than material a reader argues from: Council
 * agenda items and cover notes, Council and EP agendas (the AI Act dossier
 * listed four COREPER/Council agendas and two untitled EP plenary agendas),
 * voting results, drafts listed anyway in their final form, the EP's
 * adopted-text and Cellar's act duplicates, OJ notices. In the GDPR dossier
 * they were 14 of 31 entries. The rapporteur's draft report
 * (REPORT_DRAFT_EP_CMT) stays listed: unlike ACT_DRAFT it is not the final
 * text in draft form but the EP's first position, with its own amendments.
 * Pure — unit-tested.
 */
const PAPERWORK_TYPE =
  /^(?:ITEM_|NOTE|AGENDA_|PLENARY_AGENDA_|VOTING_RES$|ACT_DRAFT$|STAT_REASON_DRAFT$|NOTICE$|ADOPT_TEXT$|ACT_LEGIS$)/;

export function isProcedurePaperwork(type: string | undefined): boolean {
  return Boolean(type && PAPERWORK_TYPE.test(type));
}

/** The paperwork, as the texts name it. */
const PAPERWORK_LABEL = "Council/EP agendas and agenda items, cover notes, voting results, drafts, duplicates";

/** The text of an eurlex_search answer. Pure — unit-tested. */
export function eurlexSearchText(
  page: EurlexSearchPage,
  args: { query?: string; celex?: string; ecli?: string; types?: string[]; date_from?: string; date_to?: string; limit: number; offset: number },
): string {
  const { hits, hasMore } = page;
  if (!hits.length) {
    if (args.offset > 0) {
      return `No more EUR-Lex documents: the matches end before offset ${args.offset} (earlier pages hold them all).`;
    }
    if (!args.query?.trim()) {
      const filtered = args.types?.length || args.date_from || args.date_to ? " within the given types/dates" : "";
      return `No EUR-Lex document has this ${args.celex?.trim() ? "CELEX" : "ECLI"}${filtered}. Check its form — CELEX like 32016R0679, 62018CJ0311 or 52012PC0011, ECLI like ECLI:EU:C:2020:559; a CJEU decision too recent for Cellar is in sdeu_search.`;
    }
    return "No EUR-Lex documents matched. This searches TITLES only — try the act's official name keywords, or use sdeu_search for full-text case-law search.";
  }
  const lines = hits.map(
    (hit, i) =>
      `${args.offset + i + 1}. ${hit.celex}${hit.type ? ` [${hit.type}]` : ""}${hit.date ? ` ${hit.date}` : ""} — ${snippet(hit.title, 140)}\n   ${hit.url}`,
  );
  return [
    ...lines,
    ...(hasMore ? [`More: offset: ${args.offset + args.limit} (same arguments).`] : []),
    "Full text: eurlex_get_document {celex} (case law also via sdeu_get_document).",
  ].join("\n");
}

export function registerEurlex(server: McpServer): void {
  server.registerTool(
    "eurlex_search",
    {
      title: "EUR-Lex: search EU law",
      description:
        "Search EU legislation (regulations, directives, decisions), CJEU case law AND legislative materials (Commission proposals, communications, green/white papers, staff working documents, impact assessments, EESC/CoR opinions, EP and Council positions) through the official Publications Office Cellar SPARQL endpoint — the machine interface behind EUR-Lex. Matches TITLES, identifiers (CELEX/ECLI) and dates; document bodies are not full-text indexed here — for full-text search of CJEU judgments use sdeu_search. Newest first; the answer says when there are more (offset). Fetch texts with eurlex_get_document (legislation and legislative materials) or sdeu_get_document (case law). For ALL travaux préparatoires of one act at once, use eurlex_get_history.",
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe("Title keywords, all required, e.g. 'data protection' or 'Regulation 2016/679'. A trailing * matches word starts of 4+ letters (protect*). English titles by default."),
        celex: z.string().optional().describe("Exact CELEX, e.g. '32016R0679' (GDPR) or '52012PC0011' (its proposal)."),
        ecli: z.string().optional().describe("Exact ECLI, e.g. 'ECLI:EU:C:2020:559'."),
        types: z
          .array(
            z.enum([
              "regulation",
              "directive",
              "decision",
              "judgment",
              "order",
              "ag_opinion",
              "proposal",
              "communication",
              "green_paper",
              "white_paper",
              "staff_working_document",
              "impact_assessment",
              "opinion",
              "ep_position",
              "council_position",
              "implementing_act",
              "delegated_act",
            ]),
          )
          .optional()
          .describe(
            "Restrict document types. Default: all. regulation/directive/decision include Commission implementing and delegated acts (decision also framework decisions); implementing_act / delegated_act select only those. Legislative materials: proposal (COM proposals incl. explanatory memorandum), communication, green_paper, white_paper, staff_working_document (SWD/SEC), impact_assessment, opinion (EESC/CoR/EDPS — not AG opinions), ep_position (EP legislative resolutions), council_position (incl. statements of reasons).",
          ),
        date_from: isoDate.optional(),
        date_to: isoDate.optional(),
        language: z
          .string()
          .default("en")
          .describe("Language of the titles searched — any EU language (en, cs, de, …). A celex/ecli lookup finds the document even without a title in it."),
        limit: z.number().int().min(1).max(25).default(10),
        offset: z.number().int().min(0).default(0),
      }),
      outputSchema: z.object({
        count: z.number(),
        offset: z.number(),
        has_more: z.boolean(),
        items: z.array(
          z.object({
            celex: z.string(),
            title: z.string(),
            date: z.string().optional(),
            ecli: z.string().optional(),
            type: z.string().optional(),
            url: z.string(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({ query, celex, ecli, types, date_from, date_to, language, limit, offset }) => {
      try {
        const page = await searchEurlex(
          { query, celex, ecli, types, dateFrom: date_from, dateTo: date_to, language },
          limit,
          offset,
        );
        const output = {
          count: page.hits.length,
          offset,
          // SPARQL has no cheap total count — the query asks one work beyond the page.
          has_more: page.hasMore,
          items: page.hits,
        };
        const text = eurlexSearchText(page, { query, celex, ecli, types, date_from, date_to, limit, offset });
        return { content: [{ type: "text", text }], structuredContent: output };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "eurlex_get_document",
    {
      title: "EUR-Lex: document text",
      description:
        `Full text of an EU legal act, judgment or legislative material from the official Cellar dissemination API, by CELEX (e.g. '32016R0679' for GDPR, '52012PC0011' for its proposal — a proposal's text opens with the explanatory memorandum) or ECLI. Prefers the requested language and falls back to English, saying so. 'article' returns just the articles named ('6', '5-7', '6, 83') instead of pages. ${READING_DESCRIPTION}`,
      inputSchema: z.object({
        celex: z.string().optional().describe("CELEX, e.g. '32016R0679', '62018CJ0311' or '52012PC0011'."),
        ecli: z.string().optional().describe("ECLI, e.g. 'ECLI:EU:C:2020:559'."),
        language: z.string().default("en").describe("Preferred language — any EU language (cs, en, de, …)."),
        article: z
          .string()
          .max(80)
          .optional()
          .describe(`Only these articles of an act, whole: '6', 'čl. 83', '12-14', '6, 83' (at most ${EU_ARTICLES_MAX}). Not for judgments — their points are found with 'find'.`),
        find: z.string().optional().describe(FIND_DESCRIPTION),
        page: z.number().int().min(1).default(1),
      }),
      outputSchema: z.object({
        url: z.string(),
        article: z.string().optional().describe("The articles returned, when 'article' was passed."),
        language: z.string().describe("Language of the text served — English when the requested one has none."),
        page: z.number(),
        total_pages: z.number(),
        has_more: z.boolean(),
        matches: z.number().optional().describe("Match count when 'find' was used."),
        text: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async ({ celex, ecli, language, article, find, page }) => {
      try {
        if (!celex && !ecli) {
          throw new SourceError(
            "EUR-Lex (Cellar)",
            "INPUT_INVALID",
            "Neither celex nor ecli was provided.",
            "Pass a CELEX (from eurlex_search) or an ECLI.",
          );
        }
        const target = celex ? consolidationTarget(normalizeCelex(celex)) : null;
        const [document, versions] = await Promise.all([
          getEurlexDocument({ celex, ecli, language }),
          target ? getConsolidations(target.base).catch(() => null) : Promise.resolve([] as EuConsolidation[]),
        ]);
        const consolidation = target ? consolidationNote(normalizeCelex(celex!), versions, new Date().toISOString().slice(0, 10)) : { note: "" };
        if (article?.trim()) {
          const labels = parseEuArticles(article);
          if (!labels.length || labels.length > EU_ARTICLES_MAX) {
            throw new SourceError(
              "EUR-Lex (Cellar)",
              "INPUT_INVALID",
              labels.length ? `${labels.length} articles were asked for — at most ${EU_ARTICLES_MAX} in one call.` : `"${article}" names no article number.`,
              "Pass article numbers: '6', '12-14', '6, 83'.",
            );
          }
          const { found, missing } = extractEuArticles(document.text, labels);
          if (!found.length) {
            throw new SourceError(
              "EUR-Lex (Cellar)",
              "NOT_FOUND",
              `No heading of article ${labels.join(", ")} was found in this text.`,
              consolidation.current
                ? `This is the act as first published; an article inserted by a later amendment is in the consolidated version — call again with celex: "${consolidation.current}".`
                : "Check the number; in a judgment or a document without article headings use 'find' instead (e.g. find: \"Article 6\").",
            );
          }
          const shown = found.map((a) => a.label).join(", ");
          const paged = charPage(found.map((a) => a.text).join("\n\n"), page);
          const fallbackNote = document.fallback ? "\n(Cellar has no text of this document in the requested language — this is the English version.)" : "";
          const missingNote = missing.length
            ? `\nNo heading found for article ${missing.join(", ")}${consolidation.current ? ` — an article inserted later is in the consolidated version (celex "${consolidation.current}")` : ""}.`
            : "";
          const locator = [celex ? `celex: "${celex}"` : `ecli: "${ecli}"`, `article: ${JSON.stringify(article)}`, language !== "en" ? `language: "${language}"` : ""].filter(Boolean).join(", ");
          return {
            content: [
              {
                type: "text",
                text: `${document.url} — article ${shown}${fallbackNote}${consolidation.note}${missingNote}\n\n${paged.text}${rangeContinuationHint(locator, paged.page, paged.total_pages)}`,
              },
            ],
            structuredContent: {
              url: document.url,
              article: shown,
              language: document.language,
              page: paged.page,
              total_pages: paged.total_pages,
              has_more: paged.has_more,
              text: paged.text,
            },
          };
        }
        const paged = pageOrExcerpt(document.text, page, find);
        const output = {
          url: document.url,
          language: document.language,
          page: paged.page,
          total_pages: paged.total_pages,
          has_more: paged.has_more,
          matches: paged.matches,
          text: paged.text,
        };
        // Said in the text: a memo quoting it must know the wording is not
        // the requested language version.
        const fallbackNote = document.fallback
          ? "\n(Cellar has no text of this document in the requested language — this is the English version.)"
          : "";
        return {
          content: [
            {
              type: "text",
              text: `${document.url}${fallbackNote}${consolidation.note}\n\n${paged.text}${continuationHint(paged)}`,
            },
          ],
          structuredContent: output,
        };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "eurlex_get_history",
    {
      title: "EUR-Lex: legislative history of an act",
      description:
        `All legislative materials (travaux préparatoires) of one EU act in a single call, from the official Cellar dossier of its interinstitutional procedure: the Commission proposal (with explanatory memorandum), impact assessments, EESC/CoR/EDPS opinions, EP positions, Council positions with statements of reasons, and the adopted act — each with CELEX, type, date, title and link, plus the procedure's number, legal basis and adopted/pending/withdrawn state. Anchor by the CELEX of the ADOPTED ACT or of ANY procedure document (e.g. 32016R0679 or 52012PC0011 both yield the GDPR dossier), or by the procedure reference. Procedure paperwork (${PAPERWORK_LABEL}) is counted but not listed unless all: true. Read the texts with eurlex_get_document {celex}.`,
      inputSchema: z.object({
        celex: z
          .string()
          .optional()
          .describe("CELEX of the adopted act or of any procedure document, e.g. '32016R0679' or '52012PC0011'."),
        procedure: z
          .string()
          .optional()
          .describe("Interinstitutional procedure reference, e.g. '2012/0011(COD)'."),
        language: z
          .string()
          .default("en")
          .describe("Language of the titles — any EU language (cs, en, …); falls back to English where a version is missing."),
        all: z
          .boolean()
          .default(false)
          .describe(`Also list procedure paperwork (${PAPERWORK_LABEL}).`),
      }),
      outputSchema: z.object({
        count: z.number().describe("Number of dossiers (procedures) found."),
        truncated: z
          .boolean()
          .describe("True when the row cap was hit — the newest documents may be missing; the procedure page has the complete list."),
        dossiers: z.array(
          z.object({
            procedure: z.string().optional(),
            procedure_type: z.string().optional().describe("e.g. OLP = ordinary legislative procedure."),
            legal_basis: z.string().optional(),
            status: z.enum(["adopted", "pending", "withdrawn", "unknown"]),
            date_adopted: z.string().optional(),
            title: z.string().optional(),
            url: z.string().optional().describe("EUR-Lex procedure page."),
            omitted: z.number().describe("Procedure paperwork left out (all: true lists it)."),
            documents: z.array(
              z.object({
                celex: z.string().optional(),
                type: z.string().optional().describe("Cellar resource-type code, e.g. PROP_REG, IMPACT_ASSESS, OPIN, RES_LEGIS, POSIT, REG."),
                date: z.string().optional(),
                title: z.string().optional(),
                url: z.string(),
              }),
            ),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({ celex, procedure, language, all }) => {
      try {
        const history = await getLegislativeHistory({ celex, procedure, language });
        const truncated = history.truncated;
        const dossiers = history.dossiers.map((dossier) => {
          // The EP's adopted text repeats its legislative resolution — where the dossier lists none (an act
          // agreed at first reading: Directive 2019/1937), the adopted text IS the Parliament's position and stays.
          const hasResolution = dossier.documents.some((doc) => doc.type === "RES_LEGIS");
          const documents = all
            ? dossier.documents
            : dossier.documents.filter((doc) => !isProcedurePaperwork(doc.type) || (doc.type === "ADOPT_TEXT" && !hasResolution));
          return { ...dossier, omitted: dossier.documents.length - documents.length, documents };
        });
        const output = { count: dossiers.length, truncated, dossiers };
        if (!dossiers.length) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No legislative dossier found. Not every act has one (some older or non-legislative acts) — check the CELEX, or search the materials directly: eurlex_search with types like ['proposal','opinion','impact_assessment'] and title keywords.",
              },
            ],
            structuredContent: output,
          };
        }
        const blocks = dossiers.map((dossier) => {
          const header = [
            `Procedure ${dossier.procedure ?? "?"}`,
            dossier.procedure_type ? `[${dossier.procedure_type}]` : "",
            dossier.status !== "unknown"
              ? `${dossier.status}${dossier.date_adopted ? ` ${dossier.date_adopted}` : ""}`
              : "",
            dossier.legal_basis ? `— legal basis: ${dossier.legal_basis}` : "",
          ]
            .filter(Boolean)
            .join(" ");
          const lines = dossier.documents.map(
            (doc, i) =>
              `${i + 1}. ${doc.celex ?? "(no CELEX)"}${doc.type ? ` [${doc.type}]` : ""}${doc.date ? ` ${doc.date}` : ""} — ${snippet(doc.title ?? "", 140) || "(untitled)"}\n   ${doc.url}`,
          );
          return [
            header,
            dossier.title ? snippet(dossier.title, 200) : "",
            dossier.url ?? "",
            ...lines,
            dossier.omitted
              ? `(+${dossier.omitted} procedure paperwork — ${PAPERWORK_LABEL} — not listed; all: true lists them)`
              : "",
          ]
            .filter(Boolean)
            .join("\n");
        });
        const text = [
          ...blocks,
          ...(truncated
            ? [
                "WARNING: the listing hit the row cap — the NEWEST documents may be missing. The procedure page above has the complete list.",
              ]
            : []),
          "Texts: eurlex_get_document {celex}. Documents without a CELEX (Council working documents) link to their Cellar record.",
        ].join("\n\n");
        return { content: [{ type: "text" as const, text }], structuredContent: output };
      } catch (error) {
        return fail(error);
      }
    },
  );
}
