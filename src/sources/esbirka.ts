import { getEsbirkaApiBase, getEsbirkaApiKey } from "@/src/mcp/config";
import type { EsbirkaContext, EsbirkaOverview } from "@/src/mirror/api/esbirka-context";
import { MirrorRefusal, getMirrorEsbirka, mirrorConfigured } from "./mirror";
import { SourceError } from "./shared/errors";
import { fetchUpstream } from "./shared/http";
import { htmlToText } from "./shared/html";
import { DOCUMENT_TTL_MS, SEARCH_TTL_MS, TtlCache, memoKey } from "./shared/cache";
import { DOC_PAGE_CHARS } from "./shared/text";
import { noteMirrorFallback } from "./shared/mirror-route";

/**
 * e-Sbírka — the official Czech electronic Collection of Laws.
 *
 * Channels: the Dawmain database's copy of the open data first (see
 * fromMirror below), then the registered public REST API (key in header
 * `esel-api-access-key`). Everything is addressed by
 * `staleUrl` = `/sb/{rok}/{cislo}` optionally + `/{YYYY-MM-DD}` for a time
 * version; as a path parameter it must be percent-encoded whole (slashes too).
 *
 * Endpoints (see docs/research/cz-sources.json for the full spec):
 *   POST /rozsirena-vyhledavani                        full-text search (the
 *        simple /jednoducha-vyhledavani does not require all words)
 *   GET  /dokumenty-sbirky/{enc}                       act metadata
 *   GET  /dokumenty-sbirky/{enc}/historie              time versions
 *   GET  /dokumenty-sbirky/{enc}/fragmenty?cisloStranky=N   text fragments
 * Single-§ retrieval has no REST endpoint: a fragment-page scan finds the §
 * by its designation, with the keyless open-data SPARQL endpoint raced
 * alongside while it answers at all.
 */

const SOURCE = "e-Sbírka";
/**
 * The open-data SPARQL endpoint is another host with its own availability.
 * Its requests are recorded under their own name, so that its refusals (a
 * WAF 403 since 2026-09) never mark e-Sbírka as down on the status page
 * while the REST API answers — racing the scan, its 403 can land last.
 */
const SPARQL_SOURCE = "e-Sbírka open data (SPARQL)";
const SPARQL_ENDPOINT = "https://opendata.eselpoint.gov.cz/sparql";
const ESB = "https://slovník.gov.cz/datový/sbírka/pojem/";
/** Fragment pages the section scan reads, at most, while looking for the § (each page is one request). */
const SECTION_SCAN_MAX_PAGES = 15;
/** Act metadata and version history are near-static — cache 10 min. */
const metadataCache = new TtlCache<unknown>(DOCUMENT_TTL_MS);
const searchCache = new TtlCache<EsbirkaSearchPage>(SEARCH_TTL_MS);
/** Fragment pages back both §-scans and whole-act paging — page N of a long
 * act should not re-download pages the previous call already fetched. */
const fragmentsCache = new TtlCache<EsbirkaFragmentsPage>(DOCUMENT_TTL_MS, 120);
/** How many fragment pages to request concurrently during a §-scan. */
const SECTION_SCAN_BATCH = 5;

export function buildStaleUrl(collection: string, year: number, number: number, date?: string): string {
  return `/${collection}/${year}/${number}${date ? `/${date}` : ""}`;
}

// ---------- upstream fetch (registered API only) ----------

export interface EsbirkaRequest {
  path: string;
  method?: "GET" | "POST";
  body?: unknown;
}

