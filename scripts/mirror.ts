#!/usr/bin/env -S npx tsx
/**
 * CLI of the case-law mirror (docs/infra/v1-plan.md), run on LXC `app`:
 *
 *   npx tsx scripts/mirror.ts migrate [--dry-run]   apply src/mirror/db/migrations as mirror_owner
 *   npx tsx scripts/mirror.ts raw --source us|ns|nss|justice [--limit N]   the source's own document for decisions stored without it
 *   npx tsx scripts/mirror.ts backfill --source us|ns|nss|justice [--limit N]
 *                       [--quarters 2004Q2 (us)] [--months 2024-03 (nss)] [--days 2025-03-12 (justice)]
 *                                                   without --quarters: from the cursor to today
 *   npx tsx scripts/mirror.ts reindex --source us   rebuild chunks and dissents from the stored text (no network)
 *   npx tsx scripts/mirror.ts dates [--source ns] [--dry-run]  the signature date of decisions the source gave no date (no network)
 *   npx tsx scripts/mirror.ts citations [--source us]  own keys and cited decisions from the stored chunks (no network)
 *   npx tsx scripts/mirror.ts structure [--source us]  sections, numbered paragraphs, headings and výroky from the stored text (no network);
 *                                                      decisions whose sections came out otherwise are stale for outcomes, judges and contested
 *   npx tsx scripts/mirror.ts sync [--source us] [--days 7] [--no-retry]
 *                                                   fetch_queue retry + the last days' publications
 *   npx tsx scripts/mirror.ts acts import [--skip-eu]  act registry from e-Sbírka and Cellar
 *   npx tsx scripts/mirror.ts nss-case-numbers       the značky of stored NSS decisions from the court's record kept with them (no network)
 *   npx tsx scripts/mirror.ts ns-categories [--from 1990-01-01] [--to YYYY-MM-DD] [--days 30]
 *                                                   NS "Kategorie rozhodnutí" of stored decisions from search rows
 *   npx tsx scripts/mirror.ts us-rows [--quarters 1994Q1,2003Q2] [--from 1993Q1] [--to 2026Q4]
 *                                                   ÚS soudce zpravodaj and citation of stored decisions from search rows,
 *                                                   then their judges again (no decision is downloaded)
 *   npx tsx scripts/mirror.ts provisions [--source us] [--limit N]  cited § / články of new, changed or stale decisions
 *   npx tsx scripts/mirror.ts outcomes [--source us] [--limit N]  how new, changed or stale decisions came out (no network)
 *   npx tsx scripts/mirror.ts contested [--source us] [--limit N]  which decisions new, changed or stale decisions review (no network)
 *   npx tsx scripts/mirror.ts judges [--source us] [--limit N] [--pending]  the judges of new, changed or stale decisions (no network);
 *                                                      --pending: again those a fuller dictionary of names may read better
 *                                                   (no network; sync runs it after each source)
 *   npx tsx scripts/mirror.ts guidance sync [--source edpb,uoou,euipo,upv_cz,upv_sk,nukib,nbu_sk] [--limit N] [--refetch]
 *                       [--dry-run] [--cache DIR] [--offline] [--report FILE] [--dump DIR]
 *                                                   metodiky a stanoviska úřadů (src/mirror/guidance): what each source lists now
 *   npx tsx scripts/mirror.ts guidance status       per-source documents, parts, text and originals
 *   npx tsx scripts/mirror.ts guidance reindex [--force]  search passages of parts whose index is missing or stale (no network)
 *   npx tsx scripts/mirror.ts esbirka sync [--dir /srv/mirror-data/esbirka] [--offline] [--limit N] [--only sb/2012/89] [--accept-gone]
 *                                                   the Collection of Laws from e-Sbírka's nightly open data (src/mirror/esbirka):
 *                                                   acts and versions, then the text of versions new or changed
 *   npx tsx scripts/mirror.ts esbirka status | reindex
 *   npx tsx scripts/mirror.ts psp sync [--limit N] [--minutes N] [--only 10/50] [--cache DIR] [--accept-gone]
 *                                                   sněmovní tisky (src/mirror/psp): the open data, then the pages and files
 *                                                   of tisky new or changed (NODE_OPTIONS=--conditions=react-server)
 *   npx tsx scripts/mirror.ts psp status
 *   npx tsx scripts/mirror.ts psp acts [--dry-run]  the tisky's Sbírka numbers read anew from the stored tisky.zip (no network);
 *                                                   --dry-run lists what would change
 *   npx tsx scripts/mirror.ts odok sync [--all]     ODok / eKLEP materials of the government (src/mirror/odok): the yearly
 *                                                   open-data files, this year's and the last one's (--all: from 2007)
 *   npx tsx scripts/mirror.ts odok status
 *   npx tsx scripts/mirror.ts status                per-source counts, last run, queue
 *   npx tsx scripts/mirror.ts api                   HTTP API on MIRROR_API_HOST:MIRROR_API_PORT (MIRROR_API_WORKERS processes, default 1)
 *                                                   (default 127.0.0.1:8080), token MIRROR_API_TOKEN
 *
 * Connection strings come from the environment or /etc/mirror/env
 * (MIRROR_ENV_FILE overrides the path).
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate } from "./db-migrate.mjs";
import { closeMirrorPools, databaseAnswers, loadMirrorEnv, mirrorPool, mirrorUrl, poolDb, type Db } from "../src/mirror/db/client";
import { finishRun, startRun, updateRun, type CoverageGap, type RunCounts, type RunMode } from "../src/mirror/db/store";
import { reindexSource, remapNssCaseNumbers } from "../src/mirror/reindex";
import { backfillCitations } from "../src/mirror/citations";
import { backfillStructure } from "../src/mirror/structure-db";
import { datesFromText } from "../src/mirror/signed-date";
import { provisionsSource } from "../src/mirror/provisions";
import { judgesSource, refreshJudgeNames, type JudgesOptions } from "../src/mirror/judges-db";
import { contestedSource } from "../src/mirror/contested-db";
import { outcomesSource } from "../src/mirror/outcome-db";
import { loadActLookup } from "../src/mirror/legal/lookup";
import type { ActLookup } from "../src/mirror/legal/provisions";
import { pausedUntil } from "../src/sources/shared/pause";
import { MAX_SYNC_DAYS, retrySource, SYNC_DAYS, syncSource } from "../src/mirror/sync";
import { MIRROR_SOURCES, type MirrorSource } from "../src/mirror/types";
import { backfillUs, currentQuarter, fillUsRows, newUsPacer, nextQuarter, quarterRange, US_FIRST_QUARTER } from "../src/mirror/crawl/us";
import { fetchRawMissing } from "../src/mirror/raw";
import { backfillNs, fillNsCategories } from "../src/mirror/crawl/ns";
import { backfillNss } from "../src/mirror/crawl/nss";
import { backfillJustice } from "../src/mirror/crawl/justice";
import { newPacer } from "../src/mirror/crawl/workers";
import { SourceStopped, pacedFetch } from "../src/mirror/http";
import { formatStatus, mirrorStatus } from "../src/mirror/status";
import { runGuidance } from "../src/mirror/guidance/cli";
import { runEsbirka } from "../src/mirror/esbirka/cli";
import { runPsp } from "../src/mirror/psp/cli";
import { runOdok } from "../src/mirror/odok/cli";
import { serve } from "@hono/node-server";
import { createMirrorApi } from "../src/mirror/api/server";
import { apiWorkerCount, runApiWorkers } from "../src/mirror/api/workers";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { euActsYearQuery, parseCellarActs, parseEsbirkaActs } from "../src/mirror/legal/registry";
import { manualRegistry, upsertActs, upsertAliases } from "../src/mirror/legal/store";

const MIRROR_MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
  "mirror",
  "db",
  "migrations",
);

/**
 * Exit status of a run the source stopped (429/403). mirror-backfill@.service
 * restarts after anything else (crash, network) but never after this one:
 * a human looks first (v1-plan, pravidlo 5).
 */
