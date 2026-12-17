import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { SourceError } from "@/src/sources/shared/errors";
import {
  getMirrorGuidanceDoc,
  markedExcerpt,
  mirrorConfigured,
  mirrorGuidanceContents,
  mirrorGuidanceSources,
  readMirrorGuidancePart,
  searchMirrorGuidance,
  type GuidanceContents,
  type GuidanceDoc,
  type GuidancePartRead,
  type GuidanceSearchResult,
  type GuidanceSourceSummary,
} from "@/src/sources/mirror";
import { citeLink, isoDate, lenientBool, lenientInt, READ_ONLY, toolFailure } from "./shared";

/**
 * guidance_search / guidance_get_document — the authorities' own guidance
 * (metodiky, stanoviska, doporučení, odpovědi na dotazy): EDPB, ÚOOÚ, the
 * EUIPO Guidelines, ÚPV, ÚPV SR, NÚKIB and NBÚ SR, kept in the home mirror (src/mirror/guidance,
 * read from the sources once a week) and searched there. Mirror only: the
 * sources have no search of their own worth calling live, so without the
 * mirror the tools say so.
 *
 * A document has parts — the text of its page and its files, an EDPB
 * guideline in English and in Czech — and a part has sections (its
 * headings). A search hit names the part and the section its passage lies
 * in, so the reader opens that section, not the whole document.
 *
 * The EUIPO Guidelines are a publication of about 2 000 topics, each a part
 * of one document. Such a document is not listed part by part: it is browsed
 * through its contents (a chapter short enough comes as its whole text), and
 * a topic read names the topics before and after it.
 */

export const GUIDANCE_LABEL = "Metodiky a stanoviska úřadů";
/** Heads every answer: what the text is a copy of, and how fresh. */
export const GUIDANCE_NOTE = "[Dawmain: the authorities' own guidance documents, copied weekly from their sites — one issued this week may be missing.]";

export const GUIDANCE_SOURCE_NAMES = {
  edpb: "EDPB",
  uoou: "ÚOOÚ",
  euipo: "EUIPO",
  upv_cz: "ÚPV",
  upv_sk: "ÚPV SR",
  nukib: "NÚKIB",
  nbu_sk: "NBÚ SR",
} as const;
type SourceKey = keyof typeof GUIDANCE_SOURCE_NAMES;
const SOURCE_KEYS = Object.keys(GUIDANCE_SOURCE_NAMES) as [SourceKey, ...SourceKey[]];

const AREAS = ["osobni-udaje", "dusevni-vlastnictvi", "kyberneticka-bezpecnost"] as const;
export const GUIDANCE_MAX_LIMIT = 30;
/** A part up to this long is given whole; a longer one opens with its outline. */
export const WHOLE_PART_CHARS = 45_000;
/** Document types named per source in the overview. */
const TYPES_SHOWN = 12;

const sourceName = (source: string): string => GUIDANCE_SOURCE_NAMES[source as SourceKey] ?? source;

function num(n: number): string {
  return n.toLocaleString("en-US").replace(/,/g, " ");
}

/** "Guidelines, 05/2020, 2020-05-04, status: Final, version 1.1" — what the source states, nothing else. Pure. */
function docFacts(doc: { docType: string | null; number: string | null; issuedOn: string | null; status: string | null; version: string | null }): string {
  return [doc.docType, doc.number ? `No ${doc.number}` : null, doc.issuedOn, doc.status ? `status: ${doc.status}` : null, doc.version ? `version: ${doc.version}` : null]
    .filter(Boolean)
    .join(", ");
}

function docLine(doc: { source: string; title: string; docType: string | null; number: string | null; issuedOn: string | null; status: string | null; version: string | null }): string {
  const facts = docFacts(doc);
  return `[${sourceName(doc.source)}] ${doc.title}${facts ? ` — ${facts}` : ""}`;
}

function pagesLabel(from: number | null, to: number | null): string {
  if (from === null) return "";
  return to !== null && to !== from ? `pp. ${from}–${to}` : `p. ${from}`;
}