/** Release a body nobody will read — unread, it holds its connection until GC. */
function discard(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

/** The body as a JSON object (or array), or null when it is not JSON at all. */
function parseJsonBody(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ---------- the Dawmain database first (src/mirror/api/esbirka.ts) ----------

/**
 * Where the mirror configured, every read is asked of its copy of e-Sbírka
 * first (the nightly open-data dumps, src/mirror/esbirka): it answers in the
 * API's own JSON, so everything below reads either the same way. The API is
 * asked only for what the copy does not hold — an act or version announced
 * since the last night, a version whose text is not loaded — for a search by
 * date (predmetneDatumOd/Do, which the copy does not answer) and when the
 * copy does not answer at all. Each such reason is noted for the tool call
 * (src/sources/shared/mirror-route) and said in front of its answer. The
 * act's citations come from the API too, without a note (actDetailFetch).
 */
export { withMirrorRoute as withEsbirkaRoute } from "./shared/mirror-route";

/** The copy's path for a REST request, or null for one it does not answer (a search by date). Pure. */
export function mirrorPathOf(request: EsbirkaRequest): string | null {
  if (request.path === "/rozsirena-vyhledavani") {
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (body.predmetneDatumOd || body.predmetneDatumDo) return null;
    const [q, match] =
      typeof body.fulltextUvedenaFraze === "string"
        ? [body.fulltextUvedenaFraze, "phrase"]
        : typeof body.fulltextJednoZeSlov === "string"
          ? [body.fulltextJednoZeSlov, "any_word"]
          : [String(body.fulltextVsechnaSlova ?? ""), "all_words"];
    const size = Number(body.pocet) || 10;
    const qs = new URLSearchParams({ q, match, limit: String(size), offset: String((Number(body.start) || 0) * size) });
    if (typeof body.fulltextNeobsahujeSlova === "string" && body.fulltextNeobsahujeSlova) qs.set("exclude", body.fulltextNeobsahujeSlova);
    return `/search?${qs}`;
  }
  const m = /^\/dokumenty-sbirky\/([^/?]+)(\/historie|\/fragmenty)?(?:\?cisloStranky=(\d+))?$/.exec(request.path);
  if (!m) return null;
  const stale = /^\/([a-z0-9]+)\/(\d{4})\/([0-9A-Za-z.-]+)(?:\/(\d{4}-\d{2}-\d{2}))?$/.exec(decodeURIComponent(m[1]));
  if (!stale) return null;
  const act = `/acts/${stale[1]}/${stale[2]}/${stale[3]}`;
  const date = stale[4];
  if (m[2] === "/historie") return `${act}/history`;
  if (m[2] === "/fragmenty") {
    const qs = new URLSearchParams({ page: m[3] ?? "0" });
    if (date) qs.set("date", date);
    return `${act}/fragments?${qs}`;
  }
  return date ? `${act}?date=${date}` : act;
}

/** What a request reads, for the note: "sb/2012/89", or "the search". */
function requestedOf(request: EsbirkaRequest): string {
  if (request.path === "/rozsirena-vyhledavani") return "the search";
  const m = /^\/dokumenty-sbirky\/([^/?]+)/.exec(request.path);
  return m ? decodeURIComponent(m[1]).replace(/^\//, "") : request.path;
}

/**
 * Why the copy did not answer, for the note the answer carries. The mirror
 * client words its refusals for the courts ("The case-law mirror ran out of
 * time on this query") — over a search of legislation that reads as if case
 * law had been asked (audit 12/2026), so a refusal is worded here. Pure.
 */
export function mirrorFailureNote(error: unknown, requested: string): string {
  if (error instanceof MirrorRefusal) {
    return error.status === 504
      ? `the Dawmain database ran out of time on ${requested}`
      : `the Dawmain database failed on ${requested} (${error.reason})`;
  }
  return `the Dawmain database failed (${error instanceof Error ? error.message : String(error)})`;
}

/** The copy's answer, or undefined when the API must be asked (the reason noted). */
async function fromMirror(request: EsbirkaRequest): Promise<unknown | undefined> {
  if (!mirrorConfigured()) return undefined;
  const path = mirrorPathOf(request);
  if (!path) return undefined;
  try {
    const json = await getMirrorEsbirka(path, path.startsWith("/search"));
    if (json !== null) return json;
    noteMirrorFallback(`the Dawmain database does not hold ${requestedOf(request)}`, "missing");
  } catch (error) {
    noteMirrorFallback(mirrorFailureNote(error, requestedOf(request)), "outage");
  }
  return undefined;
}

/**
 * Only the registered API, with its key. The SPA's keyless gateway
 * (e-sbirka.gov.cz/sbr-cache) answers the same paths, but e-Sbírka's own
 * guidance for automated clients is the keyed API — so there is no fallback:
 * without a key, or with the API down, the tool says so.
 */
async function esbirkaFetch(request: EsbirkaRequest): Promise<unknown> {
  const mirrored = await fromMirror(request);
  if (mirrored !== undefined) return mirrored;
  return esbirkaApiFetch(request);
}

async function esbirkaApiFetch(request: EsbirkaRequest): Promise<unknown> {
  const key = getEsbirkaApiKey();
  if (!key) {
    throw new SourceError(
      SOURCE,
      "UPSTREAM_ERROR",
      "e-Sbírka is not configured on this server (no API key).",
      "Tell the user e-Sbírka is unavailable here for now; cite acts from memory only as unverified, or point them to https://www.e-sbirka.cz.",
    );
  }
  const base = getEsbirkaApiBase();
  const response = await fetchUpstream(SOURCE, `${base}${request.path}`, {
    method: request.method ?? "GET",
    headers: {
      accept: "application/json",
      ...(request.body !== undefined ? { "content-type": "application/json" } : {}),
      "esel-api-access-key": key,
    },
    body: request.body !== undefined ? JSON.stringify(request.body) : undefined,
    // undici strips cookie/authorization across origins but FORWARDS custom
    // headers — a cross-origin 302 would hand our registered API key to the
    // redirect target. Never follow a redirect while carrying the key.
    redirect: "manual",
    // Every request here reads, the search's POST too: a refusal (429) or a
    // hiccup is worth the one retry a GET gets by default.
    retry: true,
  });

  if (response.status === 404) {
    discard(response);
    throw new SourceError(
      SOURCE,
      "NOT_FOUND",
      `e-Sbírka has no document at ${request.path}.`,
      "Check the collection/year/number (e.g. 89/2012 Sb. = year 2012, number 89). For a time version, the date must fall within the act's existence.",
    );
  }
  if (!response.ok) {
    discard(response);
    throw new SourceError(
      SOURCE,
      "UPSTREAM_ERROR",
      `e-Sbírka answered HTTP ${response.status} for ${request.path}.`,
      "Try again; if it persists, run dawmain_probe_sources.",
    );
  }

  // Read first, parse second: a body that stalls or breaks off is a network
  // failure, while a body that arrives but is not JSON is the service
  // answering with something else — a maintenance page. Retrying will not help that.
  const json = parseJsonBody(await response.text());
  if (!json) {
    throw new SourceError(
      SOURCE,
      "PARSE_DRIFT",
      `e-Sbírka answered HTTP ${response.status} with a non-JSON body from ${base}.`,
      "The service answered, but not with its API data — run dawmain_probe_sources; retrying will not help.",
    );
  }
  // Error shape of the API: {"chyby":[{popis}]}
  if (Array.isArray(json.chyby) && json.chyby.length) {
    const popis = (json.chyby as Array<{ popis?: string }>).map((ch) => ch.popis).join("; ");
    throw new SourceError(SOURCE, "UPSTREAM_ERROR", `e-Sbírka rejected the request: ${popis}`, "Adjust the input (identifier or date) and retry.");
  }
  return json;
}

// ---------- parse (pure) ----------

export interface EsbirkaSearchItem {
  staleUrl: string;
  nazev: string;
  kod?: string;
  stav?: string;
  datum?: string;
}

export interface EsbirkaSearchPage {
  total: number;
  items: EsbirkaSearchItem[];
}

export function parseSearch(json: unknown): EsbirkaSearchPage {
  const data = json as { pocetCelkem?: number; seznam?: Array<Record<string, unknown>> };
  if (!Array.isArray(data.seznam)) {
    throw new SourceError(
      SOURCE,
      "PARSE_DRIFT",
      "e-Sbírka search response is missing the 'seznam' array.",
      "The API shape may have changed — run dawmain_probe_sources with include_raw to capture the new shape.",
    );
  }
  return {
    total: typeof data.pocetCelkem === "number" ? data.pocetCelkem : data.seznam.length,
    items: data.seznam.map((item) => ({
      staleUrl: String(item.staleUrl ?? ""),
      nazev: String(item.nazev ?? ""),
      kod: item.kodDokumentuSbirky ? String(item.kodDokumentuSbirky) : undefined,
      stav: item.stavDokumentuSbirky ? String(item.stavDokumentuSbirky) : undefined,
      datum: item.datum ? String(item.datum) : undefined,
    })),
  };
}

export interface EsbirkaActDetail {
  staleUrl: string;
  nazev: string;
  eli?: string;
  uplnaCitace?: string;
  /** "Zákon č. 89/2012 Sb., občanský zákoník ve znění zákona č. 460/2016 Sb., …" — the citation with amendments. */
  uplnaCitaceSNovelami?: string;
  datumCasVyhlaseni?: string;
  datumUcinnostiOd?: string;
  datumUcinnostiZneniOd?: string;
  datumUcinnostiZneniDo?: string;
  typZneni?: string;
  /** The day the act stopped being law, and the act that repealed it ("89/2012 Sb."). */
  datumZruseni?: string;
  rusiciDokument?: string;
}

export function parseActDetail(json: unknown): EsbirkaActDetail {
  const data = json as Record<string, unknown>;
  if (typeof data.nazev !== "string" && typeof data.staleUrl !== "string") {
    throw new SourceError(
      SOURCE,
      "PARSE_DRIFT",
      "e-Sbírka act detail is missing both 'nazev' and 'staleUrl'.",
      "The API shape may have changed — run dawmain_probe_sources with include_raw.",
    );
  }
  const str = (key: string) => (typeof data[key] === "string" ? (data[key] as string) : undefined);
  return {
    staleUrl: str("staleUrl") ?? "",
    nazev: str("nazev") ?? "",
    eli: str("eli"),
    uplnaCitace: str("uplnaCitace"),
    uplnaCitaceSNovelami: str("uplnaCitaceSNovelami"),
    datumCasVyhlaseni: str("datumCasVyhlaseni"),
    datumUcinnostiOd: str("datumUcinnostiOd"),
    datumUcinnostiZneniOd: str("datumUcinnostiZneniOd"),
    datumUcinnostiZneniDo: str("datumUcinnostiZneniDo"),
    typZneni: str("typZneni"),
    datumZruseni: str("datumZruseni"),
    rusiciDokument:
      data.rusiciDokumentSbirky && typeof (data.rusiciDokumentSbirky as Record<string, unknown>).kodDokumentuSbirky === "string"
        ? ((data.rusiciDokumentSbirky as Record<string, unknown>).kodDokumentuSbirky as string)
        : undefined,
  };
}

export interface EsbirkaVersion {
  datumUcinnostiOd?: string;
  datumUcinnostiDo?: string;
  typZneni?: string;
  cisloZneni?: number;
  staleUrl?: string;
}

export function parseHistory(json: unknown): EsbirkaVersion[] {
  const data = json as { historie?: Array<Record<string, unknown>> };
  if (!Array.isArray(data.historie)) return [];
  return data.historie.map((entry) => {
    const str = (key: string) => (typeof entry[key] === "string" ? (entry[key] as string) : undefined);
    return {
      datumUcinnostiOd: str("datumUcinnostiZneniOd") ?? str("datumUcinnostiOd"),
      datumUcinnostiDo: str("datumUcinnostiZneniDo") ?? str("datumUcinnostiDo"),
      typZneni: str("typZneni"),
      cisloZneni: typeof entry.cisloZneni === "number" ? entry.cisloZneni : undefined,
      staleUrl: str("staleUrl"),
    };
  });
}

export interface EsbirkaFragment {
  readonly text: string;
  zkracenaCitace?: string;
  kodTypuFragmentu?: string;
  hloubka?: number;
  /**
   * Structural path: "/eli/cz/sb/2012/89/2026-01-01/dokument/…/oddil_1/par_3006",
   * "…/dokument/novela/cl_1/bod_2" (článek I, bod 2 of an amending act).
   */
  eli?: string;
  /** The footnotes the fragment refers to ("1", "99b") — their text sits at the act's end. */
  notes?: string[];
}

export interface EsbirkaFragmentsPage {
  totalPages: number;
  fragments: EsbirkaFragment[];
}

/**
 * htmlToText without the parser for the many fragments that are plain text
 * ("Základní ustanovení", "71"). Without "<" or "&" there is no markup or
 * entity, and without "\r" (the parser folds CR) or NUL (it replaces it) the
 * parser hands the text back verbatim — leading whitespace it drops, trim()
 * drops too — so only htmlToText's whitespace chain applies. Byte for byte:
 * tested against htmlToText. Pure.
 */
export function fragmentText(xhtml: string): string {
  if (/[<&\r\0]/.test(xhtml)) return htmlToText(xhtml, { cells: " | " });
  return xhtml
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** e-Sbírka's fragment type of a footnote ("poznámka pod čarou"); they close the act. */
const FOOTNOTE_KIND = "PPC";

/** The footnote numbers a fragment's xhtml refers to: `<sup>1</sup>)` → "1". Pure. */
export function footnoteRefs(xhtml: string): string[] {
  const out: string[] = [];
  for (const match of xhtml.matchAll(/<sup>\s*([0-9]{1,4}[a-z]{0,2})\s*<\/sup>\s*\)/g)) {
    if (!out.includes(match[1])) out.push(match[1]);
  }
  return out;
}

/**
 * A fragment whose text is converted from its xhtml only when first read. A
 * fragments page holds ~1 100–1 300 fragments and a §-scan filters them by
 * zkracenaCitace alone, so converting every one up front (a cheerio document
 * each, ~75–120 ms a page) was almost all thrown away. Each fragment still
 * gets its own document: one document for a whole page would let one
 * malformed fragment (an unclosed <table>, <textarea> or comment) swallow the
 * fragments after it. The xhtml is dropped once converted, so a cached page
 * never holds both.
 */
class LazyFragment implements EsbirkaFragment {
  #xhtml: string | undefined;
  #text: string | undefined;
  readonly notes?: string[];

  constructor(
    xhtml: string | undefined,
    readonly zkracenaCitace?: string,
    readonly kodTypuFragmentu?: string,
    readonly hloubka?: number,
    readonly eli?: string,
  ) {
    this.#xhtml = xhtml;
    // A footnote itself (PPC) opens with its own number in <sup> — that is not a reference.
    if (xhtml && kodTypuFragmentu !== FOOTNOTE_KIND && xhtml.includes("<sup>")) {
      const notes = footnoteRefs(xhtml);
      if (notes.length) this.notes = notes;
    }
  }

  get text(): string {
    if (this.#text === undefined) {
      this.#text = this.#xhtml ? fragmentText(this.#xhtml) : "";
      this.#xhtml = undefined;
    }
    return this.#text;
  }
}

export function parseFragments(json: unknown): EsbirkaFragmentsPage {
  const data = json as { seznam?: Array<Record<string, unknown>>; pocetStranek?: number };
  if (!Array.isArray(data.seznam)) {
    throw new SourceError(
      SOURCE,
      "PARSE_DRIFT",
      "e-Sbírka fragments response is missing the 'seznam' array.",
      "The API shape may have changed — run dawmain_probe_sources with include_raw.",
    );
  }
  return {
    totalPages: typeof data.pocetStranek === "number" ? data.pocetStranek : 1,
    fragments: data.seznam.map(
      (fragment) =>
        new LazyFragment(
          typeof fragment.xhtml === "string" ? fragment.xhtml : undefined,
          fragment.zkracenaCitace ? String(fragment.zkracenaCitace) : undefined,
          fragment.kodTypuFragmentu ? String(fragment.kodTypuFragmentu) : undefined,
          typeof fragment.hloubka === "number" ? fragment.hloubka : undefined,
          typeof fragment.eli === "string" ? fragment.eli : undefined,
        ),
    ),
  };
}

// ---------- fetch (I/O) ----------

export interface EsbirkaSearchOptions {
  /** all_words (default) | phrase | any_word — how the query terms combine. */
  match?: "all_words" | "phrase" | "any_word";
  /** Words that must NOT occur. */
  excludeWords?: string;
  dateFrom?: string;
  dateTo?: string;
}

/**
 * Results `offset` … `offset + limit - 1` of the ranking. e-Sbírka's `start`
 * is a PAGE index in pages of `pocet` rows, not a row offset — measured
 * 2026-09: start 1 with pocet 3 answered ranks 4–6 of the pocet-9 ranking,
 * and start 10 with pocet 10 ranks 101–110 (nothing, for a 50-hit query).
 * So a row offset reads the upstream page of `limit` rows it falls in and,
 * when it is not a multiple of `limit`, the next one too, cut to the window.
 * Paging by offset = k·limit stays one request; each upstream page is cached
 * on its own, so a neighbouring window reuses it.
 */
export async function searchActs(
  query: string,
  offset: number,
  limit: number,
  options: EsbirkaSearchOptions = {},
): Promise<EsbirkaSearchPage> {
  const upstreamPage = (index: number) =>
    searchCache.through(memoKey("esbirka-search", [query, options, index, limit]), () =>
      runSearchActs(query, index, limit, options),
    );
  const first = Math.floor(offset / limit);
  const skip = offset % limit;
  if (!skip) return upstreamPage(first);
  const [head, tail] = await Promise.all([upstreamPage(first), upstreamPage(first + 1)]);
  return { total: head.total, items: [...head.items, ...tail.items].slice(skip, skip + limit) };
}

async function runSearchActs(
  query: string,
  pageIndex: number,
  pageSize: number,
  options: EsbirkaSearchOptions,
): Promise<EsbirkaSearchPage> {
  // Always the advanced endpoint. The simple one (/jednoducha-vyhledavani)
  // does NOT require all words: measured, "zvlášť závažným způsobem nájemce"
  // matched 11 361 acts there (sanctions and covid laws on top) and 50 here
  // with fulltextVsechnaSlova — the občanský zákoník among the first five.
  // Name lookups keep their rank ("občanský zákoník" → 89/2012 first).
  const body: Record<string, unknown> = { start: pageIndex, pocet: pageSize, razeni: ["+relevance"] };
  if (options.match === "phrase") body.fulltextUvedenaFraze = query;
  else if (options.match === "any_word") body.fulltextJednoZeSlov = query;
  else body.fulltextVsechnaSlova = query;
  if (options.excludeWords) body.fulltextNeobsahujeSlova = options.excludeWords;
  if (options.dateFrom) body.predmetneDatumOd = options.dateFrom;
  if (options.dateTo) body.predmetneDatumDo = options.dateTo;

  try {
    const json = await esbirkaFetch({ path: "/rozsirena-vyhledavani", method: "POST", body });
    return parseSearch(json);
  } catch (error) {
    // Measured: a phrase carrying "č." and "Sb." got HTTP 500 twice while the
    // service answered everything else — the query, not an outage.
    // A 429 is the API's rate limit, not the query: blaming punctuation sent the reader to rewrite a
    // query that was fine ("zákoník práce" was "refused" in a burst and answered alone).
    if (error instanceof SourceError && error.kind === "UPSTREAM_ERROR" && /\b429\b/.test(error.message)) {
      throw new SourceError(SOURCE, "UPSTREAM_ERROR", error.message, "e-Sbírka limits how many requests it takes at once — the query is fine: call again in a few seconds, with fewer e-Sbírka calls in one turn.");
    }
    if (error instanceof SourceError && error.kind === "UPSTREAM_ERROR") {
      throw new SourceError(
        SOURCE,
        "UPSTREAM_ERROR",
        error.message,
        "e-Sbírka refused this search. It does so for some punctuation inside a query (\"č.\", \"Sb.\", commas) — retry without punctuation or with fewer words; if a plain query fails too, the service is down: run dawmain_probe_sources.",
      );
    }
    throw error;
  }
}

/** The detail of a version; `withCitations` adds the citations, which the copy does not hold (one request to the API). */
export async function getAct(staleUrl: string, withCitations = false): Promise<EsbirkaActDetail> {
  const request = { path: `/dokumenty-sbirky/${encodeURIComponent(staleUrl)}` };
  const json = withCitations
    ? await metadataCache.through(`act+cit:${staleUrl}`, () => actDetailFetch(request))
    : await metadataCache.through(`act:${staleUrl}`, () => esbirkaFetch(request));
  return parseActDetail(json);
}

/**
 * The detail from the copy, with the two citations from the API: the copy
 * does not hold them (e-Sbírka names the issuer in them from a register the
 * open data lack, src/mirror/esbirka/model.ts), so they cost one request. When
 * the API cannot answer, the detail goes without them rather than with a guess.
 */
async function actDetailFetch(request: EsbirkaRequest): Promise<unknown> {
  const mirrored = await fromMirror(request);
  if (mirrored === undefined) return esbirkaApiFetch(request);
  const detail = mirrored as Record<string, unknown>;
  if (typeof detail.uplnaCitace === "string" || !getEsbirkaApiKey()) return mirrored;
  try {
    const live = (await esbirkaApiFetch(request)) as Record<string, unknown>;
    return { ...detail, uplnaCitace: live.uplnaCitace, uplnaCitaceSNovelami: live.uplnaCitaceSNovelami };
  } catch {
    return mirrored;
  }
}

export async function getHistory(staleUrl: string): Promise<EsbirkaVersion[]> {
  const json = await metadataCache.through(`hist:${staleUrl}`, () =>
    esbirkaFetch({ path: `/dokumenty-sbirky/${encodeURIComponent(staleUrl)}/historie` }),
  );
  return parseHistory(json);
}

export async function getFragmentsPage(staleUrl: string, page: number): Promise<EsbirkaFragmentsPage> {
  return fragmentsCache.through(memoKey("esbirka-frag", [staleUrl, page]), async () => {
    const json = await esbirkaFetch({
      path: `/dokumenty-sbirky/${encodeURIComponent(staleUrl)}/fragmenty?cisloStranky=${page}`,
    });
    return parseFragments(json);
  });
}

// ---------- rendering, time versions, whole-act paging ----------

/**
 * The act's text, fragment by fragment. A § opens after a blank line with its
 * own label ("§ 1"); the zkracenaCitace heading ("§ 1 zákona č. 89/2012
 * Sb.") that used to precede it repeated that label at ~25 characters a
 * section. Pure — unit-tested.
 */
export function renderFragments(fragments: EsbirkaFragment[]): string[] {
  const out: string[] = [];
  for (const fragment of fragments) {
    if (!fragment.text) continue;
    out.push(fragment.kodTypuFragmentu === "Paragraf" ? `\n${fragment.text}` : fragment.text);
  }
  return out;
}

/**
 * Cut rendered fragments into pages of at most `max` characters, breaking
 * only between fragments; a single fragment longer than a page is split on
 * its own. Pure — unit-tested.
 */
export function chunkFragments(pieces: string[], max = DOC_PAGE_CHARS): string[] {
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    const text = current.trim();
    if (text) chunks.push(text);
    current = "";
  };
  for (const piece of pieces) {
    if (piece.length > max) {
      flush();
      for (let at = 0; at < piece.length; at += max) {
        const part = piece.slice(at, at + max).trim();
        if (part) chunks.push(part);
      }
      continue;
    }
    if (current && current.length + 1 + piece.length > max) flush();
    current += (current ? "\n" : "") + piece;
  }
  flush();
  return chunks.length ? chunks : [""];
}

export interface ActTextPage {
  text: string;
  page: number;
  totalPages: number;
  /** False while later upstream pages are unread — totalPages is then an estimate. */
  totalPagesExact: boolean;
  hasMore: boolean;
}

/** Upstream fragment pages fetched at once when a deep page needs those before it. */
const FRAGMENT_PAGE_BATCH = 5;

/**
 * Page `page` (1-based) of the whole act, in pages of at most DOC_PAGE_CHARS.
 * e-Sbírka serves fixed fragment pages of ~120 000 characters (the Civil
 * Code has 11); handed out 1:1 one of them overflowed what a client accepts
 * (measured: 120 658 characters in one answer). Every upstream page is cut
 * at fragment boundaries; reaching page N reads the upstream pages before it
 * — cached, so walking on costs nothing new.
 */
export async function getActText(staleUrl: string, page: number): Promise<ActTextPage> {
  const first = await getFragmentsPage(staleUrl, 0);
  const upstreamPages = Math.max(1, first.totalPages);
  const chunksOf = new Map<number, string[]>([[0, chunkFragments(renderFragments(first.fragments))]]);
  // A deep page needs every upstream page before it: fetch them in parallel
  // batches up front instead of one round trip each.
  const perUpstream = Math.max(1, chunksOf.get(0)!.length);
  const lastNeeded = Math.min(upstreamPages - 1, Math.floor((page - 1) / perUpstream));
  for (let from = 1; from <= lastNeeded; from += FRAGMENT_PAGE_BATCH) {
    const batch: number[] = [];
    for (let u = from; u <= Math.min(lastNeeded, from + FRAGMENT_PAGE_BATCH - 1); u++) batch.push(u);
    const pages = await Promise.all(batch.map((u) => getFragmentsPage(staleUrl, u)));
    pages.forEach((result, i) => chunksOf.set(batch[i], chunkFragments(renderFragments(result.fragments))));
  }
  let before = 0;
  for (let u = 0; u < upstreamPages; u++) {
    let chunks = chunksOf.get(u);
    if (!chunks) {
      chunks = chunkFragments(renderFragments((await getFragmentsPage(staleUrl, u)).fragments));
      chunksOf.set(u, chunks);
    }
    const lastUpstream = u === upstreamPages - 1;
    if (page <= before + chunks.length || lastUpstream) {
      // Past the end: the last page, as charPage does.
      const index = Math.min(page - before, chunks.length) - 1;
      const known = before + chunks.length;
      return {
        text: chunks[index],
        page: before + index + 1,
        totalPages: lastUpstream ? known : Math.max(known + 1, Math.round((known / (u + 1)) * upstreamPages)),
        totalPagesExact: lastUpstream,
        hasMore: index < chunks.length - 1 || !lastUpstream,
      };
    }
    before += chunks.length;
  }
  throw new SourceError(SOURCE, "PARSE_DRIFT", `e-Sbírka returned no text pages for ${staleUrl}.`, "Run dawmain_probe_sources.");
}

// ---------- the act around one section ----------

/**
 * How much act there is around a section. A section read alone hides the
 * provisions that govern it from elsewhere in the same act: asked whether
 * § 44 of vyhláška 503/2020 binds a znalecká kancelář, a model read §§ 44–46
 * and argued from the statute, while § 61 — closing the same hlava — says so
 * in one sentence. So a short act travels whole with its section, and a
 * longer one says how long it is.
 */
export interface ActExtent {
  /** The whole act, when it fits one text page (DOC_PAGE_CHARS) — else null. */
  whole: string | null;
  /** Characters of the whole act; null when e-Sbírka serves it in several fragment pages (not read just to count). */
  chars: number | null;
  /** Text pages of the whole-act read; null with `chars`. */
  textPages: number | null;
  /** e-Sbírka's own fragment pages (~1 000 fragments each). */
  fragmentPages: number;
}

const extentCache = new TtlCache<ActExtent>(DOCUMENT_TTL_MS, 60);

/** Costs no request after a section scan — fragment page 0 is cached by it. */
export async function getActExtent(staleUrl: string): Promise<ActExtent> {
  return extentCache.through(memoKey("esbirka-extent", [staleUrl]), async () => {
    const first = await getFragmentsPage(staleUrl, 0);
    const fragmentPages = Math.max(1, first.totalPages);
    if (fragmentPages > 1) return { whole: null, chars: null, textPages: null, fragmentPages };
    const chunks = chunkFragments(renderFragments(first.fragments));
    const chars = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    return { whole: chunks.length === 1 ? chunks[0] : null, chars, textPages: chunks.length, fragmentPages };
  });
}

/** Where a § sits in its act, read from the fragments' structural paths (eli). */
export interface SectionPlace {
  /** The units the § sits in, outermost first: "část 2, hlava 4". */
  path: string;
  /** The innermost unit, alone: "hlava 4". */
  unit: string;
  /** That unit's heading ("ZNALECKÝ POSUDEK"), when the pages read hold it. */
  heading?: string;
  /** Its first and last §, each only when the pages read show where the unit begins / ends. */
  first?: string;
  last?: string;
}

const UNIT_NAMES: Record<string, string> = { cast: "část", hlava: "hlava", dil: "díl", oddil: "oddíl", pododdil: "pododdíl" };

/** The heading that stands above a group of §§ ("Odevzdání bytu" over § 2242 – § 2245 of the Civil Code). */
export interface GroupHeading {
  heading: string;
  /** The § it stands right over: "§ 2242". */
  over: string;
}

/**
 * The group heading nearest above the § whose first fragment is
 * `fragments[hit]`: e-Sbírka's fragment of the type Nadpis_nad in the same
 * unit as the §, with no other unit between. Such a heading belongs to no §
 * — its designation is the unit's — so a § read alone came without it: § 2243
 * of the Civil Code without „Odevzdání bytu“, § 1970 without „Prodlení
 * dlužníka“ (audit 12/2026; the code has 336 of them over 3 106 §§). How far
 * a group reaches the data do not say, so the answer names the § the heading
 * stands over and leaves the rest to the reader — and names no heading at
 * all once a § with a heading of its own stands between it and the § read,
 * or the § read has one: a § with its own heading is not of the group
 * („Základní ustanovení“ over § 2235 is not the heading of § 2239 „Zakázaná
 * ujednání“, nor „Náležitosti rozhodnutí“ over § 68 of the správní řád that
 * of § 71 „Lhůty pro vydání rozhodnutí“). Null when there is none, or when
 * the fragments read do not reach back to where the unit begins. Pure.
 */
export function groupHeading(fragments: EsbirkaFragment[], hit: number): GroupHeading | null {
  const eli = fragments[hit]?.eli;
  if (!eli || !/\/par_[^/]+$/.test(eli)) return null;
  const parent = eli.slice(0, eli.lastIndexOf("/"));
  const parentOf = (fragment: EsbirkaFragment) => fragment.eli?.slice(0, fragment.eli.lastIndexOf("/"));
  for (let i = hit - 1; i >= 0; i--) {
    const fragment = fragments[i];
    // Before the unit's own first fragment: the unit has no group heading above the §.
    if (!fragment.eli?.startsWith(`${parent}/`)) return null;
    // A unit nested between the heading and the §: the heading is not the §'s.
    if (/^(?:cast|hlava|dil|oddil|pododdil)_/.test(fragment.eli.slice(parent.length + 1))) return null;
    if (fragment.kodTypuFragmentu !== "Nadpis_nad" || parentOf(fragment) !== parent) continue;
    // A heading of its own on a § from the heading down to the end of the § read: the group does not reach it.
    for (let j = i + 1; j < fragments.length; j++) {
      const below = fragments[j];
      if (j > hit && !below.eli?.startsWith(`${eli}/`)) break;
      const heading = below.kodTypuFragmentu === "Nadpis_pod" || below.kodTypuFragmentu === "Nadpis_nad";
      // Right under a § of this unit: ".../par_2239/frag_7991077".
      if (heading && below.eli?.startsWith(`${parent}/par_`) && below.eli.slice(parent.length + 1).split("/").length === 2) return null;
    }
    const next = fragments.slice(i + 1, hit + 1).find((f) => f.kodTypuFragmentu === "Paragraf" && parentOf(f) === parent);
    const cited = next?.zkracenaCitace ? CITED_SECTION_RE.exec(next.zkracenaCitace) : null;
    return fragment.text && cited ? { heading: fragment.text, over: `§ ${Number(cited[1])}${cited[2].toLowerCase()}` } : null;
  }
  return null;
}

/**
 * The place of the § whose first fragment is `fragments[hit]`. `fragments`
 * are the consecutive fragment pages read around it; `opensAct` / `closesAct`
 * say whether they reach the act's first / last fragment — a unit touching an
 * edge that is not the act's own may go on beyond it, so that bound stays
 * unnamed. Null for a § outside any část/hlava/díl/oddíl. Pure — unit-tested.
 */
export function sectionPlace(fragments: EsbirkaFragment[], hit: number, opensAct: boolean, closesAct: boolean): SectionPlace | null {
  const segments = fragments[hit]?.eli?.split("/");
  if (!segments) return null;
  const at = segments.indexOf("dokument");
  const par = segments.findIndex((segment) => segment.startsWith("par_"));
  if (at === -1 || par === -1) return null;
  const units: string[] = [];
  let depth = par;
  for (let i = at + 2; i < par; i++) {
    const match = /^(cast|hlava|dil|oddil|pododdil)_(\w+)$/.exec(segments[i]);
    if (!match) {
      // An annex or another container between the units and the §: not a place to name.
      return null;
    }
    units.push(`${UNIT_NAMES[match[1]]} ${match[2]}`);
    depth = i + 1;
  }
  if (!units.length) return null;
  const prefix = segments.slice(0, depth).join("/");
  const within = (fragment: EsbirkaFragment) => fragment.eli === prefix || Boolean(fragment.eli?.startsWith(`${prefix}/`));
  let firstAt = -1;
  let lastAt = -1;
  let own = -1;
  let firstSection: string | undefined;
  let lastSection: string | undefined;
  fragments.forEach((fragment, i) => {
    if (!within(fragment)) return;
    if (firstAt === -1) firstAt = i;
    lastAt = i;
    if (fragment.eli === prefix && own === -1) own = i;
    if (fragment.kodTypuFragmentu === "Paragraf") {
      const cited = fragment.zkracenaCitace ? CITED_SECTION_RE.exec(fragment.zkracenaCitace) : null;
      if (cited) {
        const label = `§ ${Number(cited[1])}${cited[2].toLowerCase()}`;
        firstSection ??= label;
        lastSection = label;
      }
    }
  });
  const place: SectionPlace = { path: units.join(", "), unit: units[units.length - 1] };
  if (own !== -1) {
    const cite = fragments[own].zkracenaCitace;
    const heading = fragments.find(
      (fragment, i) =>
        i > own &&
        i <= lastAt &&
        fragment.kodTypuFragmentu === "Nadpis_pod" &&
        fragment.zkracenaCitace === cite &&
        fragment.eli?.slice(0, fragment.eli.lastIndexOf("/")) === prefix,
    );
    if (heading?.text) place.heading = heading.text;
  }
  // The unit's own opening fragment marks its start; otherwise something of another unit must precede it.
  if (firstSection && (own !== -1 || firstAt > 0 || opensAct)) place.first = firstSection;
  if (lastSection && (lastAt < fragments.length - 1 || closesAct)) place.last = lastSection;
  return place;
}

export interface ActVersion {
  /** Canonical staleUrl of the version, e.g. "/sb/2012/89/2026-01-01". */
  staleUrl: string;
  /** The act's title as promulgated ("Zákon občanský zákoník") — a wrong year or number shows in it at once. */
  title?: string;
  /** The version's key date ("2026-01-01"; "0000-00-00" = as announced). */
  date?: string;
  /** In force from / until (until absent = open-ended). */
  from?: string;
  to?: string;
  /** AKTUALNI, MINULE, BUDOUCI, VYHLASENE… */
  type?: string;
  /**
   * The day the ACT took effect (datumUcinnostiOd) — not the version's `from`:
   * the as-announced version and the versions before effectiveness start on
   * the day of promulgation (89/2012 Sb.: from 2012-03-22, effective 2014-01-01).
   */
  actEffectiveFrom?: string;
  /** The day the act was promulgated (datumCasVyhlaseni). The as-announced version's `from` is that day for all but a few acts (246/2024 Sb.: from 2024-08-01, promulgated 2024-08-16). */
  announced?: string;
  /** The act was repealed on this day (by `repealedBy`, "89/2012 Sb.") — whatever version is read. */
  repealed?: string;
  repealedBy?: string;
}

/**
 * The time version e-Sbírka serves for an act and a date: without a date the
 * one in force today, otherwise the one in force on that date. The REST
 * detail resolves either — /sb/2006/262/2015-06-01 answers as the version
 * /sb/2006/262/2015-01-01 (in force 2015-01-01 – 2015-09-30), /sb/1993/1 as
 * the current one. The open-data "má-poslední-znění" is NOT that: for the
 * Civil Code it points at the version from 2027-01-01, not yet in force.
 */
export async function resolveVersion(
  collection: string,
  year: number,
  number: number,
  date?: string,
): Promise<ActVersion> {
  const requested = buildStaleUrl(collection, year, number, date);
  const detail = await getAct(requested);
  const staleUrl = detail.staleUrl || requested;
  const key = /\/(\d{4}-\d{2}-\d{2})$/.exec(staleUrl)?.[1];
  return {
    staleUrl,
    ...(detail.nazev ? { title: detail.nazev } : {}),
    ...(key ? { date: key } : {}),
    ...(detail.datumUcinnostiZneniOd ? { from: detail.datumUcinnostiZneniOd } : {}),
    ...(detail.datumUcinnostiZneniDo ? { to: detail.datumUcinnostiZneniDo } : {}),
    ...(detail.typZneni ? { type: detail.typZneni } : {}),
    ...(detail.datumUcinnostiOd && /^\d{4}-\d{2}-\d{2}/.test(detail.datumUcinnostiOd) ? { actEffectiveFrom: detail.datumUcinnostiOd.slice(0, 10) } : {}),
    ...(detail.datumCasVyhlaseni && /^\d{4}-\d{2}-\d{2}/.test(detail.datumCasVyhlaseni) ? { announced: detail.datumCasVyhlaseni.slice(0, 10) } : {}),
    ...(detail.datumZruseni ? { repealed: detail.datumZruseni } : {}),
    ...(detail.rusiciDokument ? { repealedBy: detail.rusiciDokument } : {}),
  };
}

/**
 * The version a text read quotes, or null when only its DESCRIPTION failed —
 * the detail answered with an error or an unexpected shape, and the plain
 * staleUrl still reads (the current version, or the one in force on `date`).
 * A missing act or an unreachable service is not that: the text request
 * behind it would wait for, or 404 on, the very same thing a second time.
 */
export async function resolveVersionForRead(
  collection: string,
  year: number,
  number: number,
  date?: string,
): Promise<ActVersion | null> {
  try {
    return await resolveVersion(collection, year, number, date);
  } catch (error) {
    if (error instanceof SourceError && (error.kind === "PARSE_DRIFT" || error.kind === "UPSTREAM_ERROR")) return null;
    throw error;
  }
}

/** Effective dates of published versions not yet in force (BUDOUCI), ascending. */
export async function futureVersions(collection: string, year: number, number: number): Promise<string[]> {
  const history = await getHistory(buildStaleUrl(collection, year, number));
  return history
    .filter((version) => version.typZneni === "BUDOUCI" && version.datumUcinnostiOd)
    .map((version) => version.datumUcinnostiOd as string)
    .sort();
}

// ---------- one § or one článek ----------

/** "§ 12", "§12", "12" → the paragraph number as written after the sign. */
export function normalizeSectionLabel(section: string): string {
  return section.replace(/^§\s*/u, "").trim();
}

export type SectionLabel = { kind: "paragraph"; value: string } | { kind: "article"; value: string };

/**
 * "§ 12", "12", "3a" → a paragraph; "čl. 36", "Čl. I", "článek 10a" → an
 * article (Ústava, Listina, ústavní zákony, the articles of amending acts).
 * The value feeds regexes, so only the shapes Czech acts use pass. Pure.
 */
export function parseSectionLabel(section: string): SectionLabel | null {
  const trimmed = section.trim();
  const article = /^čl(?:ánek)?\.?\s*([0-9]{1,3}[a-z]{0,2}|[ivxlc]{1,8})\.?$/iu.exec(trimmed);
  if (article) {
    const value = /^[ivxlc]+$/i.test(article[1]) ? article[1].toUpperCase() : article[1].toLowerCase();
    return { kind: "article", value };
  }
  // "§ 77 odst. 4 písm. a)" reads § 77: the section is the unit served.
  const paragraph = normalizeSectionLabel(trimmed).replace(/\s+(?:odst|písm|pism|bod|věta|veta)\b.*$/iu, "");
  return /^[0-9]{1,4}[a-z]{0,3}$/i.test(paragraph) ? { kind: "paragraph", value: paragraph } : null;
}

/** "Čl. 36" / "Článek 36" alone on a line — an article heading, never a cross-reference. */
const ARTICLE_LINE_RE = /^(?:Čl\.|ČL\.|Článek)\s*([0-9]{1,3}[a-z]{0,2}|[IVXLC]{1,8})\.?$/u;
/** Headings that close an article: the next part, hlava, oddíl or díl. */
const STRUCTURE_LINE_RE = /^(?:ČÁST|Část|HLAVA|Hlava|ODDÍL|Oddíl|DÍL|Díl|PODODDÍL|Pododdíl)(?:\s|$)/u;

/**
 * One article out of an act's rendered text: from its own "Čl. N" line to
 * the next article or structural heading. `closed` says a following heading
 * was seen — an article cut by the end of the text read so far may go on.
 * Pure — unit-tested.
 */
export function extractArticle(text: string, label: string): { text: string; closed: boolean } | null {
  const lines = text.split("\n");
  const wanted = label.toLowerCase();
  const start = lines.findIndex((line) => ARTICLE_LINE_RE.exec(line.trim())?.[1].toLowerCase() === wanted);
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end].trim();
    if (ARTICLE_LINE_RE.test(line) || STRUCTURE_LINE_RE.test(line)) break;
    end++;
  }
  return { text: lines.slice(start, end).join("\n").trim(), closed: end < lines.length };
}

