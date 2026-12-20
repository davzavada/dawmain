import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { timeout } from "hono/timeout";
import type { Queryable } from "../db/client";
import { mirrorStatus } from "../status";
import { MIRROR_SOURCES, type DecisionType, type MirrorSource } from "../types";
import {
  decisionPage,
  getDecision,
  getImage,
  getImages,
  isMirrorSource,
  searchDecisions,
  UnsupportedSearch,
  type MirrorHit,
  type SearchInput,
  MAX_LIMIT,
  MAX_LIST_OFFSET,
  MAX_OFFSET,
} from "./queries";
import { REGISTRY_RE, SENATE_RE, hasMeta, type CourtClass, type JudgeRoleFilter, type MetaFilters } from "./filters";
import { judgeQuery } from "../judges";
import { OUTCOME_CODES, type OutcomeCode } from "../outcome";
import { renderDecisionHtml } from "./render";
import { CITED_BY_MAX_LIMIT, citedBySummary, decisionsByCaseNumber, factsOfDecisions, linksOfDecision, type DecisionFacts } from "./citations";
import { withoutDuplicates } from "./duplicates";
import { instancesOf } from "./instances";
import { originalOf } from "./original";
import { getGuidanceDoc, guidanceContents, guidanceSources, readGuidancePart, searchGuidance } from "./guidance";
import { GUIDANCE_AREA, GUIDANCE_SOURCES, type GuidanceArea, type GuidanceLang, type GuidanceSource } from "../guidance/types";
import { guidanceRunStatus } from "../guidance/store";
import { esbirkaDetail, esbirkaFragments, esbirkaHistory, searchEsbirka, type EsbirkaMatch } from "./esbirka";
import { MAX_CONTEXT_SECTIONS, esbirkaContext, esbirkaOverview } from "./esbirka-context";
import { esbirkaStatus } from "../esbirka/store";
import { pspDocument, pspPage, searchPspMirror } from "./psp";
import { pspStatus } from "../psp/store";
import { getOdokMaterial, odokForTisk, searchOdok } from "./odok";
import { odokStatus } from "../odok/store";
import {
  ACT_GROUPS,
  ACTS_MAX_LIMIT,
  actCitations,
  suggestActs,
  type ActGroup,
} from "./acts";
import { loadActLookup } from "../legal/lookup";
import type { ActLookup } from "../legal/provisions";
import {
  decisionsByProvision,
  normalizeAct,
  normalizeProvision,
  parseCitation,
  provisionsOfDecision,
} from "./provisions";

/**
 * API v1 of the mirror (v1-plan: jen LAN, bearer token), run as
 * mirror-api.service on LXC `app`, listening on its LAN address only:
 *
 *   GET /v1/by-case?case=&source=   the decisions carrying that sp. zn. / ECLI as their own
 *   GET /v1/search?q=&source=&court=&type=&category=&from=&to=&case=&limit=   (category: NS A–E, "A,B"; source: "ns,nss")
 *       &offset=  &match=all|any|phrase  &newest_by=decided|published  &type=nalez,stanovisko
 *       filters outside the index (./filters.ts): &court_class= &registry= &senate= &area= &published_from= &published_to=
 *       &own_case=  &collection=1 (ÚS: in a Sbírka)  &act=&provision= | &cite=
 *       — without q or case, the filters list the decisions (with `total`)
 *                  &sort=relevance|newest &regional=1 (NSS with the regional courts) &per_source=N (one lane per court)
 *                  &in=vyrok (the words in výroky only)
 *                  &court_code=KSBR,KSBRJI (rozhodnuti.justice.cz court codes, any of them; with source=justice only)
 *   GET /v1/decisions/:source/:id[?page=N | ?format=html | ?format=original]   original: with the court's formatting (decision_raw)
 *   GET /v1/decisions/:source/:id/images/:ord
 *   GET /v1/decisions/:source/:id/provisions        the § / články it cites
 *   GET /v1/decisions/:source/:id/citations[?limit=&offset=&source=]   the decisions it cites, and those citing it
 *   GET /v1/provisions?cite= | act=&provision= [&source=&category=&from=&to=&sort=newest|cited&limit=&offset=]
 *                                                   decisions citing a provision
 *   GET /v1/acts?q=&group=cz|eu|intl&limit=          the act registry, for a picker
 *   GET /v1/esbirka/acts/:collection/:year/:number[?date=]            e-Sbírka's act detail (./esbirka.ts)
 *   GET /v1/esbirka/acts/:collection/:year/:number/history            its versions
 *   GET /v1/esbirka/acts/:collection/:year/:number/fragments?date=&page=   its text, 1000 nodes a page (0-based)
 *   GET /v1/esbirka/acts/:collection/:year/:number/context?date=&sections=par_52,cl_10   §§ in time (./esbirka-context.ts)
 *   GET /v1/esbirka/acts/:collection/:year/:number/overview           the acts that made its wordings, its implementing regulations
 *   GET /v1/esbirka/search?q=&match=all_words|phrase|any_word&exclude=&limit=&offset=
 *                                                   — each in the JSON shape of e-Sbírka's own REST API
 *   GET /v1/psp/page?url=   GET /v1/psp/documents/:idd?from=&to=   GET /v1/psp/search?period=&q=&number=&part=&act=&types=&pending=1&needed=
 *                                                   sněmovní tisky as src/sources/psp.ts reads psp.cz (./psp.ts)
 *   GET /v1/odok/search?q=&type=&author=&status=&act=&open=&from=&to=&limit=&offset=   GET /v1/odok/materials/:pid
 *   GET /v1/odok/tisk?period=&number=                materials of the government (ODok / eKLEP catalogue, ./odok.ts)
 *   GET /v1/status                                  cached: answers with the last count (asOf), recounts after 5 min
 *
 * Every route needs `Authorization: Bearer <MIRROR_API_TOKEN>`. Queries run
 * as mirror_reader with a 5 s statement timeout (the pool's).
 */

