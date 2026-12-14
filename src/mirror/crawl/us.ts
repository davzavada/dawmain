import { CookieSession } from "@/src/sources/shared/http";
import {
  buildNalusForm,
  classifyNalusPostBody,
  parseFormState,
  parseNalusAbstract,
  parseNalusDecision,
  parseNalusResults,
  type NalusAbstract,
} from "@/src/sources/nalus";
import type { Queryable } from "../db/client";
import { readCursor, writeCursor, type RunCounts } from "../db/store";
import { SourceStopped, keepRaw, pacedFetch, type Pacer } from "../http";
import { fetchAndStore, newPacer, reportGap, spread, type CrawlContext } from "./workers";
import { mapUs, parseUsPublishedDates, US_PARSER_VERSION, usTextExtras, type UsHit } from "../map/us";

/**
 * ÚS backfill (v1-plan, zdroj 1): Search.aspx by quarter of the decision date
 * (80 rows a page) → the rows give sz, case number, ECLI, dates → per
 * decision GetText.aspx + GetAbstract.aspx (stateless). A quarter is listed
 * whole before any decision is fetched, so the search session never idles
 * while documents download. When the rows collected do not match the
 * banner's total (a cap, a page that came back short), the range is split
 * in half down to single days.
 */

const LABEL = "Ústavní soud (NALUS) – mirror";
const BASE = "https://nalus.usoud.cz/Search";
const PAGE_SIZE = 80;
/** First quarter of the court's decisions. */
export const US_FIRST_QUARTER = "1993Q1";

export { spread };
export type { CrawlContext };

/** Requests per second across all workers (MIRROR_US_RPS; v1-plan default 1, set 4 on 24. 10.). */
export function newUsPacer(rps = 1): Pacer {
  return newPacer(rps);
}

// ---------- quarters ----------

export function quarterRange(q: string): { from: string; to: string } {
  const m = /^(\d{4})Q([1-4])$/.exec(q);
  if (!m) throw new Error(`not a quarter: ${q} (expected e.g. 2024Q1)`);
  const year = Number(m[1]);
  const first = (Number(m[2]) - 1) * 3;
  const from = new Date(Date.UTC(year, first, 1));
  const to = new Date(Date.UTC(year, first + 3, 0));
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}

export function nextQuarter(q: string): string {
  const m = /^(\d{4})Q([1-4])$/.exec(q)!;
  const n = Number(m[2]);
  return n === 4 ? `${Number(m[1]) + 1}Q1` : `${m[1]}Q${n + 1}`;
}

export function currentQuarter(now = new Date()): string {
  return `${now.getUTCFullYear()}Q${Math.floor(now.getUTCMonth() / 3) + 1}`;
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

// ---------- discover ----------

/** All rows of one search (decision date from..to), page by page in one session. */
/** Which date a search range filters: the decision's (backfill) or its publication (daily sync). */
export type DateField = "decided" | "published";

async function searchRange(ctx: CrawlContext, from: string, to: string, by: DateField = "decided"): Promise<{ hits: UsHit[]; total: number }> {
  const session = new CookieSession();
  const formResponse = await pacedFetch(LABEL, ctx.pacer, `${BASE}/Search.aspx`);
  session.absorb(formResponse);
  const state = parseFormState(await formResponse.text());

  const post = await pacedFetch(LABEL, ctx.pacer, `${BASE}/Search.aspx`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: session.header(), referer: `${BASE}/Search.aspx` },
    body: buildNalusForm(state, by === "published" ? { publishedFrom: from, publishedTo: to } : { dateFrom: from, dateTo: to }, PAGE_SIZE).toString(),
    redirect: "manual",
  });
  session.absorb(post);
  if (post.status !== 302) {
    classifyNalusPostBody(await post.text()); // throws unless it is the zero-hits answer
    return { hits: [], total: 0 };
  }
  await post.body?.cancel().catch(() => undefined);

  const hits: UsHit[] = [];
  let total = 0;
  for (let page = 0; ; page++) {
    const response = await pacedFetch(LABEL, ctx.pacer, `${BASE}/Results.aspx${page > 0 ? `?page=${page}` : ""}`, {
      headers: { cookie: session.header(), referer: `${BASE}/Search.aspx` },
    });
    session.absorb(response);
    const html = await response.text();
    const parsed = parseNalusResults(html);
    const published = parseUsPublishedDates(html);
    total = parsed.total ?? 0;
    for (const hit of parsed.hits) {
      if (hit.sz) hits.push({ ...hit, sz: hit.sz, publishedOn: published.get(hit.sz) });
    }
    if (parsed.hits.length === 0 || (page + 1) * PAGE_SIZE >= total) break;
  }
  return { hits, total };
}

