import { SourceError, asSourceError } from "./shared/errors";
import { fetchUpstream } from "./shared/http";
import { htmlToText } from "./shared/html";
import { DOCUMENT_TTL_MS, SEARCH_TTL_MS, TtlCache, memoKey } from "./shared/cache";
import { foldText } from "./shared/text";
import type { SkDecision, SkDecisionHit, SkSearchInput, SkSearchPage } from "./slovlex-judikatura";

/**
 * Ústavný súd Slovenskej republiky — the court's own database of decisions
 * (ustavnysud.sk → Rozhodovacia činnosť → Vyhľadávanie rozhodnutí): every
 * decision it publishes, 1993 to today (54 284 on 2026-12-01), with full
 * text. Slov-Lex has the court only in the Zbierka (judikáty), which ends in
 * 2014 — a decision such as II. ÚS 378/2024 exists nowhere else.
 *
 * The page is a Liferay portlet over a keyless JSON API (captured live
 * 2026-12-01, tests/fixtures/ussr/):
 * - POST /o/v1/dms/search — filters in searchFilter.filterNameValue, ANDed:
 *   STRING mkRSAPNumberOfFileNorm (sp. zn.: "II. ÚS 378/2024" and
 *   "ii.us 378/2024" find the same decision, "ÚS 378/2024" all four senates'),
 *   STRING mkECLI, FULLTEXT (plain words are ALL required — three words
 *   found 38, the same joined by AND 38, by OR 17 620; "quotes" = a phrase),
 *   DATE_RANGE mkDateOfDecision {FROM, TO} in ISO. `start` is an offset.
 *   Always newest decision first; the page sends no sort and none is known.
 *   Dates come back as MM/DD/YYYY HH:MM:SS.
 * - POST /o/v1/dms/details {docId} — one hit's record; HTTP 204 for an id
 *   it does not have.
 * - POST /o/v1/dms/content {documentId} — {content: base64 XHTML}, the
 *   decision's text; anonymised passages are runs of non-breaking spaces.
 * - GET /docDownload/{documentId} — the PDF, the only address of a decision
 *   a person can open.
 * A separate opinion (odlišné stanovisko) is a document of its own under
 * the decision's sp. zn., without an ECLI. The Excel export and the bulk
 * ZIP sit behind reCAPTCHA and are not used.
 */

export const USSR = "Ústavný súd SR (ustavnysud.sk)";
export const USSR_COURT = "Ústavný súd SR";

const SITE = "https://www.ustavnysud.sk";
const DOC_TYPE = "USSR_DECISION_MK";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const USSR_ID = new RegExp(`^(?:us:|${SITE.replace(/\./g, "\\.")}/docDownload/|(?:www\\.)?ustavnysud\\.sk/docDownload/)(${UUID})/?$`, "i");

const FIELDS = [
  "id",
  "mkDocumentType",
  "mkRSAPNumberOfFile",
  "mkECLI",
  "mkDateOfDecision",
  "mkDateOfLegalForce",
  "mkFormOfDecision",
  "mkTypeOfProceeding",
  "mkResultOfNegotiation",
  "mkJudgeReporter",
];

export function ussrDocumentUrl(documentId: string): string {
  return `${SITE}/docDownload/${documentId}`;
}

/** The tools' id of a decision of this database: 'us:<uuid>'. */
export function ussrId(documentId: string): string {
  return `us:${documentId.toLowerCase()}`;
}

/** 'us:<uuid>' or the decision's docDownload address → the uuid; anything else → null. Pure. */
export function parseUssrId(raw: string): string | null {
  return USSR_ID.exec(raw.trim())?.[1].toLowerCase() ?? null;
}

/** A spisová značka of the Ústavný súd: 'II. ÚS 378/2024', 'PL. ÚS 21/2014', 'I.ÚS 132/93', 'ÚS 378/2024'. Pure. */
export function isUssrCaseNumber(text: string | undefined): boolean {
  return Boolean(text && /(?:^|[\s.])us\s*\d+\s*\/\s*\d{2,4}/.test(foldText(text)));
}

export function isUssrEcli(text: string | undefined): boolean {
  return Boolean(text && /^\s*ECLI:SK:USSR:/i.test(text));
}

/** `court` names the Ústavný súd SR: 'us', 'ussr', 'Ústavný súd', 'Ústavný súd SR'. Pure. */
export function isUssrCourt(text: string | undefined): boolean {
  return Boolean(text && /^(us|ussr|us sr|ustavny sud( sr| slovenskej republiky)?)$/.test(foldText(text.trim()).replace(/\s+/g, " ")));
}