/** Fragment pages read at most when looking for an article. */
const ARTICLE_SCAN_MAX_PAGES = 20;

/** "I" → "1", "IV" → "4", "10a" → "10a": the number an article's `cl_N` eli segment carries. Pure. */
export function articleSegment(label: string): string {
  if (!/^[IVXLC]+$/.test(label)) return label.toLowerCase();
  const values: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100 };
  let total = 0;
  for (let i = 0; i < label.length; i++) {
    const value = values[label[i]];
    total += value < (values[label[i + 1]] ?? 0) ? -value : value;
  }
  return String(total);
}

/**
 * The article a fragment belongs to: the FIRST `cl_` segment of its eli, and
 * the path above it ("…/dokument/novela/cl_1/bod_2/frag_7971169" → "1" under
 * "…/dokument/novela"). A quoted „Čl. 56 inside point 2 of an amending act
 * sits under cl_1, so it never passes for článek 56. Pure.
 */
function articleOf(eli: string | undefined): { above: string; segment: string } | null {
  if (!eli) return null;
  const parts = eli.split("/");
  const at = parts.findIndex((part) => part.startsWith("cl_"));
  return at === -1 ? null : { above: parts.slice(0, at).join("/"), segment: parts[at].slice(3).toLowerCase() };
}

/**
 * One article. Amending acts carry a structural designation on every
 * fragment (eli …/novela/cl_1/bod_2, Roman I encoded as 1), and e-Sbírka does
 * NOT serve them in text order: in 71/2012 (version 2013-03-08) "Čl. II
 * Účinnost" comes between point 3 and points 4–13 of čl. I, so cutting the
 * text at the next "Čl." line returned 3 of its 13 points. The article is
 * therefore collected by designation wherever its fragments sit, up to the
 * first later page without any of them. Acts without that designation — the
 * Listina lives in /dokument/prilohy/frag_N with the act's own citation — and
 * any article the designation does not find are cut out of the rendered
 * text, from their own "Čl. N" line to the next heading.
 */
