import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fragmentText } from "@/src/sources/esbirka";
import type { Db } from "../db/client";
import { ESBIRKA_DUMPS, ESBIRKA_DUMP_BASE, lineValue, readDumpFile, type DumpItem, type EsbirkaDump } from "./dump";
import { fragmentRow, metadataRow, nodeRow, versionRow, type NodeRow, type VersionRow } from "./model";
import { fragmentTsv, reindexActs, staleActs } from "./search-index";
import {
  claimFragments,
  deleteEmptyActs,
  deleteNodes,
  deleteVersions,
  finishRun,
  finishVersions,
  insertNodes,
  missingFragments,
  replaceLinks,
  startRun,
  storedVersions,
  upsertActs,
  upsertFragments,
  upsertVersions,
  type ActInput,
  type FragmentInput,
  type RunCounts,
  unloadVersions,
} from "./store";

/**
 * `mirror esbirka sync`: the open data of e-Sbírka (./dump.ts) into the
 * mirror. One run:
 *
 *   1. downloads the dumps that changed since the last run (Last-Modified);
 *   2. reads 006 (acts) and 001 (versions): every act and version is written,
 *      a version gone from the open data is deleted;
 *   3. reads 003 for the versions that are new or whose change mark
 *      (znění-datum-čas-poslední-změny) moved since their text was loaded,
 *      and replaces their nodes;
 *   4. reads 004 for the fragments those nodes show and the mirror lacks;
 *   5. derives the search columns of the acts touched.
 *
 * A version counts as loaded only once all of that went through, so a run
 * that stops is finished by the next one. Nothing is guessed: what the open
 * data lists is what is stored.
 */

/** A run that would delete more than this share of the stored versions stops instead (a truncated dump). */
export const MAX_GONE_SHARE = 0.05;
/** Rows sent per statement. */
const BATCH = 5_000;
/** Above this many missing fragments, 004 is read whole instead of by a set of ids. */
const READ_ALL_FRAGMENTS = 500_000;

export interface EsbirkaSyncOptions {
  dir: string;
  /** Do not download: read the dumps already in `dir`. */
  offline?: boolean;
  /** Load the text of at most this many versions (a first load in steps; tests). */
  limit?: number;
  /** Only these acts ("sb/2012/89"): their versions are loaded, nothing is deleted. */
  only?: string[];
  /** Delete versions gone from the open data even past MAX_GONE_SHARE. */
  acceptGone?: boolean;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
}

/** Download one dump into `dir` unless the copy there is as new as the server's. Returns whether it changed. */
export async function downloadDump(dump: EsbirkaDump, dir: string, fetchImpl: typeof fetch = fetch, log: (line: string) => void = () => {}): Promise<boolean> {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, ESBIRKA_DUMPS[dump]);
  const url = `${ESBIRKA_DUMP_BASE}/${ESBIRKA_DUMPS[dump]}`;
  const headers: Record<string, string> = { "user-agent": "dawmain-mirror (open data)" };
  if (existsSync(file)) headers["if-modified-since"] = statSync(file).mtime.toUTCString();
  const response = await fetchImpl(url, { headers });
  if (response.status === 304) {
    await response.body?.cancel();
    return false;
  }
  if (!response.ok || !response.body) throw new Error(`e-Sbírka open data: HTTP ${response.status} for ${url}`);
  const partial = `${file}.part`;
  await pipeline(Readable.fromWeb(response.body as never), createWriteStream(partial));
  renameSync(partial, file);
  const modified = Date.parse(response.headers.get("last-modified") ?? "");
  if (Number.isFinite(modified)) utimesSync(file, new Date(), new Date(modified));
  log(`esbirka: downloaded ${ESBIRKA_DUMPS[dump]} (${Math.round(statSync(file).size / 1e6)} MB)`);
  return true;
}