/**
 * A PDF's address that opens at a page ("#page=N", read by the PDF viewers of desktop browsers; a phone's viewer may
 * open the file from its start). null for anything but a PDF with a known page. Pure — unit-tested.
 */
export function pdfPageUrl(part: { url?: string | null; format?: string | null }, page: number | null): string | null {
  if (!part.url || part.format !== "pdf" || page === null || page < 1 || part.url.includes("#")) return null;
  return `${part.url}#page=${page}`;
}

/** The Odkaz of a place in a PDF, saying that it opens there. Pure. */
function pageCiteLink(url: string, page: number): string {
  return `${citeLink(url)} (the PDF, opened at p. ${page})`;
}

function partLabel(part: { id: string; title: string | null; lang: string | null; format: string; pages: number | null; chars: number; textStatus: string }): string {
  const facts = [part.lang, part.format.toUpperCase(), part.pages ? `${part.pages} pages` : null, part.textStatus === "ok" ? `${num(part.chars)} chars` : `no text (${part.textStatus})`].filter(Boolean).join(", ");
  return `part ${part.id}${part.title ? ` "${part.title}"` : ""} — ${facts}`;
}

/** The library per source, as lines. Pure. */
export function formatSources(sources: GuidanceSourceSummary[]): string[] {
  if (!sources.length) return ["The library is empty."];
  return sources.map((s) => {
    const types = s.docTypes.slice(0, TYPES_SHOWN).map((t) => `${t.name} (${t.docs})`);
    const more = s.docTypes.length > TYPES_SHOWN ? `, and ${s.docTypes.length - TYPES_SHOWN} more` : "";
    return `${sourceName(s.source)} (source: ${s.source}; ${s.area}) — ${num(s.docs)} documents${s.newest ? `, newest ${s.newest}` : ""}${s.langs.length ? `, languages: ${s.langs.join(", ")}` : ""}${s.lastSeen ? `, read ${s.lastSeen}` : ""}.${types.length ? ` Types: ${types.join(", ")}${more}.` : ""}`;
  });
}

/** Where a passage lies: in a publication of topics the chapter and the topic, elsewhere the headings of the part. Pure. */
function placeLabel(p: { partTitle: string | null; partPath: string[]; heading: string | null; path: string[] }): string | null {
  if (p.partPath.length) {
    const topic = [...p.partPath.slice(-2), p.partTitle ?? ""].filter(Boolean);
    if (p.heading && p.heading !== p.partTitle) topic.push(p.heading);
    return `"${topic.join(" › ")}"`;
  }
  return p.heading ? `"${[...p.path.slice(-1), p.heading].join(" › ")}"` : null;
}

/**
 * Where a found document is cited from: its PDF where one file is the document (in the language of the found
 * passages when they share one, else the document's own), with the other language and the authority's page about
 * it named beside; the authority's page alone for a document that is a web page or several files. Pure.
 */
function docLinks(hit: GuidanceSearchResult["hits"][number]): string[] {
  // A mirror older than the field sends none: the document then has the authority's page only.
  const files = hit.files ?? [];
  if (!files.length) return [citeLink(hit.url)];
  const langs = [...new Set(hit.passages.map((p) => p.lang))];
  const main = (langs.length === 1 && files.find((f) => f.lang === langs[0])) || files[0];
  const lines = [`${citeLink(main.url)} (the document's PDF${main.lang ? `, ${main.lang}` : ""})`];
  for (const f of files) if (f !== main) lines.push(`Its PDF in ${f.lang ?? "another language"}: ${f.url}`);
  if (hit.url !== main.url) lines.push(`The authority's page about it: ${hit.url}`);
  return lines;
}

export interface SearchView {
  query?: string;
  limit: number;
  offset: number;
  filters: string[];
}