async function getArticle(staleUrl: string, label: string): Promise<{ text: string; via: "scan" | "text" } | null> {
  const segment = articleSegment(label);
  const first = await getFragmentsPage(staleUrl, 0);
  const total = Math.min(first.totalPages, ARTICLE_SCAN_MAX_PAGES);
  const read: EsbirkaFragment[][] = [first.fragments];
  // The first article found fixes the part it sits in: should numbering
  // restart in a later part, that one's cl_1 is another article.
  let above: string | undefined;
  const isHit = (fragment: EsbirkaFragment | undefined) => {
    const at = articleOf(fragment?.eli);
    if (!at || at.segment !== segment) return false;
    above ??= at.above;
    return at.above === above;
  };
  const designated = (fragments: EsbirkaFragment[]) => fragments.some((fragment) => articleOf(fragment.eli));

  const hits = first.fragments.filter(isHit);
  let anyDesignation = designated(first.fragments);
  // The article runs to the end of the page read last — the next page surely
  // continues it, so read on in a batch rather than one page at a time.
  let runsOn = hits.length > 0 && isHit(first.fragments.at(-1));
  let closedInText = !anyDesignation && Boolean(extractArticle(renderFragments(first.fragments).join("\n"), label)?.closed);

  for (let next = 1; next < total && !closedInText; ) {
    const size = hits.length && !runsOn ? 1 : FRAGMENT_PAGE_BATCH;
    const batch: number[] = [];
    for (let u = next; u < Math.min(total, next + size); u++) batch.push(u);
    next += batch.length;
    const pages = await Promise.all(batch.map((u) => getFragmentsPage(staleUrl, u)));
    let ended = false;
    for (const { fragments } of pages) {
      read.push(fragments);
      anyDesignation ||= designated(fragments);
      const found = fragments.filter(isHit);
      if (hits.length && !found.length) {
        ended = true;
        break;
      }
      hits.push(...found);
      runsOn = found.length > 0 && isHit(fragments.at(-1));
    }
    if (ended) break;
    if (!hits.length && !anyDesignation) {
      closedInText = Boolean(extractArticle(read.flatMap(renderFragments).join("\n"), label)?.closed);
    }
  }

  if (hits.length) return { text: renderFragments(hits).join("\n").trim(), via: "scan" };
  const found = extractArticle(read.flatMap(renderFragments).join("\n"), label);
  return found?.text ? { text: found.text, via: "text" } : null;
}