const EXIT_SOURCE_STOPPED = 3;

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

async function runMigrate(args: string[]): Promise<void> {
  const client = new pg.Client({ connectionString: mirrorUrl("owner"), application_name: "mirror-migrate" });
  await client.connect();
  try {
    // The mirror has no row-level security; mirror_owner is an ordinary role.
    await migrate(client, { dir: MIRROR_MIGRATIONS_DIR, dryRun: args.includes("--dry-run"), rlsCheck: false });
  } finally {
    await client.end();
  }
}

/**
 * Rate of a source: MIRROR_<SOURCE>_RPS and MIRROR_<SOURCE>_CONCURRENCY in
 * /etc/mirror/env, else the plan's defaults (1 req/s; NS at most 2 at once).
 */
function rate(source: MirrorSource, log: (line: string) => void): { rps: number; concurrency: number } {
  const key = source.toUpperCase();
  const rps = Number(process.env[`MIRROR_${key}_RPS`] ?? "1");
  const concurrency = Number(process.env[`MIRROR_${key}_CONCURRENCY`] ?? (source === "ns" ? "2" : "1"));
  if (!(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 8)) throw new Error(`MIRROR_${key}_CONCURRENCY must be 1–8`);
  log(`${source}: tempo ${rps} req/s, souběžně ${concurrency}`);
  return { rps, concurrency };
}