/** Whether a search that named no database of its own belongs here: it names the court, one of its marks, or one of its ECLIs. Pure. */
export function wantsUssr(input: Pick<SkSearchInput, "court" | "caseNumber" | "ecli">): boolean {
  return isUssrCourt(input.court) || isUssrCaseNumber(input.caseNumber) || isUssrEcli(input.ecli);
}

/** '07/01/2026 00:00:00' (month first) → '2026-07-01'. Pure. */
export function ussrDate(value: unknown): string | undefined {
  const match = typeof value === "string" ? /^(\d{2})\/(\d{2})\/(\d{4})/.exec(value.trim()) : null;
  return match ? `${match[3]}-${match[1]}-${match[2]}` : undefined;
}

/**
 * The search request the page itself would send for these criteria. `page`
 * is 1-based. A search with no filter at all finds nothing there (numFound
 * 0, verified), so a call without criteria — "the court's newest decisions"
 * — asks for everything decided up to `today`. Pure.
 */
export function buildUssrSearchRequest(input: SkSearchInput, page: number, size: number, today: Date = new Date()): { url: string; body: Record<string, unknown> } {
  const filters: Array<Record<string, unknown>> = [];
  if (input.caseNumber?.trim()) filters.push({ type: "STRING", fieldName: "mkRSAPNumberOfFileNorm", fieldValue: input.caseNumber.trim() });
  if (input.ecli?.trim()) filters.push({ type: "STRING", fieldName: "mkECLI", fieldValue: input.ecli.trim() });
  if (input.query?.trim()) filters.push({ type: "FULLTEXT", fieldValue: input.query.trim() });
  if (input.dateFrom || input.dateTo) {
    filters.push({ type: "DATE_RANGE", fieldName: "mkDateOfDecision", fieldValue: { FROM: input.dateFrom ?? null, TO: input.dateTo ?? null } });
  }
  if (!filters.length) filters.push({ type: "DATE_RANGE", fieldName: "mkDateOfDecision", fieldValue: { FROM: null, TO: today.toISOString().slice(0, 10) } });
  return {
    url: `${SITE}/o/v1/dms/search`,
    body: {
      docType: DOC_TYPE,
      start: (page - 1) * size,
      pageSize: size,
      searchFilter: { filterNameValue: filters },
      facetFilter: { facetFilterNameValue: [] },
      facets: [],
      fieldsToReturn: FIELDS,
      clustering: false,
    },
  };
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function list(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.map(str).filter((item): item is string => Boolean(item)))] : [];
}

/** 'Rozhodnutie - Uznesenie o prerušení konania' → 'Uznesenie o prerušení konania'. */
function documentType(record: Record<string, unknown>): string | undefined {
  return (str(record.title) ?? str(record.mkDocumentType))?.replace(/^Rozhodnutie\s*-\s*/i, "") ?? str(record.mkFormOfDecision);
}

function hitOf(record: Record<string, unknown>): SkDecisionHit | null {
  const documentId = str(record.documentId);
  if (!documentId) return null;
  const outcome = list(record.mkResultOfNegotiation).join("; ");
  const proceeding = str(record.mkTypeOfProceeding);
  return {
    id: ussrId(documentId),
    case_number: str(record.mkRSAPNumberOfFile),
    court: USSR_COURT,
    judge: str(record.mkJudgeReporter),
    type: documentType(record),
    title: [outcome, proceeding].filter(Boolean).join(" — ") || undefined,
    decided: ussrDate(record.mkDateOfDecision),
    url: ussrDocumentUrl(documentId),
  };
}

/** The search answer as a result page. A body without `numFound` is drift, not "nothing found". Pure. */
export function parseUssrSearch(json: unknown, page: number, size: number): SkSearchPage {
  const body = json as { numFound?: unknown; documents?: unknown } | null;
  if (!body || typeof body.numFound !== "number" || !Array.isArray(body.documents)) {
    throw new SourceError(USSR, "PARSE_DRIFT", "ustavnysud.sk answered the search with something other than its result list.", "The site's search API has probably changed — run dawmain_probe_sources; the decisions are at ustavnysud.sk → Rozhodovacia činnosť → Vyhľadávanie rozhodnutí.");
  }
  return {
    database: "ustavny",
    total: body.numFound,
    page,
    totalPages: Math.ceil(body.numFound / size),
    hits: body.documents.map((item) => (item !== null && typeof item === "object" ? hitOf(item as Record<string, unknown>) : null)).filter((hit): hit is SkDecisionHit => hit !== null),
  };
}