function sectionSparql(versionIri: string, paragraph: string): string {
  return `
SELECT ?ord ?ozn ?text WHERE {
  BIND(<${versionIri}> AS ?zneni)
  ?zneni <${ESB}má-fragment-znění> ?fz .
  ?fz <${ESB}má-předka>* ?parent .
  ?parent <${ESB}označení-fragmentu-znění-právního-aktu> ?ozn .
  FILTER(REGEX(STR(?ozn), "^§\\\\s*${paragraph}$"))
  ?fz <${ESB}pořadí-fragmentu-znění-právního-aktu> ?ord .
  ?fz <${ESB}obsahuje-fragment> ?frag .
  ?frag <${ESB}text-fragmentu> ?text .
}
ORDER BY ?ord
LIMIT 500`;
}

/** Best-effort: one short try without a retry — the REST scan runs alongside it anyway. */
const SPARQL_TIMEOUT_MS = 4_000;
/** How long the SPARQL fast path is skipped once it failed to help. */
const SPARQL_BREAKER_MS = 30 * 60 * 1000;
let sparqlBlockedUntil = 0;
/** Definitive SPARQL answers (text, or none for this version and §); failures are not cached. */
const sparqlCache = new TtlCache<{ text: string | null }>(DOCUMENT_TTL_MS);