async function runBackfill(args: string[]): Promise<number> {
  const source = option(args, "--source");
  if (source !== "us" && source !== "ns" && source !== "nss" && source !== "justice") {
    console.error(`mirror backfill: neznámý zdroj ${source ?? "(chybí --source)"} (us, ns, nss, justice)`);
    return 2;
  }
  const limitArg = option(args, "--limit");
  const limit = limitArg ? Number(limitArg) : undefined;
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) throw new Error("--limit must be a positive integer");
  const quarters = option(args, "--quarters")?.split(",").map((q) => q.trim());
  if (quarters && source !== "us") throw new Error("--quarters is for us only");
  const months = option(args, "--months")?.split(",").map((m) => m.trim());
  if (months && source !== "nss") throw new Error("--months is for nss only");
  const days = option(args, "--days")?.split(",").map((d) => d.trim());
  if (days && source !== "justice") throw new Error("--days is for justice only");

  return runTracked(source, "backfill", async (ctx, counts) => {
    const { rps, concurrency } = rate(source, ctx.log);
    if (source === "us") await backfillUs({ ...ctx, pacer: newUsPacer(rps) }, { limit, quarters, concurrency }, counts);
    else if (source === "ns") await backfillNs({ ...ctx, pacer: newPacer(rps) }, { limit, concurrency }, counts);
    else if (source === "nss") await backfillNss({ ...ctx, pacer: newPacer(rps) }, { limit, months, concurrency }, counts);
    else await backfillJustice({ ...ctx, pacer: newPacer(rps) }, { limit, days, concurrency }, counts);
  });
}

/** `raw --source us|ns|nss|justice [--limit N]`: the source's own document for decisions stored without it. */
async function runRaw(args: string[]): Promise<number> {
  const source = option(args, "--source");
  if (source !== "us" && source !== "ns" && source !== "nss" && source !== "justice") {
    console.error(`mirror raw: neznámý zdroj ${source ?? "(chybí --source)"} (us, ns, nss, justice)`);
    return 2;
  }
  const limitArg = option(args, "--limit");
  const limit = limitArg ? Number(limitArg) : undefined;
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) throw new Error("--limit must be a positive integer");
  return runTracked(source, "raw", async (ctx, counts) => {
    const { rps, concurrency } = rate(source, ctx.log);
    await fetchRawMissing({ ...ctx, pacer: source === "us" ? newUsPacer(rps) : newPacer(rps) }, source, { limit, concurrency }, counts);
  });
}

/**
 * Daily sync: for every source (or --source), first the last days' publications
 * (a "sync" run), then the due fetch_queue rows (a "retry" run): what is new
 * comes before what failed, as the two share the source's limit. Each is
 * its own sync_run row; one source failing or stopped does not hold the
 * others back. Exit status: the worst of the runs (3 = a source stopped).
 */
/** What the nightly sync keeps current: every mirrored court. */
const SYNCED_SOURCES: readonly MirrorSource[] = MIRROR_SOURCES;