/** POST one endpoint; null for HTTP 204 or an empty body (the API's "no such document"). */
async function ussrJson(path: string, body: Record<string, unknown>): Promise<unknown> {
  const response = await fetchUpstream(USSR, `${SITE}${path}`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
    // Lookups only: a transient failure may be retried once.
    retry: true,
    timeoutMs: 20_000,
  });
  if (response.status === 204) return null;
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new SourceError(USSR, "UPSTREAM_ERROR", `ustavnysud.sk answered HTTP ${response.status}.`, "Try again in a minute; if it persists, run dawmain_probe_sources.");
  }
  let raw: string;
  try {
    raw = await response.text();
  } catch (error) {
    throw asSourceError(USSR, error);
  }
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new SourceError(USSR, "PARSE_DRIFT", "ustavnysud.sk answered with a non-JSON body.", "The site answered, but not with its API data — run dawmain_probe_sources; retrying will not help.");
  }
}

const searchCache = new TtlCache<SkSearchPage>(SEARCH_TTL_MS);
const decisionCache = new TtlCache<SkDecision>(DOCUMENT_TTL_MS, 24);

/** Search the Ústavný súd's own database, newest decision first. `page` is 1-based. */
export async function searchUssr(input: SkSearchInput, page: number, size: number): Promise<SkSearchPage> {
  const request = buildUssrSearchRequest(input, page, size);
  return searchCache.through(memoKey("ussr-search", request.body), async () => parseUssrSearch(await ussrJson("/o/v1/dms/search", request.body), page, size));
}

/** A line that opens a paragraph of its own: '37. …', 'III.2. …', 'a) …'. */
const PARAGRAPH_START = /^(?:\d{1,3}\.|[IVX]{1,5}\.(?:\d{1,2}\.)?|[a-z]\))\s/;

/**
 * The XHTML of /o/v1/dms/content as text; '' when the site has no text
 * rendition. The rendition keeps the PDF's lines — every line ends in <br/>,
 * an empty line separates blocks — so the lines of a block are joined back
 * into paragraphs (a numbered point starts a new one), and the runs of
 * non-breaking spaces that stand for anonymised names become '[…]'. Pure.
 */
export function ussrContentText(json: unknown): string {
  const encoded = str((json as { content?: unknown } | null)?.content);
  if (!encoded) return "";
  const html = Buffer.from(encoded, "base64")
    .toString("utf8")
    .replace(/(?:&nbsp;|&#160;|\u00a0){3,}/g, " […] ")
    .replace(/<br\s*\/?>\s*/g, "<br/>");
  return htmlToText(html)
    .split(/\n{2,}/)
    .map((block) => {
      const paragraphs: string[] = [];
      for (const line of block.split("\n").map((item) => item.replace(/\s+/g, " ").trim()).filter(Boolean)) {
        if (paragraphs.length && !PARAGRAPH_START.test(line)) paragraphs[paragraphs.length - 1] += ` ${line}`;
        else paragraphs.push(line);
      }
      return paragraphs.join("\n");
    })
    .filter(Boolean)
    .join("\n\n");
}

/** The record of /o/v1/dms/details as a decision's metadata. Pure. */
export function parseUssrDetail(json: unknown, documentId: string): Omit<SkDecision, "text"> {
  const record = json as Record<string, unknown> | null;
  if (!record || typeof record !== "object" || !str(record.documentId)) {
    throw new SourceError(USSR, "NOT_FOUND", `ustavnysud.sk has no decision with the id us:${documentId}.`, "Take the id from sk_judikatura_search (database: \"ustavny\") — it is the 'us:…' value of the hit.");
  }
  const mark = str(record.mkRSAPNumberOfFile);
  return {
    kind: "ustavny",
    id: ussrId(documentId),
    url: ussrDocumentUrl(documentId),
    case_number: mark,
    court: USSR_COURT,
    judge: str(record.mkJudgeReporter),
    type: documentType(record),
    ecli: str(record.mkECLI),
    decided: ussrDate(record.mkDateOfDecision),
    legal_force: ussrDate(record.mkDateOfLegalForce),
    result: list(record.mkResultOfNegotiation).join("; ") || undefined,
    proceeding: str(record.mkTypeOfProceeding),
    references: list(record.mkComplainedLegalRegulation),
    document: { name: mark ? `${mark.replace(/\//g, "_")}.pdf` : undefined, url: ussrDocumentUrl(documentId) },
  };
}

/** One decision: its record and its text, read together. */
export async function getUssrDecision(documentId: string): Promise<SkDecision> {
  return decisionCache.through(memoKey("ussr-decision", documentId), async () => {
    const [detail, content] = await Promise.all([
      ussrJson("/o/v1/dms/details", { docId: documentId, docType: DOC_TYPE }),
      ussrJson("/o/v1/dms/content", { highlightText: "", documentId, docType: DOC_TYPE }),
    ]);
    const meta = parseUssrDetail(detail, documentId);
    const text = ussrContentText(content);
    return {
      ...meta,
      text: text || `(ustavnysud.sk has no text rendition of this document — it is a scan. The PDF: ${meta.url})`,
      format: "html",
    };
  });
}
