import { appendFileSync, writeFileSync } from "node:fs";
import { mirrorPool, poolDb, type Db } from "../db/client";
import { newPacer } from "../crawl/workers";
import { SourceStopped } from "../http";
import { createFetcher, createHead } from "./fetch";
import { reindexGuidance } from "./search-index";
import { finishGuidanceRun, guidanceStatus, startGuidanceRun, type GuidanceCounts } from "./store";
import { GUIDANCE_CRAWLERS, syncGuidance, tooManyFailed, type DocReport } from "./sync";
import { GUIDANCE_SOURCES, type GuidanceContext, type GuidanceSource } from "./types";

/**
 * `mirror guidance …` (scripts/mirror.ts):
 *
 *   guidance sync [--source edpb,uoou,…] [--limit N] [--refetch] [--dry-run]
 *                 [--cache DIR] [--offline] [--report FILE.jsonl] [--dump DIR]
 *                 [--accept-gone]
 *   guidance status
 *
 * --dry-run stores nothing and needs no database: it reads and converts
 * every document and writes one JSON line per document to --report (and the
 * DMD of each part under --dump). --cache keeps every answer on disk and
 * reads it from there next time; with --offline nothing is asked at all.
 * Rate: MIRROR_GUIDANCE_<SOURCE>_RPS, else the crawler's own.
 */

const EXIT_SOURCE_STOPPED = 3;

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

function log(line: string): void {
  console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
}

function sourcesOf(args: string[]): GuidanceSource[] {
  const only = option(args, "--source");
  if (!only) return [...GUIDANCE_SOURCES];
  const names = only.split(",").map((s) => s.trim());
  for (const name of names) if (!(GUIDANCE_SOURCES as readonly string[]).includes(name)) throw new Error(`unknown guidance source ${name} (${GUIDANCE_SOURCES.join(", ")})`);
  return names as GuidanceSource[];
}

async function runSource(source: GuidanceSource, args: string[], db: Db | null): Promise<number> {
  const crawler = GUIDANCE_CRAWLERS[source];
  const limitArg = option(args, "--limit");
  const limit = limitArg ? Number(limitArg) : undefined;
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) throw new Error("--limit must be a positive integer");
  const reportFile = option(args, "--report");
  const rps = Number(process.env[`MIRROR_GUIDANCE_${source.toUpperCase()}_RPS`] ?? crawler.rps);
  const pacer = newPacer(rps);
  let stop = false;
  const onSignal = () => {
    stop = true;
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  const ctx: GuidanceContext = {
    pacer,
    log,
    limit,
    shouldStop: () => stop,
    fetch: createFetcher({ label: crawler.label, pacer, cacheDir: option(args, "--cache") ?? null, offline: args.includes("--offline") }),
    // Offline nothing is asked, so no file is checked for a silent replacement either.
    head: args.includes("--offline") ? undefined : createHead({ label: crawler.label, pacer }),
  };
  const counts: GuidanceCounts = { docs: 0, changed: 0, failed: 0 };
  const run = db ? await startGuidanceRun(db, source) : { id: 0, startedAt: new Date() };
  log(`${source}: start${db ? "" : " (dry run, nic se neukládá)"}, tempo ${rps} req/s${limit ? `, limit ${limit}` : ""}`);
  let parts = 0;
  let chars = 0;
  const statuses = new Map<string, number>();
  const report = (doc: DocReport) => {
    if (reportFile) appendFileSync(reportFile, `${JSON.stringify(doc)}\n`);
    for (const part of doc.parts) {
      parts++;
      chars += part.chars;
      const status = part.kept ? "kept" : (part.status ?? "?");
      statuses.set(status, (statuses.get(status) ?? 0) + 1);
    }
    if (counts.docs % 25 === 0) log(`${source}: ${counts.docs} dokumentů, ${parts} částí, ${Math.round(chars / 1000)} tis. znaků`);
  };
  let error: string | null = null;
  let complete = false;
  let code = 0;
  try {
    const result = await syncGuidance(
      crawler,
      ctx,
      db,
      { refetch: args.includes("--refetch"), acceptGone: args.includes("--accept-gone"), report, dumpDir: option(args, "--dump") ?? null },
      counts,
      run.startedAt,
    );
    complete = result.complete;
    if (result.gone > 0) log(`${source}: ${result.gone} dokumentů zdroj už neuvádí`);
    if (counts.failed > 0) code = 1;
    if (tooManyFailed(counts)) {
      error = `${counts.failed} z ${counts.docs} dokumentů se nepodařilo přečíst celé`;
      log(`${source}: ${error}`);
    }
    if (result.heldBack) {
      // Recorded as the run's error: the health check and the admin page show it until a human looked.
      error = `zdroj už neuvádí ${result.heldBack.unseen} z ${result.heldBack.live} dokumentů; nic nebylo označeno, zkontrolujte výpis zdroje (potvrzení: guidance sync --source ${source} --accept-gone)`;
      code = 1;
      log(`${source}: ${error}`);
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    code = e instanceof SourceStopped ? EXIT_SOURCE_STOPPED : 1;
    log(`${source}: běh skončil chybou: ${error}`);
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    if (db) await finishGuidanceRun(db, run.id, counts, complete, error);
  }
  const statusLine = [...statuses.entries()].map(([k, v]) => `${k} ${v}`).join(", ");
  log(`${source}: hotovo — dokumentů ${counts.docs}, změněno ${counts.changed}, chyb ${counts.failed}, částí ${parts} (${statusLine || "žádné"}), ${Math.round(chars / 1000)} tis. znaků${complete ? "" : ", výpis nebyl přečten celý"}`);
  return code;
}

export async function runGuidance(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === "status") {
    const rows = await guidanceStatus(poolDb(mirrorPool("reader")));
    if (rows.length === 0) console.log("guidance: zatím nic uloženo");
    for (const row of rows) {
      console.log(
        `${row.source.padEnd(7)} dokumentů ${row.docs} (už neuváděných ${row.gone}), částí ${row.parts}, s textem ${row.with_text}, ${Math.round(row.chars / 1e6)} mil. znaků, originály ${Math.round(row.original_bytes / 1e6)} MB, poslední běh ${row.last_run ? new Date(row.last_run).toISOString().slice(0, 16) : "—"}${row.last_error ? `, chyba: ${row.last_error}` : ""}`,
      );
    }
    return 0;
  }
  if (command === "sync") {
    const dryRun = rest.includes("--dry-run");
    const reportFile = option(rest, "--report");
    if (reportFile) writeFileSync(reportFile, "");
    const db = dryRun ? null : poolDb(mirrorPool("writer"));
    let worst = 0;
    // One source failing or stopped does not hold the others back.
    for (const source of sourcesOf(rest)) worst = Math.max(worst, await runSource(source, rest, db));
    return worst;
  }
  if (command === "reindex") {
    // The search index is derived from the stored texts: no source is asked.
    const done = await reindexGuidance(poolDb(mirrorPool("writer")), { force: rest.includes("--force"), log });
    log(`index: hotovo — dokumentů ${done.docs}, částí ${done.parts}`);
    return 0;
  }
  console.error("usage: mirror guidance sync [--source edpb,uoou,euipo,upv_cz,upv_sk,nukib,nbu_sk] [--limit N] [--refetch] [--dry-run] [--cache DIR] [--offline] [--report FILE] [--dump DIR] [--accept-gone] | guidance reindex [--force] | guidance status");
  return 2;
}