async function runSync(args: string[]): Promise<number> {
  const only = option(args, "--source");
  if (only && !(MIRROR_SOURCES as readonly string[]).includes(only)) throw new Error(`unknown source ${only}`);
  const daysArg = option(args, "--days");
  const days = daysArg ? Number(daysArg) : undefined;
  if (days !== undefined && !(Number.isInteger(days) && days >= 1 && days <= MAX_SYNC_DAYS)) throw new Error(`--days must be 1–${MAX_SYNC_DAYS}`);
  const sources = (only ? [only] : SYNCED_SOURCES) as MirrorSource[];
  let worst = 0;
  for (const source of sources) {
    // A paused source (UPSTREAM_PAUSED) records no run: the next sync's window reaches back over the pause.
    const pause = source === "us" ? pausedUntil("nalus.usoud.cz") : null;
    if (pause) console.log(`${new Date().toISOString().slice(11, 19)} us: sync přeskočen — NALUS má pauzu do ${pause.toISOString()}`);
    for (const mode of pause ? [] : (["sync", "retry"] as const)) {
      if (mode === "retry" && args.includes("--no-retry")) continue;
      // A window shorter than the nightly one (the NSS midday pass, --days 1) is recorded as a retry:
      // it must not pass for a whole sync, which the next window and the health check count from.
      const recorded = days !== undefined && days < SYNC_DAYS[source] ? "retry" : mode;
      const code = await runTracked(source, recorded, async (ctx, counts) => {
        const { rps, concurrency } = rate(source, ctx.log);
        const crawl = { ...ctx, pacer: newPacer(rps) };
        if (mode === "retry") await retrySource(crawl, source, concurrency, counts);
        else await syncSource(crawl, source, { days, concurrency }, counts);
      });
      worst = Math.max(worst, code);
      if (code === EXIT_SOURCE_STOPPED) break; // the source refused us: no retry after a stopped sync
    }
    // A decision the source gave no date: the date its text was signed (no network).
    worst = Math.max(worst, await runTracked(source, "reindex", (ctx, counts) => datesFromText(ctx, source, counts)));
    // What the sync brought, read for cited provisions, its judges, its outcome and what it reviews (no network).
    worst = Math.max(worst, await runProvisions(source));
    worst = Math.max(worst, await runJudges(source));
    worst = Math.max(worst, await runTracked(source, "reindex", (ctx, counts) => outcomesSource(ctx, source, counts)));
    worst = Math.max(worst, await runTracked(source, "reindex", (ctx, counts) => contestedSource(ctx, source, counts)));
  }
  return worst;
}

/**
 * `mirror judges`: decision_judge of new, changed or stale decisions of one
 * source, read against the names counted so far (judge_name, recounted first).
 */
async function runJudges(source: MirrorSource, options: JudgesOptions = {}): Promise<number> {
  return runTracked(source, "reindex", async (ctx, counts) => {
    const { dictionary, names } = await refreshJudgeNames(ctx.db);
    ctx.log(`${source}: soudci — ve slovníku ${names} jmen`);
    await judgesSource(ctx, source, dictionary, counts, options);
  });
}

let actLookup: Promise<ActLookup> | null = null;

/** `mirror provisions`: decision_provision of new, changed or stale decisions of one source. */
async function runProvisions(source: MirrorSource, limit?: number): Promise<number> {
  actLookup ??= loadActLookup(mirrorPool("reader"));
  const lookup = await actLookup;
  return runTracked(source, "reindex", (ctx, counts) => provisionsSource(ctx, source, lookup, counts, limit));
}

/**
 * `mirror acts import`: the act registry — e-Sbírka's act list (downloaded
 * to MIRROR_DATA_DIR, default /srv/mirror-data, when missing or older than a
 * week), Cellar's EU acts year by year (--skip-eu leaves them), and the
 * hand-kept part. Idempotent.
 */