interface SparqlAnswer {
  text: string | null;
  /** The endpoint answered, with no fragments — as opposed to not answering. */
  empty: boolean;
}

/**
 * The open-data fast path for one §, for an EXACT version (its key date). It
 * is never asked for the "latest" version — that is a future one. In 2026-09
 * it answered no fragments even for canonical version IRIs
 * (…/sb/2012/89/2026-01-01); since then the production deployment gets HTTP
 * 403 "The request is blocked." (Azure Front Door WAF) for this very query.
 * So it never gates the scan, and any failure — or an empty answer for a §
 * the scan then finds — skips it for SPARQL_BREAKER_MS, after which it is
 * asked again. Never rejects.
 */
async function getSectionViaSparql(
  collection: string,
  year: number,
  number: number,
  versionDate: string,
  paragraph: string,
): Promise<SparqlAnswer> {
  // Defence in depth: the tool schema constrains `collection`, but this IRI is
  // interpolated into a SPARQL query — a ">" here would close it and hand the
  // caller control of the triple patterns we send to a .gov.cz endpoint.
  if (!/^[A-Za-z0-9-]{1,8}$/.test(collection)) return { text: null, empty: false };
  const versionIri = `https://opendata.eselpoint.gov.cz/esel-esb/eli/cz/${collection}/${year}/${number}/${versionDate}`;
  try {
    const { text } = await sparqlCache.through(memoKey("esbirka-sparql", [versionIri, paragraph]), async () => {
      const query = sectionSparql(versionIri, paragraph);
      const response = await fetchUpstream(SPARQL_SOURCE, `${SPARQL_ENDPOINT}?query=${encodeURIComponent(query)}`, {
        headers: { accept: "application/sparql-results+json, application/json" },
        timeoutMs: SPARQL_TIMEOUT_MS,
        retry: false,
      });
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok || !contentType.includes("json")) {
        discard(response);
        throw new Error(`SPARQL answered HTTP ${response.status} ${contentType}`);
      }
      const json = (await response.json()) as {
        results?: { bindings?: Array<{ text?: { value?: string } }> };
      };
      const joined = (json.results?.bindings ?? [])
        .map((b) => (b.text?.value ? htmlToText(b.text.value) : ""))
        .filter(Boolean)
        .join("\n");
      return { text: joined || null };
    });
    return { text, empty: !text };
  } catch {
    sparqlBlockedUntil = Date.now() + SPARQL_BREAKER_MS;
    return { text: null, empty: false };
  }
}

/** A § number as a sortable key: § 3 < § 3a < § 3b < § 4. */
interface SectionKey {
  num: number;
  suffix: string;
}

function sectionKey(label: string): SectionKey | null {
  const match = /^([0-9]+)([a-z]*)$/i.exec(label);
  return match ? { num: Number(match[1]), suffix: match[2].toLowerCase() } : null;
}

function compareKeys(a: SectionKey, b: SectionKey): number {
  return a.num - b.num || (a.suffix < b.suffix ? -1 : a.suffix > b.suffix ? 1 : 0);
}

function showKey(key: SectionKey): string {
  return `§ ${key.num}${key.suffix}`;
}

/** The § a fragment belongs to, from its zkracenaCitace ("§ 2913 odst. 1 zákona č. 89/2012 Sb." → 2913). */
const CITED_SECTION_RE = /(?:^|[^0-9a-z])§\s*([0-9]+)([a-z]*)/iu;

/** What one fragment page says about the wanted §. */
interface ScannedPage {
  fragments: EsbirkaFragment[];
  /** Positions of the wanted §'s fragments. */
  hits: number[];
  /** Lowest and highest § the page names; `ordered` = its §§ never go down. */
  min?: SectionKey;
  max?: SectionKey;
  ordered: boolean;
  /** Another § starts after the wanted one's last fragment here, and none sits between its fragments: it ends on this page. */
  ends: boolean;
  /** Nothing of another § precedes its first fragment here: it may have begun on the page before. */
  mayBeginBefore: boolean;
  /** The parts of the act (eli segment after /dokument/: "norma", "prilohy" …) its §-fragments sit in. */
  parts: Set<string>;
}

/** The part of the act a fragment sits in: "…/dokument/norma/cast_1/…/par_5" → "norma"; annexes are "prilohy". */
function partOf(eli: string | undefined): string | undefined {
  if (!eli) return undefined;
  const segments = eli.split("/");
  const at = segments.indexOf("dokument");
  return at === -1 ? undefined : segments[at + 1];
}

function scanPage(fragments: EsbirkaFragment[], sectionRe: RegExp): ScannedPage {
  const hits: number[] = [];
  // Fragments of ANOTHER §: a § heading ("Paragraf") or a citation naming another §.
  const foreign: number[] = [];
  let min: SectionKey | undefined;
  let max: SectionKey | undefined;
  let last: SectionKey | undefined;
  let ordered = true;
  const parts = new Set<string>();
  fragments.forEach((fragment, i) => {
    const cite = fragment.zkracenaCitace;
    const hit = Boolean(cite && sectionRe.test(cite));
    if (hit) hits.push(i);
    const cited = cite ? CITED_SECTION_RE.exec(cite) : null;
    if (cited) {
      const key = { num: Number(cited[1]), suffix: cited[2].toLowerCase() };
      if (last && compareKeys(key, last) < 0) ordered = false;
      last = key;
      if (!min || compareKeys(key, min) < 0) min = key;
      if (!max || compareKeys(key, max) > 0) max = key;
      const part = partOf(fragment.eli);
      if (part) parts.add(part);
    }
    if (!hit && (cited || fragment.kodTypuFragmentu === "Paragraf")) foreign.push(i);
  });
  const firstHit = hits[0];
  const lastHit = hits[hits.length - 1];
  const interleaved = hits.length > 0 && foreign.some((i) => i > firstHit && i < lastHit);
  return {
    fragments,
    hits,
    min,
    max,
    ordered,
    ends: hits.length > 0 && !interleaved && foreign.some((i) => i > lastHit),
    mayBeginBefore: hits.length > 0 && (interleaved || !foreign.some((i) => i < firstHit)),
    parts,
  };
}

/**
 * Where the wanted § can still be, judged from the pages read so far, when
 * none of them holds it: the unread pages between the last one wholly below
 * it and the first one wholly above it; or, when there are none, why it does
 * not exist (in words fit for the answer: where its number would put it among
 * the act's §§, never how the text was loaded); or null when the §§ read do
 * not run in order — then only a linear scan is safe. Pure.
 */
function placeAmong(pages: Map<number, ScannedPage>, target: SectionKey, totalPages: number): number[] | string | null {
  const keyed = [...pages.entries()].filter(([, page]) => page.min && page.max).sort(([a], [b]) => a - b);
  for (const [i, [, page]] of keyed.entries()) {
    if (!page.ordered) return null;
    if (i > 0 && compareKeys(keyed[i - 1][1].max!, page.min!) > 0) return null;
  }
  let lo = -1;
  let hi = totalPages;
  for (const [u, page] of keyed) {
    if (compareKeys(page.max!, target) < 0) lo = u;
    else if (compareKeys(page.min!, target) > 0) {
      hi = u;
      break;
    } else {
      return `it would stand among ${showKey(page.min!)} – ${showKey(page.max!)}, and is not there`;
    }
  }
  if (lo < 0) return null;
  const unread: number[] = [];
  for (let u = lo + 1; u < hi; u++) if (!pages.has(u)) unread.push(u);
  if (unread.length) return unread;
  const below = showKey(pages.get(lo)!.max!);
  return hi === totalPages
    ? `the act's last § is ${below}`
    : `it would stand between ${below} and ${showKey(pages.get(hi)!.min!)}, and is not there`;
}

