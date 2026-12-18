import { mirrorPool, poolDb } from "../db/client";
import { odokStatus } from "./store";
import { syncOdok } from "./sync";

/**
 * `mirror odok …` (scripts/mirror.ts):
 *
 *   odok sync [--all]    the catalogue of ODok / eKLEP materials from the yearly
 *                        open-data files: this year's and the last one's, every
 *                        year from 2007 with --all (and on the first run)
 *   odok status
 */

function log(line: string): void {
  console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
}

export async function runOdok(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === "status") {
    const s = await odokStatus(poolDb(mirrorPool("reader")));
    console.log(
      `odok: materiálů ${s.materials} (napojeno na sněmovní tisk ${s.linked}), poslední změna ${s.newest?.slice(0, 16) ?? "–"}` +
        (s.lastRun ? `, poslední běh ${s.lastRun.startedAt.slice(0, 16)} (${s.lastRun.years ?? ""}${s.lastRun.complete ? `, změněno ${s.lastRun.changed}` : ""})${s.lastRun.error ? `, chyba: ${s.lastRun.error}` : ""}` : ", zatím žádný běh"),
    );
    return 0;
  }
  if (command === "sync") {
    const counts = await syncOdok(poolDb(mirrorPool("writer")), { all: rest.includes("--all"), log });
    log(`odok: hotovo — materiálů ${counts.materials}, nových nebo změněných ${counts.changed}`);
    return 0;
  }
  console.error("usage: mirror odok sync [--all] | odok status");
  return 2;
}