/**
 * Every row decided from..to. Splits the range in half — down to single
 * days — while rows and total disagree, and also when its search fails: a
 * quarter's search timed out ten times in a row on the night of 25. 10.
 * (2019Q2) and took the whole run down with it. Only a single day that
 * fails is an error; a 429/403 (SourceStopped) is never split.
 */
export async function discoverUs(ctx: CrawlContext, from: string, to: string, by: DateField = "decided"): Promise<UsHit[]> {
  const days = daysBetween(from, to);
  const halves = async () => {
    const mid = addDays(from, Math.floor(days / 2));
    return [...(await discoverUs(ctx, from, mid, by)), ...(await discoverUs(ctx, addDays(mid, 1), to, by))];
  };
  let found: { hits: UsHit[]; total: number };
  try {
    found = await searchRange(ctx, from, to, by);
  } catch (error) {
    if (error instanceof SourceStopped || days < 1) throw error;
    ctx.log(`us: ${from}..${to}: hledání selhalo (${error instanceof Error ? error.message : String(error)}), dělím interval`);
    return halves();
  }
  const unique = [...new Map(found.hits.map((h) => [h.sz, h])).values()];
  if (unique.length === found.total) return unique;
  if (days < 1) {
    reportGap(ctx, "us", from, `${unique.length} řádků z ${found.total} (nejde dál dělit)`);
    return unique;
  }
  ctx.log(`us: ${from}..${to}: ${unique.length} řádků z ${found.total}, dělím interval`);
  return halves();
}

// ---------- fetch ----------

/** The document `mirror raw` keeps for a decision stored before. */
export const usRawUrl = (sz: string) => `${BASE}/GetText.aspx?sz=${sz}`;

export async function fetchUsDecision(ctx: CrawlContext, hit: UsHit) {
  const url = usRawUrl(hit.sz);
  const { raw, response: textResponse } = await keepRaw(await pacedFetch(LABEL, ctx.pacer, url), url);
  const html = await textResponse.text();
  const decision = parseNalusDecision(html, hit.sz);
  let abstract: NalusAbstract | null = null;
  try {
    const abstractResponse = await pacedFetch(LABEL, ctx.pacer, `${BASE}/GetAbstract.aspx?sz=${hit.sz}`);
    abstract = parseNalusAbstract(await abstractResponse.text());
  } catch (error) {
    if (error instanceof SourceStopped) throw error;
    ctx.log(`us: ${hit.sz}: GetAbstract selhal (${error instanceof Error ? error.message : String(error)}), ukládám bez právní věty`);
  }
  return { ...mapUs(hit, decision, abstract, usTextExtras(html)), raw };
}

// ---------- backfill ----------

export interface UsBackfillOptions {
  /** Only these quarters (pilot); the cursor is left alone. Default: from the cursor to today. */
  quarters?: string[];
  /** At most this many decisions in total, spread evenly over the quarters and within each. */
  limit?: number;
  /** Decisions fetched at once (MIRROR_US_CONCURRENCY); default 1. */
  concurrency?: number;
}

export async function backfillUs(ctx: CrawlContext, options: UsBackfillOptions, counts: RunCounts): Promise<void> {
  const pilot = options.quarters !== undefined;
  let quarters = options.quarters;
  if (!quarters) {
    const cursor = await readCursor<{ next?: string }>(ctx.db, "us");
    const last = currentQuarter();
    quarters = [];
    for (let q = cursor?.next ?? US_FIRST_QUARTER; q <= last; q = nextQuarter(q)) quarters.push(q);
  }
  const perQuarter = options.limit ? Math.ceil(options.limit / quarters.length) : undefined;
  let left = options.limit ?? Infinity;
  for (const q of quarters) {
    if (left <= 0 || ctx.shouldStop?.()) break;
    const { from, to } = quarterRange(q);
    const all = await discoverUs(ctx, from, to);
    const take = perQuarter ? spread(all, Math.min(perQuarter, left)) : all;
    ctx.log(`us: ${q}: ${all.length} rozhodnutí, stahuji ${take.length}`);
    await fetchAndStore(
      ctx,
      {
        source: "us",
        parserVersion: US_PARSER_VERSION,
        items: take,
        id: (h) => h.sz,
        fetch: (h) => fetchUsDecision(ctx, h),
        concurrency: options.concurrency ?? 1,
      },
      counts,
    );
    left -= take.length;
    // A stopped quarter is not done: the next run lists it again and skips what is stored.
    if (ctx.shouldStop?.()) break;
    if (!pilot && !options.limit) await writeCursor(ctx.db, "us", { next: nextQuarter(q) });
  }
}