/** Up to `count` of `pages`, spread evenly — each round of the search narrows the gap several-fold. Pure. */
function spread(pages: number[], count: number): number[] {
  if (pages.length <= count) return pages;
  return Array.from({ length: count }, (_, i) => pages[Math.floor(((i + 1) * pages.length) / (count + 1))]);
}

interface SectionScan {
  text: string | null;
  /** Why the § is not there, where the order of the act's §§ shows it ("the act's last § is § 1100") — for the NOT_FOUND message. */
  absent?: string;
  /** Where the § sits in the act — absent for a § outside any část/hlava/díl. */
  place?: SectionPlace | null;
  /** The group heading nearest above the §, when the fragments read show one. */
  group?: GroupHeading | null;
  /** §§ of the same number with a letter that follow it at once: § 77 → ["77a", "77b"]. */
  lettered?: string[];
  /** The footnotes the § refers to, as the act prints them ("1) Směrnice …"); null when they could not be read. */
  footnotes?: string[] | null;
}

/**
 * One § by its designation (every fragment's zkracenaCitace names its §).
 * Fragment pages are ~1 MB each, so the scan reads as few as it can:
 * - page 0 first; a § that begins and visibly ends there (the next § starts
 *   after it) is done — measured, § 29 of the Civil Code used to read pages
 *   0–5 to learn that page 1 no longer had it;
 * - a § above page 0's last one, when page 0's §§ run in order, is looked
 *   for near the page its number predicts (§ 2913 of the Civil Code: page 0
 *   ends near § 280, so pages 9–10 of 11; it sits on 9) together with the
 *   last page, then between the nearest pages below and above it. A § that
 *   the ordered pages around it show missing, or past the act's end, is
 *   NOT_FOUND after two rounds instead of 15 pages;
 * - anything out of order falls back to the linear scan of pages 1–14 in
 *   parallel batches, as before;
 * - around the first page holding it, the § is read backwards and forwards
 *   until a page shows where it begins and ends, or holds none of it — so no
 *   part of it is left behind, whichever way the page was found.
 */
async function getSectionViaScan(staleUrl: string, paragraph: string): Promise<SectionScan> {
  const sectionRe = new RegExp(`(^|[^0-9a-z])§\\s*${paragraph}(\\s|$|[^0-9a-z])`, "iu");
  const target = sectionKey(paragraph);
  const first = await getFragmentsPage(staleUrl, 0);
  const totalPages = Math.max(1, first.totalPages);
  const pages = new Map<number, ScannedPage>([[0, scanPage(first.fragments, sectionRe)]]);
  const read = async (wanted: number[]) => {
    const fresh = [...new Set(wanted)].filter((u) => u > 0 && u < totalPages && !pages.has(u)).sort((a, b) => a - b);
    const results = await Promise.all(fresh.map((u) => getFragmentsPage(staleUrl, u)));
    results.forEach((result, i) => pages.set(fresh[i], scanPage(result.fragments, sectionRe)));
  };
  /** The lowest page read (below `limit`) that holds the §. */
  const lowestHit = (limit = totalPages) => {
    let lowest: number | undefined;
    for (const [u, page] of pages) if (u < limit && page.hits.length && (lowest === undefined || u < lowest)) lowest = u;
    return lowest;
  };

  let anchor = lowestHit();
  let absent: string | undefined;
  const zero = pages.get(0)!;
  if (
    anchor === undefined &&
    totalPages > 1 &&
    target &&
    zero.ordered &&
    zero.parts.size <= 1 &&
    zero.max &&
    zero.max.num > 0 &&
    compareKeys(target, zero.max) > 0
  ) {
    // A jump skips pages, so it trusts only pages whose §§ sit in the same
    // part of the act as page 0's: an annex numbering its own §§ from 1
    // again could otherwise serve its § N in place of the body's.
    const body = [...zero.parts][0];
    const sameBody = () => body === undefined || [...pages.values()].every((page) => [...page.parts].every((part) => part === body));
    const guess = Math.min(totalPages - 1, Math.max(1, Math.round(target.num / zero.max.num)));
    await read([guess - 1, guess, guess + 1, totalPages - 1]);
    while (sameBody()) {
      anchor = lowestHit();
      if (anchor !== undefined) break;
      const place = placeAmong(pages, target, totalPages);
      if (place === null) break;
      if (typeof place === "string") {
        absent = place;
        break;
      }
      await read(spread(place, SECTION_SCAN_BATCH));
    }
  }
  if (anchor === undefined && absent === undefined) {
    // The linear scan takes the first page holding the § in page order: a
    // page the jump read further on counts only once the scan gets there (and
    // not at all past its cap — it may be an annex's § of the same number).
    const cap = Math.min(totalPages, SECTION_SCAN_MAX_PAGES);
    for (let start = 1; start < cap && anchor === undefined; start += SECTION_SCAN_BATCH) {
      const end = Math.min(start + SECTION_SCAN_BATCH, cap);
      const batch: number[] = [];
      for (let u = start; u < end; u++) batch.push(u);
      await read(batch);
      anchor = lowestHit(end);
    }
  }

  if (anchor === undefined) return { text: null, ...(absent ? { absent } : {}) };

  let from = anchor;
  while (from > 0) {
    if (!pages.has(from - 1)) {
      if (!pages.get(from)!.mayBeginBefore) break;
      await read([from - 1]);
    }
    if (!pages.get(from - 1)!.hits.length) break;
    from -= 1;
  }
  let to = anchor;
  while (to < totalPages - 1) {
    // Once the § visibly ended, a later page's fragments of that number are
    // another § (an annex's, a restarted numbering) — even when the jump
    // happened to read that page already.
    if (pages.get(to)!.ends) break;
    if (!pages.has(to + 1)) await read([to + 1]);
    if (!pages.get(to + 1)!.hits.length) break;
    to += 1;
  }
  const parts: string[] = [];
  for (let u = from; u <= to; u++) {
    const page = pages.get(u)!;
    for (const i of page.hits) parts.push(page.fragments[i].text);
  }
  // The place is judged from every consecutive page read around the §, so a
  // unit that begins on the page before (already read) is seen whole.
  let lo = from;
  while (lo > 0 && pages.has(lo - 1)) lo -= 1;
  let hi = to;
  while (hi < totalPages - 1 && pages.has(hi + 1)) hi += 1;
  const around: EsbirkaFragment[] = [];
  let hit = -1;
  let lastHit = -1;
  const wanted: string[] = [];
  for (let u = lo; u <= hi; u++) {
    const page = pages.get(u)!;
    if (u === from) hit = around.length + page.hits[0];
    if (u >= from && u <= to && page.hits.length) {
      lastHit = around.length + page.hits[page.hits.length - 1];
      for (const i of page.hits) for (const note of page.fragments[i].notes ?? []) if (!wanted.includes(note)) wanted.push(note);
    }
    around.push(...page.fragments);
  }
  const place = hit === -1 ? null : sectionPlace(around, hit, lo === 0, hi === totalPages - 1);
  const group = hit === -1 ? null : groupHeading(around, hit);
  const lettered = target && !target.suffix && lastHit !== -1 ? letteredAfter(around, lastHit, target.num) : [];
  let footnotes: string[] | null = [];
  if (wanted.length) {
    try {
      footnotes = await getFootnotes(staleUrl, wanted, totalPages);
    } catch {
      footnotes = null;
    }
  }
  return { text: parts.join("\n") || null, place, group, lettered, footnotes };
}

/**
 * The §§ "77a", "77b" … that follow § 77 before the next § of another number.
 * A range "§ 76-78" names whole numbers; without these it would skip what
 * lies between them. Pure.
 */
export function letteredAfter(fragments: EsbirkaFragment[], after: number, num: number): string[] {
  const out: string[] = [];
  for (let i = after + 1; i < fragments.length; i++) {
    const fragment = fragments[i];
    if (fragment.kodTypuFragmentu !== "Paragraf") continue;
    const cited = fragment.zkracenaCitace ? CITED_SECTION_RE.exec(fragment.zkracenaCitace) : null;
    if (!cited || Number(cited[1]) !== num || !cited[2]) break;
    const label = `${num}${cited[2].toLowerCase()}`;
    if (!out.includes(label)) out.push(label);
  }
  return out;
}

/** How many fragment pages back from the act's end the footnotes are looked for. */
const FOOTNOTE_PAGES_MAX = 3;

/**
 * The footnotes `wanted`, in that order, from those found under each number
 * (in the act's order). An act can carry two footnotes under one number —
 * 361/2000 Sb. has "34a" twice, to § 3 of 365/2000 Sb. and to § 37 of
 * 56/2001 Sb., and twelve of the twenty main codes have such a pair — and
 * the reference in the provision ("<sup>34a</sup>)") does not say which is
 * meant. The first one alone was the wrong one for § 125c (audit 12/2026),
 * so all of them are given, with a line that says so. Pure.
 */
export function footnoteLines(wanted: string[], found: Map<string, string[]>): string[] {
  const out: string[] = [];
  for (const label of wanted) {
    const texts = [...new Set(found.get(label) ?? [])];
    if (texts.length > 1) {
      out.push(`(This act has ${texts.length} footnotes numbered ${label}. The reference in the text does not say which of them a provision means: all ${texts.length} follow, none is to be taken alone.)`);
    }
    out.push(...texts);
  }
  return out;
}