/** Acts from 006 and the versions of 001, with who repeals whom. Pure but for reading the files. */
async function readCatalogue(dir: string, only: Set<string> | null): Promise<{ acts: Map<string, ActInput>; versions: VersionRow[]; ambiguous: number }> {
  const meta = new Map<string, Record<string, unknown>>();
  for await (const item of readDumpFile(path.join(dir, ESBIRKA_DUMPS.metadata))) {
    const row = metadataRow(item);
    if (row && (!only || only.has(row.actId))) meta.set(row.actId, row.meta);
  }
  const versions: VersionRow[] = [];
  const repealers = new Map<string, Set<string>>();
  const citations = new Map<string, string>();
  for await (const item of readDumpFile(path.join(dir, ESBIRKA_DUMPS.versions))) {
    const row = versionRow(item);
    if (!row) continue;
    citations.set(row.actId, row.citation);
    for (const link of row.links) {
      if (link.type !== "DER_RUSI" || link.toAct === row.actId) continue;
      let set = repealers.get(link.toAct);
      if (!set) repealers.set(link.toAct, (set = new Set()));
      set.add(row.actId);
    }
    if (!only || only.has(row.actId)) versions.push(row);
  }
  // One published record a version (model.ts versionRow). Should the data ever carry two, neither is taken —
  // which of them e-Sbírka shows would be a guess — and the API answers that version live.
  const perKey = new Map<string, number>();
  for (const v of versions) perKey.set(`${v.actId}@${v.key}`, (perKey.get(`${v.actId}@${v.key}`) ?? 0) + 1);
  const unique = versions.filter((v) => perKey.get(`${v.actId}@${v.key}`) === 1);
  const ambiguous = versions.length - unique.length;
  const acts = new Map<string, ActInput>();
  for (const v of unique) {
    if (acts.has(v.actId)) continue;
    const own = meta.get(v.actId) ?? {};
    const by = [...(repealers.get(v.actId) ?? [])];
    acts.set(v.actId, {
      id: v.actId,
      collection: v.collection,
      year: v.year,
      number: v.number,
      citation: v.citation,
      title: v.title,
      meta: own,
      // Only the one act linked as repealing it, and only for an act that is repealed: two would be a guess.
      repealedBy: own.repealedOn && by.length === 1 ? (citations.get(by[0]) ?? null) : null,
    });
  }
  return { acts, versions: unique, ambiguous };
}

export async function syncEsbirka(db: Db, options: EsbirkaSyncOptions): Promise<RunCounts> {
  const log = options.log ?? (() => {});
  const counts: RunCounts = { versions: 0, loaded: 0, removed: 0, fragments: 0 };
  const run = await startRun(db);
  try {
    if (!options.offline) {
      for (const dump of ["metadata", "versions"] as const) await downloadDump(dump, options.dir, options.fetchImpl, log);
    }
    const only = options.only?.length ? new Set(options.only) : null;
    const { acts, versions, ambiguous } = await readCatalogue(options.dir, only);
    counts.versions = versions.length;
    log(`esbirka: ${acts.size} acts, ${versions.length} versions in the open data`);
    if (ambiguous) log(`esbirka: ${ambiguous} records left out — more than one published record of a version`);

    const stored = await storedVersions(db);
    const listed = new Set(versions.map((v) => v.id));
    // e-Sbírka can publish a version again as a new document (343/2014 Sb. as of 2026-01-01, 12/2026): the record
    // that held its place (act and date) goes before the new one is written, and what is still listed is loaded anew.
    const holder = new Map(versions.map((v) => [`${v.actId}@${v.key}`, v.id]));
    const replaced = [...stored].filter(([id, had]) => (holder.get(had.place) ?? id) !== id).map(([id]) => id);
    for (const id of replaced) stored.delete(id);
    const gone = only ? [] : [...stored.keys()].filter((id) => !listed.has(id));
    if (gone.length > stored.size * MAX_GONE_SHARE && !options.acceptGone) {
      throw new Error(`${gone.length} of ${stored.size} stored versions are not in the open data — a truncated dump? (--accept-gone deletes them)`);
    }

    const actList = [...acts.values()];
    for (let i = 0; i < actList.length; i += BATCH) await upsertActs(db, actList.slice(i, i + BATCH));
    // A version whose change mark moved, or whose text is not loaded yet, is (re)loaded.
    const due = versions.filter((v) => {
      const had = stored.get(v.id);
      return !had || had.loadedAs === null || had.loadedAs !== (v.changedAt ?? "");
    });
    const changedMeta = versions.filter((v) => {
      const had = stored.get(v.id);
      return !had || had.changed !== v.changedAt;
    });
    await deleteVersions(db, replaced);
    if (replaced.length) log(`esbirka: ${replaced.length} versions published again under another number, replaced`);
    for (let i = 0; i < versions.length; i += BATCH) await upsertVersions(db, versions.slice(i, i + BATCH));
    for (let i = 0; i < changedMeta.length; i += BATCH) await replaceLinks(db, changedMeta.slice(i, i + BATCH));
    await deleteVersions(db, gone);
    counts.removed = gone.length;
    if (gone.length) log(`esbirka: ${gone.length} versions no longer published, deleted (${await deleteEmptyActs(db)} acts with them)`);

    const toLoad = options.limit !== undefined ? due.slice(0, options.limit) : due;
    log(`esbirka: ${due.length} versions to load${toLoad.length < due.length ? `, ${toLoad.length} in this run` : ""}`);
    if (toLoad.length) {
      if (!options.offline) for (const dump of ["nodes", "fragments"] as const) await downloadDump(dump, options.dir, options.fetchImpl, log);
      await loadNodes(db, options.dir, toLoad, log);
      counts.fragments = await loadFragments(db, options.dir, toLoad.map((v) => v.id), log);
      const actIds = [...new Set(toLoad.map((v) => v.actId))];
      await claimFragments(db, actIds);
      for (let i = 0; i < toLoad.length; i += BATCH) await finishVersions(db, toLoad.slice(i, i + BATCH).map((v) => v.id));
      counts.loaded = toLoad.length;
    }
    const stale = await staleActs(db);
    if (stale.length) log(`esbirka: indexing ${stale.length} acts`);
    await reindexActs(db, stale, log);
    await finishRun(db, run, counts, null);
    return counts;
  } catch (error) {
    await finishRun(db, run, counts, error instanceof Error ? error.message : String(error)).catch(() => undefined);
    throw error;
  }
}