/** The answer of a search. Pure — unit-tested. */
export function formatGuidanceSearch(result: GuidanceSearchResult, view: SearchView, library: GuidanceSourceSummary[] | null): string {
  const lines: string[] = [GUIDANCE_NOTE];
  const scope = view.filters.length ? ` (${view.filters.join(", ")})` : "";
  if (library) lines.push("", "The library:", ...formatSources(library));
  lines.push("");
  if (!result.hits.length) {
    lines.push(
      view.query
        ? `No document matches "${view.query}"${scope}. Try the term the authority itself uses (in the document's language: EDPB writes in English and is translated to Czech only in part), fewer words, or drop a filter.`
        : `No document${scope}.`,
    );
    return lines.join("\n");
  }
  const first = view.offset + 1;
  const last = view.offset + result.hits.length;
  if (view.query) {
    lines.push(
      result.relaxed
        ? `No document holds every word of "${view.query}"${scope}; ${num(result.total)} hold some of them — ${first}–${last}, best match first:`
        : `"${view.query}"${scope}: ${num(result.total)} document${result.total === 1 ? "" : "s"} — ${first}–${last}, best match first:`,
    );
  } else {
    lines.push(`${num(result.total)} document${result.total === 1 ? "" : "s"}${scope} — ${first}–${last}, newest first:`);
  }
  result.hits.forEach((hit, i) => {
    lines.push("", `${view.offset + i + 1}. ${docLine(hit)}`);
    const topics = hit.topics.length ? `Topics: ${hit.topics.slice(0, 6).join(", ")}. ` : "";
    const [odkaz, ...beside] = docLinks(hit);
    lines.push(`   ${topics}${odkaz}`, ...beside.map((line) => `   ${line}`));
    if (!hit.passages.length) {
      lines.push(`   → guidance_get_document id: ${hit.id}`);
      return;
    }
    if (hit.matches > hit.passages.length) lines.push(`   ${hit.matches} passages match; the best ${hit.passages.length}:`);
    for (const p of hit.passages) {
      const where = [p.lang, placeLabel(p), pagesLabel(p.pageFrom, p.pageTo)].filter(Boolean).join(", ");
      lines.push(`   – ${where ? `${where}: ` : ""}${markedExcerpt(p)}`);
      // A mirror older than the field sends neither: the passage then has the document's Odkaz only.
      const atPage = pdfPageUrl({ url: p.partUrl, format: p.partFormat }, p.pageFrom);
      if (atPage && p.pageFrom !== null) lines.push(`     ${pageCiteLink(atPage, p.pageFrom)}`);
      lines.push(`     → guidance_get_document id: ${hit.id}, part: ${p.part}${p.section !== null ? `, section: ${p.section}` : ""}`);
    }
  });
  if (last < result.total) lines.push("", `More: offset: ${last} (same arguments).`);
  lines.push(
    "",
    "«…» marks the matched words. An excerpt is for choosing what to open: before you rely on a passage, read its section with the call under it. A document's Odkaz is the PDF itself where one file is the document: link the document to it, not to the authority's page named under it. A passage of a PDF has an Odkaz of its own, which opens the file at that page: cite the passage with it. Page numbers (p.) count the file's pages, as that Odkaz and the pages argument do. Guidance is the authority's reading of the law, not the law — cite it as such, with the document's title, number, date and the Odkaz.",
  );
  return lines.join("\n");
}

function outlineLines(read: GuidancePartRead): string[] {
  const outline = read.outline;
  if (!outline || !outline.entries.length) return ["The part has no headings: read it by page (page: 1, 2, …)" + (read.part.pages ? " or by pages of the file (pages: \"3-5\")." : ".")];
  const lines = [
    `Outline — ${outline.levels ? `${num(read.sections)} headings, the upper ${outline.levels} level${outline.levels === 1 ? "" : "s"} shown` : `${outline.entries.length} headings`} (number = section):`,
  ];
  for (const e of outline.entries) {
    const pages = pagesLabel(e.pageFrom, e.pageTo);
    lines.push(`${"  ".repeat(Math.max(0, e.level - 1))}${e.section}. ${e.heading} (${pages ? `${pages}, ` : ""}${num(e.chars)} chars)`);
  }
  return lines;
}

