import path from "node:path";
import { mirrorPool, poolDb } from "../db/client";
import { newPacer } from "../crawl/workers";
import { createFetcher } from "../guidance/fetch";
import { pspStatus } from "./store";
import { recomputeActs, syncPsp } from "./sync";

/**
 * `mirror psp …` (scripts/mirror.ts):
 *
 *   psp sync [--limit N] [--minutes N] [--only 10/50,4/1110] [--dir DIR] [--offline-catalogue] [--cache DIR] [--accept-gone]
 *   psp status
 *   psp acts [--dir DIR] [--dry-run]
 *
 * acts reads the Sbírka numbers of the stored tisky anew from the tisky.zip
 * already in --dir and rewrites those that differ (--dry-run only lists
 * them): no request to psp.cz, nothing else of a tisk written. Sync does the
 * same on every run; this is the way to do it at once after the reading of
 * the open data changed.
 *
 * --limit caps the tisky whose pages and files are fetched in one run (the
 * first load goes in steps: ~11 400 tisky, about ten requests each);
 * --minutes ends the run cleanly after so long (the nightly service: 290),
 * the next run going on where it ended. --dir
 * keeps tisky.zip (default MIRROR_DATA_DIR/psp). --cache keeps every answer
 * of psp.cz on disk (a pilot run, then the real load asks nothing twice).
 * Rate: MIRROR_PSP_RPS requests a second (default 1).
 *
 * The PDF reader of the tools (src/zotero/pdf-text.ts) is server-only: the
 * service runs with NODE_OPTIONS=--conditions=react-server.
 */

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

/** Where tisky.zip is kept between runs unless --dir says otherwise. */
function dataDir(): string {
  return path.join(process.env.MIRROR_DATA_DIR ?? "/srv/mirror-data", "psp");
}

function log(line: string): void {
  console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
}

export async function runPsp(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === "status") {
    const s = await pspStatus(poolDb(mirrorPool("reader")));
    console.log(
      `psp: tisků ${s.tisky} (staženo ${s.crawled}, čeká ${s.due}), stránek ${s.pages}, dokumentů ${s.docs} (nečitelných ${s.unreadable})` +
        (s.lastRun ? `, poslední běh ${s.lastRun.startedAt.slice(0, 16)}${s.lastRun.complete ? ` (staženo ${s.lastRun.crawled})` : ""}${s.lastRun.error ? `, chyba: ${s.lastRun.error}` : ""}` : ", zatím žádný běh"),
    );
    return 0;
  }
  if (command === "acts") {
    const dryRun = rest.includes("--dry-run");
    const changes = await recomputeActs(poolDb(mirrorPool(dryRun ? "reader" : "writer")), { dir: option(rest, "--dir") ?? dataDir(), dryRun, log });
    const show = (acts: string[]) => (acts.length ? acts.map((a) => `${a} Sb.`).join(", ") : "bez čísla");
    for (const c of changes.slice(0, 20)) log(`psp: tisk ${c.number} (${c.period}. období): ${show(c.before)} → ${show(c.after)}`);
    if (changes.length > 20) log(`psp: … a dalších ${changes.length - 20}`);
    log(`psp: čísla Sbírky ${dryRun ? "by se přepsala" : "přepsána"} u ${changes.length} tisků`);
    return 0;
  }
  if (command === "sync") {
    const limitArg = option(rest, "--limit");
    const limit = limitArg ? Number(limitArg) : null;
    if (limit !== null && !(Number.isInteger(limit) && limit >= 0)) throw new Error("--limit must be 0 or more");
    const only = option(rest, "--only")
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const m = /^(\d{1,2})\/(\d{1,5})$/.exec(s);
        if (!m) throw new Error(`--only: ${s} is not like 10/50 (period/number)`);
        return { period: Number(m[1]), number: Number(m[2]) };
      });
    const minutesArg = option(rest, "--minutes");
    const minutes = minutesArg ? Number(minutesArg) : null;
    if (minutes !== null && !(minutes > 0)) throw new Error("--minutes must be more than 0");
    const deadline = minutes === null ? Infinity : Date.now() + minutes * 60_000;
    const rps = Number(process.env.MIRROR_PSP_RPS ?? 1);
    const pacer = newPacer(rps);
    let stop = false;
    process.once("SIGTERM", () => (stop = true));
    process.once("SIGINT", () => (stop = true));
    const counts = await syncPsp(poolDb(mirrorPool("writer")), {
      dir: option(rest, "--dir") ?? dataDir(),
      fetch: createFetcher({ label: "psp.cz (zrcadlo)", pacer, cacheDir: option(rest, "--cache") ?? null }),
      offlineCatalogue: rest.includes("--offline-catalogue"),
      limit,
      only,
      acceptGone: rest.includes("--accept-gone"),
      log,
      shouldStop: () => stop || Date.now() > deadline,
    });
    log(`psp: hotovo — tisků ${counts.tisky}, staženo ${counts.crawled}, stránek ${counts.pages}, dokumentů ${counts.docs}`);
    return 0;
  }
  console.error("usage: mirror psp sync [--limit N] [--minutes N] [--only 10/50] [--dir DIR] [--offline-catalogue] [--cache DIR] [--accept-gone] | psp status | psp acts [--dir DIR] [--dry-run]");
  return 2;
}