// ---------- results rows of stored decisions ----------

/**
 * The results rows of decisions the mirror holds, into `source_meta` — the
 * shape mapUs stores. Keys a row does not carry keep what is stored (the
 * registry sign of the decision's own page; a value a thinner row would
 * lose). Where the soudce zpravodaj changes, the decision's judges are read
 * again by the next `mirror judges`. `missing`: rows the mirror does not
 * hold.
 */
export async function storeUsRows(db: Queryable, hits: UsHit[]): Promise<{ changed: number; judges: number; missing: string[] }> {
  if (hits.length === 0) return { changed: 0, judges: 0, missing: [] };
  const rows = [...new Map(hits.map((h) => [h.sz, h])).values()];
  const { rows: res } = await db.query<{ changed: number; judges: number; missing: string[] | null }>(
    `WITH x AS (SELECT sz, meta::jsonb AS meta FROM unnest($1::text[], $2::text[]) AS x(sz, meta)),
          cur AS (SELECT d.id, d.source_meta AS old, coalesce(d.source_meta, '{}'::jsonb) || x.meta AS new
                  FROM mirror.decision d JOIN x ON x.sz = d.source_id WHERE d.source = 'us'),
          upd AS (UPDATE mirror.decision d SET source_meta = cur.new FROM cur
                  WHERE d.id = cur.id AND cur.old IS DISTINCT FROM cur.new
                  RETURNING d.id, (cur.old->>'judge') IS DISTINCT FROM (cur.new->>'judge') AS judge),
          stale AS (UPDATE mirror.judge_state s SET version = 0 FROM upd WHERE s.decision_id = upd.id AND upd.judge RETURNING 1)
     SELECT (SELECT count(*) FROM upd)::int AS changed,
            (SELECT count(*) FROM upd WHERE judge)::int AS judges,
            (SELECT array_agg(x.sz ORDER BY x.sz) FROM x
             WHERE NOT EXISTS (SELECT 1 FROM mirror.decision d WHERE d.source = 'us' AND d.source_id = x.sz)) AS missing`,
    [rows.map((h) => h.sz), rows.map((h) => JSON.stringify(h).replace(/\\u0000/g, ""))],
  );
  return { changed: res[0].changed, judges: res[0].judges, missing: res[0].missing ?? [] };
}

/**
 * `mirror us-rows`: the results row (soudce zpravodaj, citation with the
 * Sbírka number, form) of stored ÚS decisions. The backfill kept none before
 * mapUs stored it, and the text of an older decision seldom says who its
 * zpravodaj was; the row does for every one. Lists quarters like the
 * backfill and downloads no decision. Writes only where a row differs.
 */
export async function fillUsRows(ctx: CrawlContext, quarters: string[], counts: RunCounts): Promise<{ judges: number; missing: number }> {
  let judges = 0;
  let missing = 0;
  for (const q of quarters) {
    if (ctx.shouldStop?.()) break;
    const { from, to } = quarterRange(q);
    const hits = await discoverUs(ctx, from, to);
    const stored = await storeUsRows(ctx.db, hits);
    counts.fetched += hits.length;
    counts.changed += stored.changed;
    judges += stored.judges;
    missing += stored.missing.length;
    await ctx.progress?.(counts);
    const absent = stored.missing.length ? `, v zrcadle chybí ${stored.missing.length} (${stored.missing.slice(0, 5).join(", ")}${stored.missing.length > 5 ? ", …" : ""})` : "";
    ctx.log(`us: řádky ${q} — ${hits.length} ve výpisu, ${stored.changed} doplněno, zpravodaj nově u ${stored.judges}${absent}`);
  }
  return { judges, missing };
}