/** A topic's neighbours in its publication, each with the call that reads it. Pure. */
function placeLines(read: GuidancePartRead): string[] {
  const place = read.place;
  if (!place) return [];
  const call = (p: { id: string; title: string | null }) => `guidance_get_document id: ${read.doc.id}, part: ${p.id}${p.title ? ` ("${p.title}")` : ""}`;
  return [
    "",
    ...(place.prev ? [`Previous topic: ${call(place.prev)}`] : []),
    ...(place.next ? [`Next topic: ${call(place.next)}`] : []),
    `The chapter around it: guidance_get_document id: ${read.doc.id}${place.path.length ? `, section: "${place.path.slice(-2).join(" › ")}"` : ""}`,
  ];
}

function otherPartsLines(read: GuidancePartRead): string[] {
  if (read.place) return placeLines(read);
  if (!read.otherParts.length) return [];
  return ["", "Other parts of the document:", ...read.otherParts.map((p) => `– ${partLabel(p)}${p.url ? `, ${p.url}` : ""}`)];
}

/** The answer of reading one part. Pure — unit-tested. */
export function formatGuidanceRead(read: GuidancePartRead, call: { id: string; section?: string; pages?: string }): string {
  // A section or a range of pages of a PDF is cited where it begins; anything else by the part's (or the document's) address.
  const firstPage = read.range && read.range.kind !== "whole" ? read.range.pageFrom : null;
  const atPage = pdfPageUrl(read.part, firstPage);
  const lines: string[] = [GUIDANCE_NOTE, docLine(read.doc), atPage && firstPage !== null ? pageCiteLink(atPage, firstPage) : citeLink(read.part.url ?? read.doc.url), partLabel(read.part)];
  if (read.place) lines.push(`Topic ${num(read.place.index)} of ${num(read.place.total)}${read.place.path.length ? `, under: ${read.place.path.join(" › ")}` : ""}.`);
  const again = `guidance_get_document id: ${call.id}, part: ${read.part.id}`;
  if (read.part.textStatus !== "ok" || (read.text === undefined && !read.outline && !read.notFound)) {
    lines.push("", `This part has no readable text (${read.part.textStatus}): open it at the Odkaz.`, ...otherPartsLines(read));
    return lines.join("\n");
  }
  if (read.notFound === "section") {
    lines.push("", `No heading of this part matches section "${call.section ?? ""}". Pick a number from the outline:`, "", ...outlineLines(read), ...otherPartsLines(read));
    return lines.join("\n");
  }
  if (read.notFound === "pages") {
    lines.push("", read.part.pages ? `This part has pages 1–${read.part.pages}; "${call.pages ?? ""}" is outside them.` : "This part has no pages (it is not a PDF): read it by section or with page: 1, 2, …", ...otherPartsLines(read));
    return lines.join("\n");
  }
  if (read.outline) {
    lines.push("", ...outlineLines(read), "", `Read a section: ${again}, section: <number>. A section's size includes its subsections.`, ...otherPartsLines(read));
    return lines.join("\n");
  }
  const range = read.range;
  if (range) {
    const what =
      range.kind === "section"
        ? `Section ${range.section}: ${range.path.join(" › ")}${range.pageFrom !== null ? ` (${pagesLabel(range.pageFrom, range.pageTo)})` : ""}`
        : range.kind === "pages"
          ? `Pages ${range.pageFrom}${range.pageTo !== range.pageFrom ? `–${range.pageTo}` : ""}`
          : "The whole part";
    lines.push(`${what}, ${num(range.chars)} chars${(read.pageCount ?? 1) > 1 ? ` — page ${read.page} of ${read.pageCount}` : ""}. "[s. N]" in the text marks where page N of the file begins — the count that "pp.", \`pages\` and the Odkaz's #page use, so nothing needs converting; "printed M" in a mark is the number printed on that page where it differs, the one to give in a citation. "#" lines are headings.`);
  }
  lines.push("", "---", read.text ?? "", "---");
  if (read.page !== undefined && read.pageCount !== undefined && read.page < read.pageCount) {
    const locator = call.section ? `, section: ${range?.section ?? call.section}` : call.pages ? `, pages: "${call.pages}"` : "";
    lines.push("", `(page ${read.page}/${read.pageCount} — continue without asking the user: ${again}${locator}, page: ${read.page + 1})`);
  }
  lines.push(...otherPartsLines(read));
  return lines.join("\n");
}