async function runActsImport(args: string[]): Promise<number> {
  const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
  const db = poolDb(mirrorPool("writer"));
  const dir = path.join(process.env.MIRROR_DATA_DIR ?? "/srv/mirror-data", "esbirka");
  const file = path.join(dir, "002PravniAkt.json.gz");
  const stale = !existsSync(file) || Date.now() - statSync(file).mtimeMs > 7 * 86_400_000;
  if (stale) {
    mkdirSync(dir, { recursive: true });
    const response = await fetch("https://opendata.eselpoint.gov.cz/datove-sady-esbirka/002PravniAkt.json.gz");
    if (!response.ok) throw new Error(`e-Sbírka answered HTTP ${response.status}`);
    writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    log(`e-Sbírka: staženo ${file}`);
  }
  const items = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"))["položky"];
  const cz = parseEsbirkaActs(items);
  const actCount = await upsertActs(db, cz.acts);
  // Title names are derived from the titles alone: replaced whole, so a name the rules no longer give goes.
  const nameCount = await db.transaction(async (tx) => {
    await tx.query("DELETE FROM mirror.act_alias WHERE origin = 'title'");
    return upsertAliases(tx, cz.aliases);
  });
  log(`e-Sbírka: ${actCount} předpisů, ${nameCount} jmen`);

  if (!args.includes("--skip-eu")) {
    const pacer = newPacer(2);
    let total = 0;
    for (let year = 1952; year <= new Date().getUTCFullYear(); year++) {
      for (let attempt = 1; ; attempt++) {
        try {
          const url = `https://publications.europa.eu/webapi/rdf/sparql?query=${encodeURIComponent(euActsYearQuery(year))}`;
          const response = await pacedFetch("Cellar – registr", pacer, url, { headers: { accept: "application/sparql-results+json" }, timeoutMs: 180_000 });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          total += await upsertActs(db, parseCellarActs(await response.json()));
          break;
        } catch (error) {
          if (attempt >= 3) throw error;
          log(`EU ${year}: ${error instanceof Error ? error.message : String(error)}, znovu za 30 s`);
          await new Promise((r) => setTimeout(r, 30_000));
        }
      }
    }
    log(`CELLAR: ${total} unijních aktů`);
  }

  const manual = manualRegistry();
  await upsertActs(db, manual.acts);
  log(`ručně: ${manual.acts.length} předpisů, ${await upsertAliases(db, manual.aliases)} jmen a zkratek`);
  return 0;
}

async function runReindex(args: string[]): Promise<number> {
  const source = option(args, "--source");
  if (!source || !(MIRROR_SOURCES as readonly string[]).includes(source)) {
    console.error("mirror reindex: --source us | ns | nss | justice");
    return 2;
  }
  return runTracked(source as MirrorSource, "reindex", (ctx, counts) => reindexSource(ctx, source as MirrorSource, counts));
}

/**
 * One run with its sync_run row: counts written every 50 decisions, the
 * end (or why it ended) recorded. SIGTERM / SIGINT (systemctl stop) asks the
 * work to stop after the decision in hand; the row then says "zastaveno".
 */
/**
 * Set once SIGTERM / SIGINT (systemctl stop) arrives — one listener for the
 * process, however many runs (a sync runs ten) it holds.
 */
let stopSignal: string | null = null;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    stopSignal = signal;
    console.log(`${new Date().toISOString().slice(11, 19)} ${signal} — dokončuji rozpracovaná rozhodnutí a končím`);
  });
}

async function runTracked(
  source: MirrorSource,
  mode: RunMode,
  work: (ctx: { db: Db; log: (line: string) => void; progress: (c: RunCounts) => Promise<void>; shouldStop: () => boolean; gaps: CoverageGap[] }, counts: RunCounts) => Promise<void>,
): Promise<number> {
  const db = poolDb(mirrorPool("writer"));
  const gaps: CoverageGap[] = [];
  const counts: RunCounts = { fetched: 0, changed: 0, failed: 0, gaps };
  const runId = await startRun(db, source, mode);
  const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
  const stopRequested = () => stopSignal;
  if (stopSignal) log(`${source}: přeskočeno — ${stopSignal}`);
  let reported = 0;
  const progress = async (c: RunCounts) => {
    const done = c.fetched + c.failed;
    if (done - reported < 50) return;
    reported = done;
    await updateRun(db, runId, c);
  };
  let error: string | null = null;
  let stopped = false;
  try {
    if (!stopRequested()) await work({ db, log, progress, shouldStop: () => stopRequested() !== null, gaps }, counts);
    if (stopRequested()) error = `zastaveno (${stopRequested()})`;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    stopped = e instanceof SourceStopped;
    log(e instanceof SourceStopped ? `${source}: ZASTAVENO — ${error}` : `${source}: běh selhal — ${error}`);
  } finally {
    await finishRun(db, runId, counts, error);
  }
  log(`${source}: ${mode} konec — zpracováno ${counts.fetched}, nových/změněných ${counts.changed}, chyb ${counts.failed}${gaps.length ? `, mezer ve výčtu ${gaps.length}` : ""}`);
  if (stopped) return EXIT_SOURCE_STOPPED;
  return error && !stopRequested() ? 1 : 0;
}

