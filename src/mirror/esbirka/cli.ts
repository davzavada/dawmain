import path from "node:path";
import { mirrorPool, poolDb } from "../db/client";
import { reindexActs } from "./search-index";
import { esbirkaStatus } from "./store";
import { syncEsbirka } from "./sync";

/**
 * `mirror esbirka …` (scripts/mirror.ts):
 *
 *   esbirka sync [--dir /srv/mirror-data/esbirka] [--offline] [--limit N]
 *                [--only sb/2012/89,sb/2020/503] [--accept-gone]
 *   esbirka status
 *   esbirka reindex      the search words of every act again (no network)
 *
 * The dumps are kept in --dir (MIRROR_DATA_DIR/esbirka): each is downloaded only
 * when the server's copy is newer, and the text dumps (003, 004) only when a
 * version is to be loaded. --offline reads what is there.
 */

/** Where `acts import` keeps 002 too: MIRROR_DATA_DIR (default /srv/mirror-data)/esbirka. */
const defaultDir = () => path.join(process.env.MIRROR_DATA_DIR ?? "/srv/mirror-data", "esbirka");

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

export async function runEsbirka(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === "status") {
    const s = await esbirkaStatus(poolDb(mirrorPool("reader")));
    console.log(
      `esbirka: předpisů ${s.acts}, znění ${s.versions} (s textem ${s.loaded}), uzlů ${s.nodes}, fragmentů ~${s.fragments}` +
        (s.lastRun
          ? `, poslední běh ${s.lastRun.startedAt.slice(0, 16)}${s.lastRun.complete ? ` (načteno ${s.lastRun.loaded})` : s.lastRun.finishedAt ? "" : " (běží nebo spadl)"}${s.lastRun.error ? `, chyba: ${s.lastRun.error}` : ""}`
          : ", zatím žádný běh"),
    );
    return 0;
  }
  if (command === "sync") {
    const limitArg = option(rest, "--limit");
    const limit = limitArg ? Number(limitArg) : undefined;
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 0)) throw new Error("--limit must be 0 or more");
    const only = option(rest, "--only")
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const id of only ?? []) if (!/^[a-z0-9]+\/\d{4}\/[^/]+$/.test(id)) throw new Error(`--only: ${id} is not like sb/2012/89`);
    const counts = await syncEsbirka(poolDb(mirrorPool("writer")), {
      dir: option(rest, "--dir") ?? defaultDir(),
      offline: rest.includes("--offline"),
      limit,
      only,
      acceptGone: rest.includes("--accept-gone"),
      log,
    });
    log(`esbirka: hotovo — znění ${counts.versions}, načteno ${counts.loaded}, smazáno ${counts.removed}, fragmentů zapsáno ${counts.fragments}`);
    return 0;
  }
  if (command === "reindex") {
    const db = poolDb(mirrorPool("writer"));
    const { rows } = await db.query<{ id: string }>("SELECT id FROM mirror.esb_act ORDER BY id");
    const done = await reindexActs(
      db,
      rows.map((r) => r.id),
      log,
    );
    log(`esbirka: index hotov — předpisů ${done}`);
    return 0;
  }
  console.error("usage: mirror esbirka sync [--dir DIR] [--offline] [--limit N] [--only sb/2012/89] [--accept-gone] | esbirka status | esbirka reindex");
  return 2;
}