const TYPES = new Set<DecisionType>([
  "rozsudek",
  "usneseni",
  "nalez",
  "stanovisko",
  "jine",
]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function tokenMatches(header: string | undefined, token: string): boolean {
  const given = /^Bearer\s+(.+)$/i.exec(header ?? "")?.[1]?.trim();
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

class BadRequest extends Error {}

function categories(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const list = value
    .toUpperCase()
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  if (!list.every((c) => /^[A-E]$/.test(c)))
    throw new BadRequest("category must be A–E, several as A,B");
  return list;
}

/** Court codes of rozhodnuti.justice.cz ("KSBR,KSBRJI", or repeated), compared with the ECLI's court part. */
function courtCodes(values: string[] | undefined, courts: MirrorSource[] | undefined): string[] | undefined {
  const list = (values ?? [])
    .flatMap((v) => v.split(","))
    .map((v) => v.trim().toUpperCase())
    .filter(Boolean);
  if (!list.length) return undefined;
  if (!list.every((c) => /^[A-Z][A-Z0-9]{1,9}$/.test(c)) || list.length > 150)
    throw new BadRequest("court_code must be court codes such as KSBR, several as KSBR,KSBRJI");
  if (courts?.length !== 1 || courts[0] !== "justice")
    throw new BadRequest("court_code needs source=justice");
  return [...new Set(list)];
}

/** One court or several ("ns,nss", or source repeated); none = all. */
function sources(values: string[] | undefined): MirrorSource[] | undefined {
  const list = (values ?? [])
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter(Boolean);
  if (!list.every(isMirrorSource))
    throw new BadRequest(
      "source must be us, ns, nss or justice, several as ns,nss",
    );
  return list.length ? [...new Set(list)] : undefined;
}

/** The BM25 index over decision_text is built and valid (CREATE INDEX CONCURRENTLY leaves it invalid until done). */
async function bm25Ready(db: Queryable, index = "decision_text_bm25"): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class x ON x.oid = i.indexrelid JOIN pg_namespace n ON n.oid = x.relnamespace
                    WHERE n.nspname = 'mirror' AND x.relname = $1 AND i.indisvalid) AS ok`,
    [index],
  );
  return Boolean(rows[0]?.ok);
}

function date(value: string | undefined, name: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (!ISO_DATE.test(value) || Number.isNaN(Date.parse(value)))
    throw new BadRequest(`${name} must be YYYY-MM-DD`);
  return value;
}

/** Status counts are served for 5 min, act citation counts for a day; either may take minutes to recount, not the API's 5 s. */
const STATUS_TTL_MS = 5 * 60_000;
const CITATIONS_TTL_MS = 24 * 3_600_000;
const SLOW_TIMEOUT_MS = 5 * 60_000;
/** The search alone gets 12 s (Glass waits 15) and 64 MB to sort in: without BM25 (index missing) it ranks chunks. */
export const SEARCH_TIMEOUT_MS = 12_000;
const SEARCH_WORK_MEM = "64MB";

/** A search (and a provision search) answers within 14 s, every read within 8 s, or 504. */
export const SEARCH_DEADLINE_MS = 14_000;
export const READ_DEADLINE_MS = 8_000;
/** pg-pool's error when no connection came free within connectionTimeoutMillis. */
/** Documents on one page of a guidance search. */
const GUIDANCE_MAX_LIMIT = 30;
/** Acts on one page of an e-Sbírka search, and how an act is named in its path (sb/2012/89). */
const ESBIRKA_MAX_LIMIT = 50;
/** The pages of psp.cz the mirror keeps, as src/sources/psp.ts addresses them. */
const PSP_PAGE = /^https:\/\/www\.psp\.cz\/sqw\/(?:historie\.sqw\?o=\d{1,2}&t=\d{1,5}|text\/tiskt\.sqw\?O=\d{1,2}&CT=\d{1,5}&CT1=\d{1,3})$/;
const ESBIRKA_ACT = /^[a-z0-9]{1,10}\/\d{4}\/[0-9A-Za-z.-]{1,20}$/;
/** A § or an article as the nodes' paths name it: par_52, par_1830a, cl_10. */
const ESBIRKA_SECTION = /^(?:par|cl)_[0-9a-z]{1,8}$/;

const POOL_WAIT = "timeout exceeded when trying to connect";
/** No connection handed out or taken back for this long while requests wait for one: Postgres may be stuck. */
export const STUCK_MS = 15_000;

/**
 * Whether the error says Postgres cannot be reached or takes no connections:
 * a socket error, class 08 (connection exception), 57P01–57P03 (shut down,
 * starting up), 53300 (too many connections), or the connection dropped or
 * never opened.
 */
export function databaseUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    if (["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE"].includes(code)) return true;
    if (/^08[0-9A-Z]{3}$/.test(code) || ["57P01", "57P02", "57P03", "53300"].includes(code)) return true;
  }
  const message = error instanceof Error ? error.message : "";
  return message.startsWith("Connection terminated");
}

/** Run `fn` on one pooled connection with its own statement timeout (and work_mem); anything but pg's Pool runs it as is. */
async function slow<T>(
  db: Queryable,
  fn: (db: Queryable) => Promise<T>,
  timeoutMs = SLOW_TIMEOUT_MS,
  workMem?: string,
): Promise<T> {
  const pool = db as Queryable & {
    connect?: () => Promise<Queryable & { release(): void; on?(event: "error", listener: () => void): unknown; off?(event: "error", listener: () => void): unknown }>;
  };
  if (typeof pool.connect !== "function") return fn(db);
  const client = await pool.connect();
  // The pool listens for errors only on idle connections: a connection Postgres drops while it is
  // checked out would otherwise end the worker. The query fails on its own, and the pool drops the
  // broken connection when it comes back.
  const quiet = () => undefined;
  client.on?.("error", quiet);
  try {
    await client.query(`SET statement_timeout = ${timeoutMs}`);
    if (workMem) await client.query(`SET work_mem = '${workMem}'`);
    return await fn(client);
  } finally {
    await client.query("RESET statement_timeout").catch(() => undefined);
    if (workMem) await client.query("RESET work_mem").catch(() => undefined);
    client.off?.("error", quiet);
    client.release();
  }
}

/** The last value of `load`, recomputed in the background once older than `ttl`; `get` waits only for the very first. */
function stale<T>(load: () => Promise<T>, ttl: number, name: string) {
  let value: { at: number; data: T } | null = null;
  let loading: Promise<T> | null = null;
  const refresh = () =>
    (loading ??= load()
      .then((data) => {
        value = { at: Date.now(), data };
        return data;
      })
      .finally(() => {
        loading = null;
      }));
  const peek = (): { at: number; data: T } | null => {
    if (!value || Date.now() - value.at > ttl)
      refresh().catch((error) =>
        console.error(`mirror-api: ${name}: ${error}`),
      );
    return value;
  };
  return {
    peek,
    get: async () => peek() ?? { at: Date.now(), data: await refresh() },
  };
}

export function createMirrorApi(options: {
  db: Queryable;
  token: string;
  /** Whether Postgres answers outside the pool (db/client.ts databaseAnswers); without it a full pool is always 504. */
  databaseAnswers?: () => Promise<boolean>;
}): Hono {
  if (options.token.length < 32)
    throw new Error("MIRROR_API_TOKEN must be at least 32 characters");
  const { db } = options;
  const app = new Hono();

  app.use("*", async (c, next) => {
    if (!tokenMatches(c.req.header("authorization"), options.token)) {
      return c.json({ error: "unauthorized" }, 401, {
        "www-authenticate": "Bearer",
      });
    }
    await next();
  });

  // Every route answers before its caller gives up (src/sources/mirror.ts: searches 16 s, reads 10 s;
  // Glass 15 s): a request the caller times out pauses the mirror for every account, a 504 is about
  // this one query. The search's statements may take 12 s, a read's 5 s, a wait for a connection 3 s.
  const late = () => new HTTPException(504, { message: "query timed out" });
  // A wait for a connection is a busy moment while the pool still hands connections out or takes them back.
  // When it has done neither for STUCK_MS and a fresh connection outside it gets no answer either, Postgres
  // stopped answering: 503, which pauses the mirror. The fresh connection is asked at most every 5 s.
  let lastMove = Date.now();
  const moved = () => {
    lastMove = Date.now();
  };
  const pool = db as { on?: (event: string, listener: () => void) => unknown };
  pool.on?.("acquire", moved);
  pool.on?.("release", moved);
  let probe: { at: number; answers: Promise<boolean> } | null = null;
  const stuck = async (): Promise<boolean> => {
    if (!options.databaseAnswers || Date.now() - lastMove <= STUCK_MS) return false;
    if (!probe || Date.now() - probe.at > 5_000) probe = { at: Date.now(), answers: options.databaseAnswers().catch(() => false) };
    return !(await probe.answers);
  };
  app.use("/v1/search", timeout(SEARCH_DEADLINE_MS, late));
  app.use("/v1/provisions", timeout(SEARCH_DEADLINE_MS, late));
  app.use("/v1/decisions/*", timeout(READ_DEADLINE_MS, late));
  app.use("/v1/by-case", timeout(READ_DEADLINE_MS, late));
  app.use("/v1/guidance/search", timeout(SEARCH_DEADLINE_MS, late));
  app.use("/v1/guidance/docs/*", timeout(READ_DEADLINE_MS, late));
  app.use("/v1/guidance/parts/*", timeout(READ_DEADLINE_MS, late));
  app.use("/v1/esbirka/search", timeout(SEARCH_DEADLINE_MS, late));
  app.use("/v1/esbirka/acts/*", timeout(READ_DEADLINE_MS, late));
  app.use("/v1/psp/page", timeout(READ_DEADLINE_MS, late));
  app.use("/v1/psp/documents/*", timeout(READ_DEADLINE_MS, late));
  app.use("/v1/psp/search", timeout(SEARCH_DEADLINE_MS, late));
  app.use("/v1/odok/search", timeout(SEARCH_DEADLINE_MS, late));
  app.use("/v1/odok/materials/*", timeout(READ_DEADLINE_MS, late));
  app.use("/v1/odok/tisk", timeout(READ_DEADLINE_MS, late));

  app.onError(async (error, c) => {
    if (error instanceof BadRequest || error instanceof UnsupportedSearch)
      return c.json({ error: error.message }, 400);
    if (error instanceof HTTPException && error.status === 504)
      return c.json({ error: error.message }, 504);
    // 57014: statement_timeout (5 s, the search 12 s) — the query, not the server, failed;
    // so did a wait for one of the reader pool's busy connections (db/client.ts).
    if (error instanceof Error && error.message === POOL_WAIT && (await stuck())) {
      console.error("mirror-api: database unavailable: the pool has not moved for 15 s and a fresh connection gets no answer");
      return c.json({ error: "database unavailable" }, 503);
    }
    if ((error as { code?: string }).code === "57014" || (error instanceof Error && error.message === POOL_WAIT))
      return c.json({ error: "query timed out" }, 504);
    // Postgres down or refusing connections: the mirror cannot answer anything, and 503 says so
    // (its caller pauses the mirror), where a 500 would be taken for a fault of this one query.
    if (databaseUnavailable(error)) {
      console.error(`mirror-api: database unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return c.json({ error: "database unavailable" }, 503);
    }
    // Class 22, data exception: a value Postgres cannot take (a NUL byte, a malformed number) — the request's fault.
    if (/^22[0-9A-Z]{3}$/.test((error as { code?: string }).code ?? ""))
      return c.json({ error: "a parameter holds a value the database cannot read" }, 400);
    console.error(
      `mirror-api: ${error instanceof Error ? error.stack : String(error)}`,
    );
    return c.json({ error: "internal error" }, 500);
  });

  // Whether the BM25 index is there and valid (rechecked hourly: it is built by hand, CONCURRENTLY).
  const bm25 = stale(() => bm25Ready(db), 3_600_000, "bm25 index");
  bm25.peek();
  const verdictBm25 = stale(() => bm25Ready(db, "decision_verdict_bm25"), 3_600_000, "verdict bm25 index");
  verdictBm25.peek();
  // The registry's names for `cite` on a search, loaded on the first one that needs them.
  let searchLookup: Promise<ActLookup> | null = null;
  app.get("/v1/search", async (c) => {
    const q = c.req.query();
    const courts = sources(c.req.queries("source"));
    // One form or several ("nalez,stanovisko").
    const types = (q.type ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean) as DecisionType[];
    if (!types.every((t) => TYPES.has(t)))
      throw new BadRequest(
        "type must be rozsudek, usneseni, nalez, stanovisko or jine (several: nalez,stanovisko)",
      );
    const offset = q.offset ? Number(q.offset) : undefined;
    // A listing (no words) pages to its end; a ranked search is narrowed instead.
    const maxOffset = q.q?.trim() || q.case?.trim() ? MAX_OFFSET : MAX_LIST_OFFSET;
    if (offset !== undefined && !(Number.isInteger(offset) && offset >= 0 && offset <= maxOffset))
      throw new BadRequest(`offset must be 0–${maxOffset} — narrow the search rather than page deeper`);
    if (q.match && q.match !== "all" && q.match !== "any" && q.match !== "phrase")
      throw new BadRequest("match must be all, any or phrase");
    if (q.newest_by && q.newest_by !== "decided" && q.newest_by !== "published")
      throw new BadRequest("newest_by must be decided or published");
    // The filters outside the BM25 index (./filters.ts).
    const meta: MetaFilters = {};
    if (q.court_class) {
      if (!["nss", "rozsireny", "krajske", "karne"].includes(q.court_class))
        throw new BadRequest("court_class must be nss, rozsireny, krajske or karne");
      meta.courtClass = q.court_class as CourtClass;
    }
    if (q.registry) {
      if (!REGISTRY_RE.test(q.registry.trim())) throw new BadRequest("registry must be a docket registry such as Afs, Azs, Cdo");
      meta.registry = q.registry.trim();
    }
    if (q.senate) {
      if (!SENATE_RE.test(q.senate.trim())) throw new BadRequest("senate must be a senát such as 23, or Pl, I–IV of the Ústavní soud");
      meta.senate = q.senate.trim();
    }
    if (q.area?.trim()) meta.area = q.area.trim().slice(0, 100);
    meta.publishedFrom = date(q.published_from, "published_from");
    meta.publishedTo = date(q.published_to, "published_to");
    if (q.own_case?.trim()) meta.ownCase = q.own_case.trim().slice(0, 120);
    if (q.collection === "1" || q.collection === "true") meta.inCollection = true;
    if (q.judge?.trim()) {
      if (!judgeQuery(q.judge)) throw new BadRequest("judge must be a name: Šimáčková, or Kateřina Šimáčková");
      meta.judge = q.judge.trim().slice(0, 100);
    }
    if (q.outcome?.trim()) {
      const asked = q.outcome.split(",").map((v) => v.trim()).filter(Boolean);
      if (!asked.length || !asked.every((v) => (OUTCOME_CODES as readonly string[]).includes(v)))
        throw new BadRequest(`outcome must be any of ${OUTCOME_CODES.join(", ")} (several: zruseno,zmeneno)`);
      meta.outcomes = asked as OutcomeCode[];
    }
    if (q.judge_role) {
      if (!["predseda", "zpravodaj", "samosoudce"].includes(q.judge_role)) throw new BadRequest("judge_role must be predseda, zpravodaj or samosoudce");
      if (!meta.judge) throw new BadRequest("judge_role needs judge");
      meta.judgeRole = q.judge_role as JudgeRoleFilter;
    }
    if (q.cite?.trim()) {
      searchLookup ??= loadActLookup(db).catch((error) => {
        searchLookup = null;
        throw error;
      });
      const parsed = parseCitation(q.cite.slice(0, 300), await searchLookup);
      if (!parsed) throw new BadRequest("cite: no § or článek found");
      if (!parsed.act) throw new BadRequest("cite: the act was not recognised — give its number (zákona č. 89/2012 Sb.) or use act=");
      meta.act = parsed.act;
      meta.provision = parsed.provision;
    }
    if (q.act) {
      const act = normalizeAct(q.act);
      if (!act) throw new BadRequest("act must be like 89/2012, zak:89/2012 or 32016R0679");
      meta.act = act;
    }
    if (q.provision) {
      const provision = normalizeProvision(q.provision);
      if (!provision) throw new BadRequest("provision must be like par:2913/o1 or § 2913 odst. 1");
      if (!meta.act) throw new BadRequest("provision needs act (or use cite)");
      meta.provision = provision;
    }
    const limit = q.limit ? Number(q.limit) : undefined;
    if (
      limit !== undefined &&
      !(Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT)
    ) {
      throw new BadRequest(`limit must be 1–${MAX_LIMIT}`);
    }
    // Words, a značka, or at least one filter: a call with none of them would list the whole mirror.
    const filtered =
      Boolean(courts?.length || types.length || q.from || q.to || q.category || q.court || c.req.queries("court_code")?.length) || hasMeta(meta);
    if (!q.q?.trim() && !q.case?.trim() && !filtered)
      throw new BadRequest("q, case or a filter (source, dates, type, court, registry, area, act …) is required");
    if (q.sort && q.sort !== "relevance" && q.sort !== "newest")
      throw new BadRequest("sort must be relevance or newest");
    if (q.in && q.in !== "vyrok") throw new BadRequest("in must be vyrok");
    const perSource = q.per_source ? Number(q.per_source) : undefined;
    if (
      perSource !== undefined &&
      !(Number.isInteger(perSource) && perSource >= 1 && perSource <= MAX_LIMIT)
    ) {
      throw new BadRequest(`per_source must be 1–${MAX_LIMIT}`);
    }
    const input: SearchInput = {
      q: q.q?.slice(0, 1000),
      sources: courts,
      court: q.court || undefined,
      courtCodes: courtCodes(c.req.queries("court_code"), courts),
      types: types.length ? types : undefined,
      meta: hasMeta(meta) ? meta : undefined,
      match: (q.match || undefined) as SearchInput["match"],
      offset,
      newestBy: (q.newest_by || undefined) as SearchInput["newestBy"],
      from: date(q.from, "from"),
      to: date(q.to, "to"),
      caseNumber: q.case || undefined,
      categories: categories(q.category),
      regional: q.regional === "1" || q.regional === "true",
      sort: (q.sort || undefined) as SearchInput["sort"],
      in: q.in ? "vyrok" : undefined,
      verdictBm25: verdictBm25.peek()?.data === true,
      limit,
      bm25: bm25.peek()?.data === true,
    };
    const run = (one: SearchInput) =>
      slow(db, (conn) => searchDecisions(conn, one), SEARCH_TIMEOUT_MS, SEARCH_WORK_MEM);
    // Length, citing count and outcome of the hits shown — one more query, and a failure leaves the hits as they are.
    const withFacts = async <T extends MirrorHit>(hits: T[]): Promise<T[]> => {
      try {
        const facts = await factsOfDecisions(db, hits);
        // One decision the court's database holds twice is shown once (./duplicates.ts).
        return withoutDuplicates(hits.map((hit) => ({ ...hit, ...(facts.get(`${hit.source}:${hit.id}`) ?? {}) })));
      } catch (error) {
        console.error(`mirror-api: hit facts: ${error}`);
        return hits;
      }
    };
    const started = performance.now();
    if (perSource !== undefined) {
      // One lane per court, as caselaw_search: a court with many matches does not push the others out.
      const lanes = courts ?? MIRROR_SOURCES;
      const results = await Promise.all(
        lanes.map(async (s) => {
          const one = await run({ ...input, sources: [s], limit: perSource });
          return { ...one, hits: await withFacts(one.hits) };
        }),
      );
      return c.json({
        lanes: Object.fromEntries(lanes.map((s, i) => [s, { hits: results[i].hits, channel: results[i].channel, ...(results[i].phrase ? { phrase: true } : {}) }])),
        terms: results[0]?.terms ?? [],
        identKeys: results[0]?.identKeys ?? [],
        tookMs: Math.round(performance.now() - started),
      });
    }
    const result = await run(input);
    return c.json({
      ...result,
      hits: await withFacts(result.hits),
      tookMs: Math.round(performance.now() - started),
    });
  });

  app.get("/v1/decisions/:source/:id", async (c) => {
    const { source, id } = c.req.param();
    if (!isMirrorSource(source))
      throw new BadRequest("source must be us, ns, nss or justice");
    const decision = await getDecision(db, source, id);
    if (!decision) return c.json({ error: "not found" }, 404);
    const format = c.req.query("format");
    if (format === "html" || format === "original") {
      // original: the court's formatting from decision_raw where it can be read, the plain text otherwise.
      const images = await getImages(db, source, id);
      const formatted = format === "original" ? await originalOf(db, source, id, images) : null;
      return c.html(renderDecisionHtml(decision, images, formatted));
    }
    const page = Number(c.req.query("page") ?? "1");
    if (!(Number.isInteger(page) && page >= 1))
      throw new BadRequest("page must be a positive integer");
    // Page 1 says who cites the decision (a line of the reader's header); a failure costs the line, not the text.
    const citedBy = page === 1 ? await citedBySummary(db, source, id).catch(() => null) : null;
    // And the chain of instances: what it reviews and who reviewed it (given only when there is something to say).
    const chain = page === 1 ? await instancesOf(db, source, id).catch(() => null) : null;
    const instances = chain && (chain.contested.length || chain.reviewedBy.length) ? chain : null;
    return c.json({ ...decisionPage(decision, page), ...(citedBy ? { citedBy } : {}), ...(instances ? { instances } : {}) });
  });

  app.get("/v1/decisions/:source/:id/images/:ord", async (c) => {
    const { source, id, ord } = c.req.param();
    if (!isMirrorSource(source) || !/^\d{1,4}$/.test(ord))
      throw new BadRequest("bad source or image number");
    const image = await getImage(db, source, id, Number(ord));
    if (!image) return c.json({ error: "not found" }, 404);
    return c.body(Buffer.from(image.bytes), 200, {
      "content-type": image.mime,
      etag: `"${image.sha256}"`,
      "cache-control": "private, max-age=86400",
    });
  });

  // The decisions carrying a sp. zn. / ECLI as their own (exact), for the citator's lookup by case number.
  app.get("/v1/by-case", async (c) => {
    const value = c.req.query("case")?.trim();
    if (!value || value.length > 120) throw new BadRequest("case is required (a spisová značka or ECLI, at most 120 characters)");
    const decisions = await decisionsByCaseNumber(db, value, sources(c.req.queries("source")));
    // Length, citing count and outcome, as on a search hit: a značka looked up is read next, and its pages are asked for at once.
    const facts = await factsOfDecisions(db, decisions).catch(() => new Map<string, DecisionFacts>());
    return c.json({ decisions: withoutDuplicates(decisions.map((d) => ({ ...d, ...(facts.get(`${d.source}:${d.id}`) ?? {}) }))) });
  });

  app.get("/v1/decisions/:source/:id/citations", async (c) => {
    const { source, id } = c.req.param();
    if (!isMirrorSource(source))
      throw new BadRequest("source must be us, ns, nss or justice");
    const q = c.req.query();
    const limit = q.limit ? Number(q.limit) : undefined;
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= CITED_BY_MAX_LIMIT))
      throw new BadRequest(`limit must be 1–${CITED_BY_MAX_LIMIT}`);
    const offset = q.offset ? Number(q.offset) : undefined;
    if (offset !== undefined && !(Number.isInteger(offset) && offset >= 0))
      throw new BadRequest("offset must be 0 or more");
    if (q.order && q.order !== "newest" && q.order !== "courts") throw new BadRequest("order must be newest or courts");
    const links = await linksOfDecision(db, source, id, {
      limit,
      offset,
      citedBySource: sources(c.req.queries("source")),
      order: (q.order || undefined) as "newest" | "courts" | undefined,
    });
    if (!links) return c.json({ error: "not found" }, 404);
    return c.json(links);
  });

  app.get("/v1/decisions/:source/:id/provisions", async (c) => {
    const { source, id } = c.req.param();
    if (!isMirrorSource(source))
      throw new BadRequest("source must be us, ns, nss or justice");
    const provisions = await provisionsOfDecision(db, source, id);
    if (!provisions) return c.json({ error: "not found" }, 404);
    return c.json({ provisions });
  });

  // The registry's names, loaded on the first citation that needs them.
  let lookup: Promise<ActLookup> | null = null;
  app.get("/v1/provisions", async (c) => {
    const q = c.req.query();
    let act: string | null = null;
    let provision: string | null = null;
    if (q.cite?.trim()) {
      lookup ??= loadActLookup(db).catch((error) => {
        lookup = null;
        throw error;
      });
      const parsed = parseCitation(q.cite.slice(0, 300), await lookup);
      if (!parsed) throw new BadRequest("cite: no § or článek found");
      if (!parsed.act)
        throw new BadRequest(
          "cite: the act was not recognised — give its number (zákona č. 89/2012 Sb.) or use act=",
        );
      ({ act, provision } = parsed);
    }
    if (q.act) {
      act = normalizeAct(q.act);
      if (!act)
        throw new BadRequest(
          "act must be like 89/2012, zak:89/2012 or 32016R0679",
        );
    }
    if (q.provision) {
      provision = normalizeProvision(q.provision);
      if (!provision)
        throw new BadRequest(
          "provision must be like par:2913/o1 or § 2913 odst. 1",
        );
    }
    if (!act || !provision)
      throw new BadRequest("cite, or act and provision, are required");
    const courts = sources(c.req.queries("source"));
    const limit = q.limit ? Number(q.limit) : 20;
    if (!(Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT))
      throw new BadRequest(`limit must be 1–${MAX_LIMIT}`);
    const offset = q.offset ? Number(q.offset) : 0;
    if (!(Number.isInteger(offset) && offset >= 0 && offset <= 10_000))
      throw new BadRequest("offset must be 0–10000");
    if (q.sort && q.sort !== "newest" && q.sort !== "cited") throw new BadRequest("sort must be newest or cited");
    const started = performance.now();
    const result = await decisionsByProvision(db, {
      act,
      provision,
      sort: (q.sort || undefined) as "newest" | "cited" | undefined,
      sources: courts,
      categories: categories(q.category),
      from: date(q.from, "from"),
      to: date(q.to, "to"),
      limit,
      offset,
    });
    return c.json({
      act,
      provision,
      ...result,
      tookMs: Math.round(performance.now() - started),
    });
  });

  // How many decisions cite each act (a minute over the whole mirror): the picker's order once known.
  const citations = stale(
    () => slow(db, actCitations),
    CITATIONS_TTL_MS,
    "act citations",
  );
  app.get("/v1/acts", async (c) => {
    const q = c.req.query();
    if (!q.q?.trim()) throw new BadRequest("q is required");
    if (q.group && !ACT_GROUPS.includes(q.group as ActGroup))
      throw new BadRequest("group must be cz, eu or intl");
    const limit = q.limit ? Number(q.limit) : undefined;
    if (
      limit !== undefined &&
      !(Number.isInteger(limit) && limit >= 1 && limit <= ACTS_MAX_LIMIT)
    ) {
      throw new BadRequest(`limit must be 1–${ACTS_MAX_LIMIT}`);
    }
    const cited = citations.peek()?.data;
    return c.json({
      acts: await suggestActs(db, {
        q: q.q,
        group: (q.group || undefined) as ActGroup | undefined,
        limit,
        cited,
      }),
    });
  });

  // ── Guidance documents (metodiky a stanoviska úřadů — ./guidance.ts) ──────────────────────
  app.get("/v1/guidance/search", async (c) => {
    const q = c.req.query();
    const sources = (c.req.queries("source") ?? []).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
    if (!sources.every((v) => (GUIDANCE_SOURCES as readonly string[]).includes(v))) throw new BadRequest(`source must be one of ${GUIDANCE_SOURCES.join(", ")}`);
    const areas = new Set<string>(Object.values(GUIDANCE_AREA));
    if (q.area && !areas.has(q.area)) throw new BadRequest(`area must be one of ${[...areas].join(", ")}`);
    if (q.lang && !["cs", "sk", "en"].includes(q.lang)) throw new BadRequest("lang must be cs, sk or en");
    const limit = q.limit ? Number(q.limit) : 10;
    if (!(Number.isInteger(limit) && limit >= 1 && limit <= GUIDANCE_MAX_LIMIT)) throw new BadRequest(`limit must be 1–${GUIDANCE_MAX_LIMIT}`);
    const offset = q.offset ? Number(q.offset) : 0;
    if (!(Number.isInteger(offset) && offset >= 0 && offset <= 5_000)) throw new BadRequest("offset must be 0–5000");
    if ((q.q ?? "").length > 1_000) throw new BadRequest("q must be at most 1000 characters");
    const input = {
      q: q.q,
      sources: sources.length ? (sources as GuidanceSource[]) : undefined,
      area: q.area as GuidanceArea | undefined,
      docType: q.type?.trim() || undefined,
      lang: q.lang as GuidanceLang | undefined,
      from: date(q.from, "from"),
      to: date(q.to, "to"),
      limit,
      offset,
    };
    return c.json(await slow(db, (conn) => searchGuidance(conn, input), SEARCH_TIMEOUT_MS, SEARCH_WORK_MEM));
  });

  // What the library holds changes with the weekly sync: served from the last count.
  const guidanceLibrary = stale(() => guidanceSources(db), STATUS_TTL_MS, "guidance sources");
  app.get("/v1/guidance/sources", async (c) => c.json({ sources: (await guidanceLibrary.get()).data }));

  app.get("/v1/guidance/docs/:id", async (c) => {
    const doc = await getGuidanceDoc(db, c.req.param("id"));
    return doc ? c.json(doc) : c.json({ error: "not found" }, 404);
  });

  // The contents of a publication of topics (EUIPO Guidelines), or one chapter of it — with its text when short.
  app.get("/v1/guidance/docs/:id/contents", async (c) => {
    const under = c.req.query("under")?.trim() || undefined;
    if (under && under.length > 300) throw new BadRequest("under must be at most 300 characters");
    const contents = await guidanceContents(db, c.req.param("id"), under);
    return contents ? c.json(contents) : c.json({ error: "not found" }, 404);
  });

  app.get("/v1/guidance/parts/:id", async (c) => {
    const q = c.req.query();
    const page = q.page ? Number(q.page) : 1;
    if (!(Number.isInteger(page) && page >= 1)) throw new BadRequest("page must be a positive integer");
    let pages: [number, number] | undefined;
    if (q.pages) {
      const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(q.pages.trim());
      if (!m || Number(m[1]) < 1 || (m[2] !== undefined && Number(m[2]) < Number(m[1]))) throw new BadRequest("pages must be a page or a range such as 12-18");
      pages = [Number(m[1]), Number(m[2] ?? m[1])];
    }
    const section = q.section?.trim() || undefined;
    if (section && pages) throw new BadRequest("give section or pages, not both");
    if (section && section.length > 300) throw new BadRequest("section must be at most 300 characters");
    const read = await readGuidancePart(db, c.req.param("id"), { section, pages, page, outline: q.outline === "1" });
    return read ? c.json(read) : c.json({ error: "not found" }, 404);
  });

  // ── Czech legislation (e-Sbírka, ./esbirka.ts) — answered in the shapes of e-Sbírka's REST API ──
  const esbirkaAct = (c: { req: { param(name: string): string } }): string => {
    const id = `${c.req.param("collection")}/${c.req.param("year")}/${c.req.param("number")}`;
    if (!ESBIRKA_ACT.test(id)) throw new BadRequest("the act must be like sb/2012/89");
    return id;
  };
  const esbirkaDate = (value: string | undefined): string | null =>
    value === "0000-00-00" ? value : (date(value, "date") ?? null);
  app.get("/v1/esbirka/acts/:collection/:year/:number", async (c) => {
    const detail = await esbirkaDetail(db, esbirkaAct(c), esbirkaDate(c.req.query("date")));
    return detail ? c.json(detail) : c.json({ error: "not found" }, 404);
  });
  app.get("/v1/esbirka/acts/:collection/:year/:number/history", async (c) => {
    const history = await esbirkaHistory(db, esbirkaAct(c));
    return history ? c.json(history) : c.json({ error: "not found" }, 404);
  });
  app.get("/v1/esbirka/acts/:collection/:year/:number/fragments", async (c) => {
    const q = c.req.query();
    const page = q.page ? Number(q.page) : 0;
    if (!(Number.isInteger(page) && page >= 0 && page <= 10_000)) throw new BadRequest("page must be 0–10000");
    const fragments = await esbirkaFragments(db, esbirkaAct(c), esbirkaDate(q.date), page);
    return fragments ? c.json(fragments) : c.json({ error: "not found" }, 404);
  });
  // What stands around a § in time, and around the act: answers e-Sbírka's API does not have (./esbirka-context.ts).
  app.get("/v1/esbirka/acts/:collection/:year/:number/context", async (c) => {
    const q = c.req.query();
    const sections = (q.sections ?? "").split(",").filter(Boolean);
    if (!sections.length || sections.length > MAX_CONTEXT_SECTIONS || !sections.every((section) => ESBIRKA_SECTION.test(section)))
      throw new BadRequest(`sections must be 1–${MAX_CONTEXT_SECTIONS} of par_N or cl_N, comma-separated`);
    const context = await esbirkaContext(db, esbirkaAct(c), esbirkaDate(q.date), sections);
    return context ? c.json(context) : c.json({ error: "not found" }, 404);
  });
  app.get("/v1/esbirka/acts/:collection/:year/:number/overview", async (c) => {
    const overview = await esbirkaOverview(db, esbirkaAct(c));
    return overview ? c.json(overview) : c.json({ error: "not found" }, 404);
  });
  app.get("/v1/esbirka/search", async (c) => {
    const q = c.req.query();
    if (!q.q?.trim()) throw new BadRequest("q is required");
    if (q.q.length > 1_000 || (q.exclude ?? "").length > 1_000) throw new BadRequest("q and exclude must be at most 1000 characters");
    const match = (q.match || "all_words") as EsbirkaMatch;
    if (!["all_words", "phrase", "any_word"].includes(match)) throw new BadRequest("match must be all_words, phrase or any_word");
    const limit = q.limit ? Number(q.limit) : 10;
    if (!(Number.isInteger(limit) && limit >= 1 && limit <= ESBIRKA_MAX_LIMIT)) throw new BadRequest(`limit must be 1–${ESBIRKA_MAX_LIMIT}`);
    const offset = q.offset ? Number(q.offset) : 0;
    if (!(Number.isInteger(offset) && offset >= 0 && offset <= 10_000)) throw new BadRequest("offset must be 0–10000");
    const cited = citations.peek()?.data;
    const input = { q: q.q, match, exclude: q.exclude || undefined, limit, offset };
    return c.json(await slow(db, (conn) => searchEsbirka(conn, input, cited), SEARCH_TIMEOUT_MS, SEARCH_WORK_MEM));
  });

  // ── Sněmovní tisky (psp.cz, ./psp.ts) — the pages and files the psp_* tools read, as psp.cz serves them ──
  app.get("/v1/psp/page", async (c) => {
    const url = c.req.query("url") ?? "";
    if (!PSP_PAGE.test(url)) throw new BadRequest("url must be a historie.sqw or tiskt.sqw address of www.psp.cz");
    const page = await pspPage(db, url);
    return page ? c.json(page) : c.json({ error: "not found" }, 404);
  });
  app.get("/v1/psp/documents/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const from = Number(c.req.query("from") ?? 1);
    const to = Number(c.req.query("to") ?? from + 59);
    if (!(Number.isInteger(id) && id > 0)) throw new BadRequest("id must be a positive integer");
    if (!(Number.isInteger(from) && Number.isInteger(to) && from >= 1 && to >= from && to - from < 60)) throw new BadRequest("from and to must be pages, at most 60 of them");
    const doc = await pspDocument(db, id, [from, to]);
    return doc ? c.json(doc) : c.json({ error: "not found" }, 404);
  });
  app.get("/v1/psp/search", async (c) => {
    const q = c.req.query();
    const int = (name: string, min: number, max: number) => {
      if (q[name] === undefined || q[name] === "") return undefined;
      const value = Number(q[name]);
      if (!(Number.isInteger(value) && value >= min && value <= max)) throw new BadRequest(`${name} must be ${min}–${max}`);
      return value;
    };
    const period = int("period", 1, 99);
    if (period === undefined) throw new BadRequest("period is required");
    if ((q.q ?? "").length > 300 || (q.act ?? "").length > 40) throw new BadRequest("q or act is too long");
    const types = (q.types ?? "").split(",").map((t) => t.trim()).filter(Boolean);
    const input = {
      query: q.q || undefined,
      number: int("number", 1, 99_999),
      part: int("part", 0, 999),
      act: q.act || undefined,
      period,
      types: types.length ? types : undefined,
      onlyPending: q.pending === "1",
      needed: int("needed", 1, 1_000) ?? 100,
    };
    if (!input.query && input.number === undefined && !input.act) throw new BadRequest("q, number or act is required");
    return c.json(await slow(db, (conn) => searchPspMirror(conn, input), SEARCH_TIMEOUT_MS, SEARCH_WORK_MEM));
  });

  // ── Government materials (ODok / eKLEP catalogue, ./odok.ts) ──
  app.get("/v1/odok/search", async (c) => {
    const q = c.req.query();
    const list = (name: string) => (q[name] ?? "").split(",").map((v) => v.trim().toUpperCase()).filter((v) => /^[A-Z0-9]{1,8}$/.test(v));
    const date = (name: string) => {
      const v = q[name];
      if (!v) return undefined;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v))) throw new BadRequest(`${name} must be YYYY-MM-DD`);
      return v;
    };
    const int = (name: string, min: number, max: number, fallback: number) => {
      if (!q[name]) return fallback;
      const value = Number(q[name]);
      if (!(Number.isInteger(value) && value >= min && value <= max)) throw new BadRequest(`${name} must be ${min}–${max}`);
      return value;
    };
    if ((q.q ?? "").length > 300 || (q.author ?? "").length > 120 || (q.act ?? "").length > 40) throw new BadRequest("q, author or act is too long");
    const input = {
      query: q.q || undefined,
      types: list("type"),
      statuses: list("status"),
      author: q.author || undefined,
      act: q.act || undefined,
      openOn: date("open"),
      from: date("from"),
      to: date("to"),
      limit: int("limit", 1, 50, 10),
      offset: int("offset", 0, 10_000, 0),
    };
    return c.json(await slow(db, (conn) => searchOdok(conn, input), SEARCH_TIMEOUT_MS, SEARCH_WORK_MEM));
  });
  app.get("/v1/odok/materials/:pid", async (c) => {
    const pid = c.req.param("pid");
    if (!/^[A-Z0-9]{8,20}$/.test(pid)) throw new BadRequest("pid must be an ODok identifier like KORND34KYGTD");
    const material = await getOdokMaterial(db, pid);
    return material ? c.json(material) : c.json({ error: "not found" }, 404);
  });
  app.get("/v1/odok/tisk", async (c) => {
    const period = Number(c.req.query("period"));
    const number = Number(c.req.query("number"));
    if (!(Number.isInteger(period) && period >= 1 && period <= 99 && Number.isInteger(number) && number >= 1)) throw new BadRequest("period and number are required");
    return c.json({ materials: await odokForTisk(db, period, number) });
  });

  // The counts scan every decision (seconds on the full mirror): served from the last count.
  const status = stale(
    () =>
      slow(db, async (q) => ({
        ...(await mirrorStatus(q)),
        guidance: await guidanceRunStatus(q, GUIDANCE_SOURCES),
        esbirka: await esbirkaStatus(q),
        psp: await pspStatus(q),
        odok: await odokStatus(q),
      })),
    STATUS_TTL_MS,
    "status",
  );
  app.get("/v1/status", async (c) => {
    const { at, data } = await status.get();
    return c.json({ ...data, asOf: new Date(at).toISOString() });
  });

  app.notFound((c) => c.json({ error: "not found" }, 404));
  return app;
}