/**
 * Replace the nodes of `versions` with those 003 lists for them. A version
 * two of whose nodes claim one place in its order (znění-fragment-hierarchie-hex)
 * keeps no nodes: which comes first would be a guess, so the API answers it
 * live (nodes = 0). Seen once in 12/2026: three versions of 259/2017 Sb.,
 * Čl. 9 of část 5 and Čl. 10 of část 6 both at /2/5/2/.
 */
async function loadNodes(db: Db, dir: string, versions: VersionRow[], log: (line: string) => void): Promise<void> {
  const wanted = new Set(versions.map((v) => String(v.id)));
  const ids = versions.map((v) => v.id);
  for (let i = 0; i < ids.length; i += BATCH) {
    await unloadVersions(db, ids.slice(i, i + BATCH));
    await deleteNodes(db, ids.slice(i, i + BATCH));
  }
  let batch: NodeRow[] = [];
  let total = 0;
  const clashed = new Set<number>();
  const write = async () => {
    for (const id of await insertNodes(db, batch)) clashed.add(id);
    total += batch.length;
    batch = [];
  };
  const keep = (lines: string[]) => {
    const id = lineValue(lines, "znění-dokument-id");
    return id !== null && wanted.has(id);
  };
  for await (const item of readDumpFile(path.join(dir, ESBIRKA_DUMPS.nodes), { keep })) {
    const row = nodeRow(item);
    if (!row) continue;
    batch.push(row);
    if (batch.length >= BATCH) {
      await write();
      if (total % 1_000_000 < BATCH) log(`esbirka: ${total} nodes`);
    }
  }
  await write();
  if (clashed.size) {
    await deleteNodes(db, [...clashed]);
    log(`esbirka: ${clashed.size} versions left to the live API — two nodes in one place of their order (${[...clashed].slice(0, 10).join(", ")})`);
  }
  log(`esbirka: ${total} nodes of ${versions.length} versions`);
}

/** Write the fragments the nodes of `versionIds` show and the mirror lacks. */
async function loadFragments(db: Db, dir: string, versionIds: number[], log: (line: string) => void): Promise<number> {
  const missing = new Set<number>();
  for (let i = 0; i < versionIds.length; i += BATCH) for (const id of await missingFragments(db, versionIds.slice(i, i + BATCH))) missing.add(id);
  if (!missing.size) return 0;
  const all = missing.size > READ_ALL_FRAGMENTS;
  log(`esbirka: ${missing.size} fragments to write${all ? " (reading 004 whole)" : ""}`);
  const keep = all
    ? undefined
    : (lines: string[]) => {
        const id = lineValue(lines, "fragment-id");
        return id !== null && missing.has(Number(id));
      };
  let batch: FragmentInput[] = [];
  let written = 0;
  for await (const item of readDumpFile(path.join(dir, ESBIRKA_DUMPS.fragments), { keep })) {
    const row = fragmentRow(item as DumpItem);
    if (!row || (all && !missing.has(row.id))) continue;
    batch.push({ ...row, tsv: fragmentTsv(row.xhtml ? fragmentText(row.xhtml) : "") });
    if (batch.length >= 1_000) {
      await upsertFragments(db, batch);
      written += batch.length;
      batch = [];
      if (written % 500_000 < 1_000) log(`esbirka: ${written} fragments`);
    }
  }
  await upsertFragments(db, batch);
  written += batch.length;
  if (written < missing.size) log(`esbirka: ${missing.size - written} fragments the nodes name are not in 004`);
  return written;
}