/**
 * The text of the footnotes `wanted`, in that order. Footnotes are the act's
 * last fragments (type PPC, "pozn. 98 zákona č. …"), so the last fragment
 * pages are read backwards until every wanted one is found or a page holds
 * none. A footnote is not law, but it names the act a provision refers to
 * ("podle zvláštního právního předpisu 5)") and the directive it transposes.
 * Every footnote of a wanted number is kept (footnoteLines).
 */
async function getFootnotes(staleUrl: string, wanted: string[], totalPages: number): Promise<string[]> {
  const found = new Map<string, string[]>();
  // Footnotes of one number need not stand next to each other (618/2006 Sb. numbers the notes of each of its ten
  // annexes from 1), so having one of each wanted number is not the end: while the page just read opens with a
  // footnote, the block of footnotes started on the page before, and that page can hold another of the number.
  let blockBefore = false;
  for (let u = totalPages - 1, read = 0; u >= 0 && read < FOOTNOTE_PAGES_MAX && (found.size < wanted.length || blockBefore); u--, read++) {
    const page = await getFragmentsPage(staleUrl, u);
    const here = new Map<string, string[]>();
    let any = false;
    for (const fragment of page.fragments) {
      if (fragment.kodTypuFragmentu !== FOOTNOTE_KIND) continue;
      any = true;
      const label = footnoteLabel(fragment);
      if (label && wanted.includes(label)) here.set(label, [...(here.get(label) ?? []), fragment.text]);
    }
    if (!any) break;
    // The pages are read backwards: what this one holds stands before what was found already.
    for (const [label, texts] of here) found.set(label, [...texts, ...(found.get(label) ?? [])]);
    blockBefore = page.fragments[0]?.kodTypuFragmentu === FOOTNOTE_KIND;
  }
  return footnoteLines(wanted, found);
}

/** "pozn. 34a zákona č. …" → "34a": the number a footnote goes by. */
function footnoteLabel(fragment: EsbirkaFragment): string | undefined {
  return /^pozn\.\s*([0-9]{1,4}[a-z]{0,2})/iu.exec(fragment.zkracenaCitace ?? "")?.[1]?.toLowerCase();
}

export interface SectionResult {
  text: string;
  via: "sparql" | "scan" | "text";
  /** Where the § sits in the act — only the scan knows, and only for a § inside a část/hlava/díl. */
  place?: SectionPlace | null;
  /** The group heading nearest above the § („Odevzdání bytu“ over § 2242), when the fragments read show one. */
  group?: GroupHeading | null;
  /** §§ of the same number with a letter that follow at once (§ 77 → "77a", "77b"). */
  lettered?: string[];
  /** The footnotes the § refers to; null when they could not be read. */
  footnotes?: string[] | null;
  /** The time version quoted — null only when e-Sbírka's detail did not answer. */
  version: ActVersion | null;
}

/**
 * One § or one article of an act. `resolved` passes a version the caller has
 * already settled (resolveVersionForRead) — the tool does, to fetch the
 * version history alongside the read — so the detail is not asked twice.
 */
export async function getSection(
  collection: string,
  year: number,
  number: number,
  date: string | undefined,
  section: string,
  resolved?: { version: ActVersion | null },
): Promise<SectionResult> {
  const label = parseSectionLabel(section);
  if (!label) {
    throw new SourceError(
      SOURCE,
      "INPUT_INVALID",
      `"${section}" is not a valid section label.`,
      'Pass a section as "§ 12" or just "12" (letter suffixes like "3a" are fine), or an article as "čl. 36" or "čl. I".',
    );
  }
  // Settle WHICH version is being read before reading it: without a date the
  // one in force today — never the latest published one, which may not be
  // in force yet. If the detail does not answer, read what the plain
  // staleUrl serves (the current version, or the one in force on `date`).
  const version = resolved ? resolved.version : await resolveVersionForRead(collection, year, number, date);
  const staleUrl = version?.staleUrl ?? buildStaleUrl(collection, year, number, date);

  if (label.kind === "article") {
    const found = await getArticle(staleUrl, label.value);
    if (found) return { text: found.text, via: found.via, version };
    throw new SourceError(SOURCE, "NOT_FOUND", `${notFoundIn(`čl. ${label.value}`, staleUrl, version)}.`, NOT_FOUND_HINT);
  }

  const paragraph = label.value;
  const sparql =
    // With the copy configured the scan reads local pages in milliseconds: no third party is asked.
    !mirrorConfigured() && version?.date && version.date !== "0000-00-00" && Date.now() >= sparqlBlockedUntil
      ? getSectionViaSparql(collection, year, number, version.date, paragraph)
      : undefined;
  const scan = getSectionViaScan(staleUrl, paragraph);
  let scanned: SectionScan;
  if (sparql) {
    // Whichever answers first with text serves the read; an empty SPARQL
    // answer never ends it — the scan decides then.
    const sparqlText = sparql.then(({ text }) => text ?? new Promise<never>(() => undefined));
    let first: { text: string } | { scanned: SectionScan };
    try {
      first = await Promise.race([sparqlText.then((text) => ({ text })), scan.then((result) => ({ scanned: result }))]);
    } catch (error) {
      // The scan failed; a SPARQL answer can still serve the read.
      const { text } = await sparql;
      if (text) return { text, via: "sparql", version };
      throw error;
    }
    if ("text" in first) {
      scan.catch(() => undefined); // left to finish on its own; its pages are cached for the next read
      return { text: first.text, via: "sparql", version };
    }
    scanned = first.scanned;
    if (scanned.text) {
      // Should SPARQL answer empty for a § the scan found, the fast path is
      // not doing its job — as in 2026-09, before the WAF.
      void sparql.then(({ empty }) => {
        if (empty) sparqlBlockedUntil = Date.now() + SPARQL_BREAKER_MS;
      });
    } else {
      const { text } = await sparql;
      if (text) return { text, via: "sparql", version };
    }
  } else {
    scanned = await scan;
  }
  if (scanned.text) {
    return { text: scanned.text, via: "scan", version, place: scanned.place, group: scanned.group, lettered: scanned.lettered, footnotes: scanned.footnotes };
  }
  throw new SourceError(SOURCE, "NOT_FOUND", `${notFoundIn(`§ ${paragraph}`, staleUrl, version)}${scanned.absent ? ` — ${scanned.absent}` : ""}.`, NOT_FOUND_HINT);
}

/**
 * "§ 2235 is not in /sb/2013/89/0000-00-00 („Sdělení Ministerstva práce …“)".
 * The act's own title stands in the message: 89/2013 Sb. asked for instead
 * of 89/2012 Sb. is a notice on the average wage, and the bare address did
 * not show it (audit 12/2026). Nothing about how the text was loaded — the
 * message used to count fragment pages. Pure.
 */
export function notFoundIn(shown: string, staleUrl: string, version: ActVersion | null): string {
  return `${shown} is not in ${actNamed(staleUrl, version)}`;
}

/** "/sb/2012/89/2026-01-01 („Zákon občanský zákoník“)": the version's address with the act's title, where the detail gave one. Pure. */
export function actNamed(staleUrl: string, version: ActVersion | null): string {
  return `${staleUrl}${version?.title ? ` („${version.title.replace(/\s+/g, " ").trim()}“)` : ""}`;
}

export const NOT_FOUND_HINT =
  "Check the act's year and number against its title; a provision repealed or added by an amendment stands in another time version (esbirka_get_act lists them — pass 'date'). To see what the act holds, read it page by page (omit 'section').";

// ---------- what stands around a provision in time (the copy only) ----------

export type { AmendingAct, ContextPart, EsbirkaContext, EsbirkaOverview, SectionChange, SectionContext, WordingOrigin } from "@/src/mirror/api/esbirka-context";

/** How long a read waits for its context: past that the text goes without it. */
const CONTEXT_WAIT_MS = 4_000;
const contextCache = new TtlCache<unknown>(DOCUMENT_TTL_MS, 120);

/** "§ 52" → "par_52", "čl. II" → "cl_2": a provision as the copy's nodes name it. Pure. */
export function sectionSegment(label: SectionLabel): string {
  return label.kind === "paragraph" ? `par_${label.value.toLowerCase()}` : `cl_${articleSegment(label.value)}`;
}

/**
 * One read of the copy that only adds to an answer: null when there is no
 * copy, when it does not hold the thing, when it failed or took too long.
 * Unlike the reads above nothing is noted and the API is not asked — it has
 * no such answer; the lines built from this are then simply absent.
 */
async function fromCopyOnly<T>(path: string): Promise<T | null> {
  if (!mirrorConfigured()) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CONTEXT_WAIT_MS);
  });
  const read = contextCache.through(memoKey("esbirka-context", [path]), () => getMirrorEsbirka(path)).then(
    (json) => json as T | null,
    () => null,
  );
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Where the provisions `labels` stand in time, for the version read (its key
 * date): since when each reads as it does, when it changed, the acts that
 * made those wordings, where a provision the version lacks is to be found
 * (src/mirror/api/esbirka-context.ts). Null without the copy, for the
 * as-announced wording, and whenever the copy cannot say.
 */
export async function getSectionContext(
  collection: string,
  year: number,
  number: number,
  versionKey: string | undefined,
  labels: SectionLabel[],
): Promise<EsbirkaContext | null> {
  if (!versionKey || versionKey === "0000-00-00" || !labels.length) return null;
  const qs = new URLSearchParams({ date: versionKey, sections: [...new Set(labels.map(sectionSegment))].join(",") });
  return fromCopyOnly<EsbirkaContext>(`/acts/${collection}/${year}/${number}/context?${qs}`);
}

/** The acts that made each wording of an act, and its implementing regulations; null without the copy. */
export async function getActOverview(collection: string, year: number, number: number): Promise<EsbirkaOverview | null> {
  return fromCopyOnly<EsbirkaOverview>(`/acts/${collection}/${year}/${number}/overview`);
}