async function runStatus(): Promise<void> {
  console.log(formatStatus(await mirrorStatus(mirrorPool("reader"))));
}

/** Runs until SIGTERM / SIGINT (systemd stop), then closes the pool. */
async function runApi(): Promise<number> {
  const token = process.env.MIRROR_API_TOKEN?.trim() ?? "";
  const hostname = process.env.MIRROR_API_HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.MIRROR_API_PORT ?? "8080");
  const app = createMirrorApi({ db: mirrorPool("reader"), token, databaseAnswers: () => databaseAnswers("reader") });
  const server = serve({ fetch: app.fetch, hostname, port }, (info) =>
    console.log(`mirror-api: listening on http://${info.address}:${info.port}`),
  );
  await new Promise<void>((resolve) => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => resolve());
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeMirrorPools();
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  loadMirrorEnv();
  if (command === "api") return runApiWorkers(apiWorkerCount(process.env.MIRROR_API_WORKERS), runApi);
  try {
    if (command === "migrate") {
      await runMigrate(args);
      return 0;
    }
    if (command === "backfill") return await runBackfill(args);
    if (command === "raw") return await runRaw(args);
    if (command === "reindex") return await runReindex(args);
    if (command === "structure") {
      const only = option(args, "--source");
      if (only && !(MIRROR_SOURCES as readonly string[]).includes(only)) throw new Error(`unknown source ${only}`);
      let worst = 0;
      for (const source of (only ? [only] : SYNCED_SOURCES) as MirrorSource[])
        worst = Math.max(worst, await runTracked(source, "reindex", (ctx, counts) => backfillStructure(ctx, source, counts)));
      return worst;
    }
    if (command === "dates") {
      const only = option(args, "--source");
      if (only && !(MIRROR_SOURCES as readonly string[]).includes(only)) throw new Error(`unknown source ${only}`);
      let worst = 0;
      for (const source of (only ? [only] : SYNCED_SOURCES) as MirrorSource[])
        worst = Math.max(worst, await runTracked(source, "reindex", (ctx, counts) => datesFromText(ctx, source, counts, { dryRun: args.includes("--dry-run") })));
      return worst;
    }
    if (command === "citations") {
      const only = option(args, "--source");
      if (only && !(MIRROR_SOURCES as readonly string[]).includes(only)) throw new Error(`unknown source ${only}`);
      let worst = 0;
      for (const source of (only ? [only] : SYNCED_SOURCES) as MirrorSource[])
        worst = Math.max(worst, await runTracked(source, "reindex", (ctx, counts) => backfillCitations(ctx, source, counts)));
      return worst;
    }
    // The značky of stored NSS decisions read again from the court's record kept with them (no network).
    if (command === "nss-case-numbers") return await runTracked("nss", "reindex", (ctx, counts) => remapNssCaseNumbers(ctx, counts));
    if (command === "ns-categories") {
      const from = option(args, "--from") ?? "1990-01-01";
      const to = option(args, "--to") ?? new Date().toISOString().slice(0, 10);
      const days = Number(option(args, "--days") ?? "30");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new Error("--from/--to must be YYYY-MM-DD");
      if (!(Number.isInteger(days) && days >= 1 && days <= 366)) throw new Error("--days must be 1–366");
      return await runTracked("ns", "backfill", async (ctx, counts) => {
        const result = await fillNsCategories({ ...ctx, pacer: newPacer(rate("ns", ctx.log).rps) }, { from, to, days }, counts);
        ctx.log(`ns: kategorie hotovo — ${result.unknown} rozhodnutí z hledání v zrcadle chybí`);
      });
    }
    if (command === "us-rows") {
      let quarters = option(args, "--quarters")?.split(",").map((q) => q.trim());
      const from = option(args, "--from");
      const to = option(args, "--to");
      if (quarters && (from || to)) throw new Error("--quarters or --from/--to, not both");
      for (const q of quarters ?? [from ?? US_FIRST_QUARTER, to ?? currentQuarter()]) quarterRange(q); // throws on anything but 2024Q1
      if (!quarters && (from ?? US_FIRST_QUARTER) > (to ?? currentQuarter())) throw new Error("--from must not come after --to (or after this quarter)");
      if (!quarters) {
        quarters = [];
        for (let q = from ?? US_FIRST_QUARTER; q <= (to ?? currentQuarter()); q = nextQuarter(q)) quarters.push(q);
      }
      const listed = await runTracked("us", "backfill", async (ctx, counts) => {
        const result = await fillUsRows({ ...ctx, pacer: newUsPacer(rate("us", ctx.log).rps) }, quarters, counts);
        ctx.log(`us: řádky hotovo — zpravodaj nově u ${result.judges} rozhodnutí, ${result.missing} rozhodnutí z výpisu v zrcadle chybí`);
      });
      // What the rows changed, read for its judges (no network).
      return Math.max(listed, await runJudges("us"));
    }
    if (command === "provisions") {
      const only = option(args, "--source");
      if (only && !(MIRROR_SOURCES as readonly string[]).includes(only)) throw new Error(`unknown source ${only}`);
      const limitArg = option(args, "--limit");
      const limit = limitArg ? Number(limitArg) : undefined;
      if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1)) throw new Error("--limit must be a positive integer");
      let worst = 0;
      for (const source of (only ? [only] : SYNCED_SOURCES) as MirrorSource[]) worst = Math.max(worst, await runProvisions(source, limit));
      return worst;
    }
    if (command === "outcomes" || command === "contested") {
      const only = option(args, "--source");
      if (only && !(MIRROR_SOURCES as readonly string[]).includes(only)) throw new Error(`unknown source ${only}`);
      const limitArg = option(args, "--limit");
      const limit = limitArg ? Number(limitArg) : undefined;
      if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1)) throw new Error("--limit must be a positive integer");
      const read = command === "outcomes" ? outcomesSource : contestedSource;
      let worst = 0;
      for (const source of (only ? [only] : SYNCED_SOURCES) as MirrorSource[])
        worst = Math.max(worst, await runTracked(source, "reindex", (ctx, counts) => read(ctx, source, counts, limit)));
      return worst;
    }
    if (command === "judges") {
      const only = option(args, "--source");
      if (only && !(MIRROR_SOURCES as readonly string[]).includes(only)) throw new Error(`unknown source ${only}`);
      const limitArg = option(args, "--limit");
      const limit = limitArg ? Number(limitArg) : undefined;
      if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1)) throw new Error("--limit must be a positive integer");
      let worst = 0;
      for (const source of (only ? [only] : SYNCED_SOURCES) as MirrorSource[])
        worst = Math.max(worst, await runJudges(source, { limit, pending: args.includes("--pending") }));
      return worst;
    }
    if (command === "sync") return await runSync(args);
    if (command === "guidance") return await runGuidance(args);
    if (command === "esbirka") return await runEsbirka(args);
    if (command === "psp") return await runPsp(args);
    if (command === "odok") return await runOdok(args);
    if (command === "acts" && args[0] === "import") return await runActsImport(args.slice(1));
    if (command === "status") {
      await runStatus();
      return 0;
    }
  } finally {
    await closeMirrorPools();
  }
  console.error("usage: mirror migrate [--dry-run] | backfill --source us|ns|nss|justice [--limit N] [--quarters …|--months …|--days …] | reindex --source … | citations [--source …] | structure [--source …] | judges [--source …] [--limit N] [--pending] | outcomes [--source …] [--limit N] | contested [--source …] [--limit N] | raw --source us|ns|nss|justice [--limit N] | nss-case-numbers | sync [--source …] [--days N] | guidance sync|status | esbirka sync|status|reindex | psp sync|status|acts | odok sync|status | acts import | status | api");
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error) => {
    console.error(`mirror: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