/** A document whose parts the caller must choose from. Pure — unit-tested. */
export function formatGuidanceDoc(doc: GuidanceDoc): string {
  const lines = [GUIDANCE_NOTE, docLine(doc), citeLink(doc.url)];
  if (doc.topics.length) lines.push(`Topics: ${doc.topics.join(", ")}.`);
  lines.push(`In the library since ${doc.firstSeen}; this copy last changed ${doc.lastChanged}.`, "");
  if (!doc.parts.length) {
    lines.push("The library holds no text of this document: open it at the Odkaz.");
    return lines.join("\n");
  }
  lines.push(`${doc.parts.length} parts — read one with guidance_get_document id: ${doc.id}, part: <part>:`);
  for (const p of doc.parts) lines.push(`– ${partLabel(p)}${p.url ? `, ${p.url}` : ""}`);
  return lines.join("\n");
}

/** The contents of a publication of topics, or one chapter of it (with its text when it fits). Pure — unit-tested. */
export function formatGuidanceContents(contents: GuidanceContents, call: { section?: string }): string {
  const id = contents.doc.id;
  const lines = [GUIDANCE_NOTE, docLine(contents.doc), citeLink(contents.doc.url), ""];
  if (contents.notFound) lines.push(`No heading of the publication matches "${call.section ?? ""}". Its contents from the top:`, "");
  const size = `${num(contents.topics)} topic${contents.topics === 1 ? "" : "s"}, ${num(contents.chars)} chars`;
  if (contents.text !== undefined) {
    lines.push(`${contents.at.join(" › ")} — ${size}, the whole chapter. "===" lines name each topic and its part; "#" lines are headings.`, "", "---", contents.text, "---");
  } else {
    lines.push(contents.at.length ? `${contents.at.join(" › ")} — ${size}. Under it:` : `The publication has ${size}. Its contents:`);
    for (const e of contents.entries) {
      const indent = "  ".repeat(e.depth - 1);
      const own = e.part !== null ? `part ${e.part}` : null;
      const facts = e.topics > 1 || e.part === null ? [`${num(e.topics)} topics`, `${num(e.chars)} chars`, own ? `its own text: ${own}` : null, e.folded ? "more headings inside" : null] : [own, `${num(e.chars)} chars`];
      lines.push(`${indent}– ${e.title} (${facts.filter(Boolean).join(", ")})`);
    }
  }
  lines.push(
    "",
    `Open a heading: guidance_get_document id: ${id}, section: "<its heading>" — a chapter up to ${num(WHOLE_PART_CHARS)} chars comes as its whole text, a longer one as its contents. Where a heading repeats (General remarks), lead with the one above it: section: "Chapter 3 › 1 General remarks". One topic: guidance_get_document id: ${id}, part: <part>.`,
  );
  return lines.join("\n");
}

/** A part holding at least this share of the document's text is the document; the rest is listed under it. */
const MAIN_PART_SHARE = 0.8;

/** The part to read when none was named: the only readable one, or the one holding nearly all the text (a page that only introduces its PDF). Pure — unit-tested. */
export function mainPart(doc: Pick<GuidanceDoc, "parts">): string | null {
  const readable = doc.parts.filter((p) => p.textStatus === "ok");
  if (readable.length === 1) return readable[0].id;
  const total = readable.reduce((sum, p) => sum + p.chars, 0);
  const largest = readable.reduce<(typeof readable)[number] | null>((best, p) => (!best || p.chars > best.chars ? p : best), null);
  return largest && total > 0 && largest.chars >= total * MAIN_PART_SHARE ? largest.id : null;
}

function needMirror(): void {
  if (mirrorConfigured()) return;
  throw new SourceError(
    GUIDANCE_LABEL,
    "UPSTREAM_UNREACHABLE",
    "The guidance library lives in the Dawmain mirror, which this deployment does not have.",
    "Point the user to the authority's own site (edpb.europa.eu, uoou.gov.cz, guidelines.euipo.europa.eu, upv.gov.cz, indprop.gov.sk, portal.nukib.gov.cz, nbu.gov.sk).",
  );
}

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });

export function registerGuidance(server: McpServer): void {
  server.registerTool(
    "guidance_search",
    {
      title: "Guidance of the authorities: search (EDPB, ÚOOÚ, EUIPO Guidelines, ÚPV, NÚKIB, NBÚ SR)",
      description:
        "Search the authorities' own guidance — metodiky, stanoviska, doporučení, guidelines, odpovědi na časté dotazy — of EDPB and ÚOOÚ (personal data, GDPR), EUIPO (the Trade mark and Design Guidelines, English and Czech), ÚPV and ÚPV SR (trade marks, patents, designs: how the office examines and decides) and NÚKIB and NBÚ SR (cybersecurity, NIS2). Use it when the question is how an authority reads or applies a rule: 'co na to EDPB / ÚOOÚ', 'guidelines k souhlasu', 'co říkají EUIPO Guidelines k popisnosti', 'metodika ÚPV k zaměnitelnosti', 'co NÚKIB požaduje po poskytovateli'. Full text with Czech and English word forms folded; a hit is a document with its best passages and the call that opens each. Without query it lists the documents of the filters, newest first, and names each source's document types. Not law and not case law: statutes are in esbirka_* / eurlex_*, courts in caselaw_search. Decisions of EUIPO and ÚPV are not held.",
      inputSchema: z.object({
        query: z
          .string()
          .max(300)
          .optional()
          .describe("Words to find, in the language of the documents you want: Czech for ÚOOÚ, ÚPV, NÚKIB; Slovak for ÚPV SR, NBÚ SR; English (or Czech, for the translated part) for EDPB; English or Czech for EUIPO. All words must occur; a phrase goes in quotes. Omit to list documents by the filters."),
        source: z.array(z.enum(SOURCE_KEYS)).max(SOURCE_KEYS.length).optional().describe("Only these authorities: edpb, uoou, euipo, upv_cz, upv_sk, nukib, nbu_sk. Default: all."),
        area: z.enum(AREAS).optional().describe("Only one field: osobni-udaje (EDPB, ÚOOÚ), dusevni-vlastnictvi (EUIPO, ÚPV, ÚPV SR), kyberneticka-bezpecnost (NÚKIB, NBÚ SR)."),
        doc_type: z.string().max(80).optional().describe("Only documents whose type, as the source names it, contains this text — e.g. Guidelines, Opinion, Recommendations (EDPB), Metodiky (NÚKIB). The listing without query names the types."),
        lang: z.enum(["cs", "sk", "en"]).optional().describe("Only texts in this language."),
        date_from: isoDate.optional().describe("Issued on or after (YYYY-MM-DD)."),
        date_to: isoDate.optional().describe("Issued on or before (YYYY-MM-DD)."),
        limit: lenientInt(1, GUIDANCE_MAX_LIMIT, 10).describe("Documents per page."),
        offset: lenientInt(0, 5_000, 0).describe("Skip this many documents (pagination)."),
      }),
      annotations: READ_ONLY,
    },
    async ({ query, source, area, doc_type, lang, date_from, date_to, limit, offset }) => {
      try {
        needMirror();
        const q = query?.trim() || undefined;
        const filters = [
          source?.length ? source.map(sourceName).join(" + ") : null,
          area ?? null,
          doc_type ? `type contains "${doc_type}"` : null,
          lang ?? null,
          date_from || date_to ? `issued ${date_from ?? "…"} – ${date_to ?? "…"}` : null,
        ].filter((f): f is string => Boolean(f));
        const [result, library] = await Promise.all([
          searchMirrorGuidance({ query: q, sources: source, area, docType: doc_type, lang, dateFrom: date_from, dateTo: date_to, limit, offset }),
          // A listing opens with what the library holds: the types are the values of doc_type.
          !q && offset === 0 ? mirrorGuidanceSources().catch(() => null) : Promise.resolve(null),
        ]);
        const shown = library && source?.length ? library.filter((s) => source.includes(s.source as SourceKey)) : library && area ? library.filter((s) => s.area === area) : library;
        return text(formatGuidanceSearch(result, { query: q, limit, offset, filters }, shown));
      } catch (error) {
        return toolFailure(GUIDANCE_LABEL)(error);
      }
    },
  );

  server.registerTool(
    "guidance_get_document",
    {
      title: "Guidance of the authorities: read a document",
      description:
        "Read a guidance document found by guidance_search: one section, a range of pages, or the whole text. A document has parts (the text of its page, its files, language versions) and a part has numbered sections (its headings). Pass id, part and section exactly as the search hit's call gives them to read the passage in its context. With id alone: the document's main part is read (a short one whole, a long one as its outline of sections); where no part is the main one (language versions), the parts are listed. The EUIPO Guidelines are one document of about 2 000 topics: id alone gives its contents, id with section (words of a chapter's heading) that chapter — whole when short — and a topic is read by its part. Long texts come in ~45k-character pages.",
      inputSchema: z.object({
        id: z.string().regex(/^\d{1,18}$/, "The document's id is a number, as guidance_search gives it").describe("The document's id from guidance_search."),
        part: z.string().regex(/^\d{1,18}$/, "The part is a number, as guidance_search gives it").optional().describe("Which part (file, language version) — from a hit's call or from the list of parts."),
        section: z.string().max(300).optional().describe("The number of a section in the part's outline (as a hit gives it), or words of its heading. A section includes its subsections. Without part, in the EUIPO Guidelines: words of a chapter's heading in the contents."),
        pages: z.string().regex(/^\d{1,5}(-\d{1,5})?$/, 'A page or a range, e.g. "12" or "12-18"').optional().describe('Pages of the file (PDF parts only), counted from its first page as "p." in the hits and "[s. N]" in the text count them, e.g. "12-18" — instead of section.'),
        outline: lenientBool(false).describe("true = the part's headings with their sizes instead of text."),
        page: z.number().int().min(1).max(500).optional().describe("Which ~45k-character page of the section, the pages or the whole part (continuation)."),
      }),
      annotations: READ_ONLY,
    },
    async ({ id, part, section, pages, outline, page }) => {
      try {
        needMirror();
        if (section && pages) throw new SourceError(GUIDANCE_LABEL, "INPUT_INVALID", "Both section and pages were given.", "Pass one of them.");
        let partId = part;
        // The section within the part read; a section that named a topic of a publication is used up by finding it.
        let inPart = section;
        if (!partId) {
          const doc = await getMirrorGuidanceDoc(id);
          if (!doc) return text(`${GUIDANCE_NOTE}\nThe library holds no document ${id} (the id comes from guidance_search; a document the authority withdrew is no longer served).`);
          if (doc.partCount > doc.parts.length) {
            // A publication of topics: its contents, a chapter, or the one topic the words name.
            if (pages) throw new SourceError(GUIDANCE_LABEL, "INPUT_INVALID", "This publication has no pages: it is read by topic.", `Pass part (from a search hit or the contents) or section (a chapter's heading): guidance_get_document id: ${id}.`);
            const contents = await mirrorGuidanceContents(id, outline ? undefined : section);
            if (!contents) return text(`${GUIDANCE_NOTE}\nThe library holds no document ${id}.`);
            if (!contents.topic) return text(formatGuidanceContents(contents, { section }));
            partId = contents.topic;
            inPart = undefined;
          } else {
            const main = mainPart(doc);
            if (!main) return text(formatGuidanceDoc(doc));
            partId = main;
          }
        }
        const located = Boolean(inPart || pages || page !== undefined);
        let read = await readMirrorGuidancePart(partId, { section: inPart, pages, page: page ?? 1, outline });
        if (!read) return text(`${GUIDANCE_NOTE}\nThe library holds no part ${partId} (it may have been replaced by a newer version of the file): call guidance_get_document id: ${id} for the document's current parts.`);
        // A long part asked for without a place: its outline, not its first 45k characters.
        if (!located && !outline && read.range && read.range.chars > WHOLE_PART_CHARS && read.sections > 1) {
          read = (await readMirrorGuidancePart(partId, { outline: true })) ?? read;
        }
        return text(formatGuidanceRead(read, { id: read.doc.id, section: inPart, pages }));
      } catch (error) {
        return toolFailure(GUIDANCE_LABEL)(error);
      }
    },
  );
}
