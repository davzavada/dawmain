import { existsSync, mkdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SourceError } from "@/src/sources/shared/errors";
import { metaCharset } from "@/src/sources/shared/html";
import { PDF_PAGES_PER_CALL, extractDocument, sniffDocument, type DocumentConverters } from "@/src/sources/shared/documents";
import { SOURCE, parseTisk, parseTiskText, pspFile, tiskTextUrl, tiskUrl } from "@/src/sources/psp";
import type { Db } from "../db/client";
import { SourceStopped } from "../http";
import type { GuidanceBytes } from "../guidance/types";
import { GuidanceHttpError } from "../guidance/fetch";
import { PSP_OPENDATA_URL, readCatalogue, unzip, type PspCatalogue, type TiskRow } from "./opendata";
import {
  actsInEsbirka,
  deleteTisky,
  dueTisky,
  finishRun,
  markCrawled,
  missingDocs,
  replaceEklep,
  replaceParts,
  rewriteActs,
  saveDoc,
  savePage,
  startRun,
  storedMarks,
  upsertTisky,
  type ActsChange,
  type DocInput,
  type PspRunCounts,
} from "./store";

/**
 * `mirror psp sync` (./cli.ts): the Chamber's tisky into the mirror.
 *
 *   1. tisky.zip (open data, ./opendata.ts) — downloaded when the server has
 *      a newer one — gives every tisk of periods 1–10 and its following
 *      tisky. A tisk whose rows changed (a new step, a new following tisk)
 *      gets a new mark. The Sbírka numbers are checked against e-Sbírka's
 *      copy (confirmActs) and rewritten wherever the stored ones differ.
 *   2. Each tisk whose mark its pages were not fetched at (the newest
 *      first, `limit` of them a run) is read as the psp_* tools read it:
 *      its historie.sqw page, the tiskt.sqw page of each part, and every
 *      file those pages link (orig2.sqw?idd=) that is not stored yet —
 *      converted by the tool's own converter (extractDocument): a PDF in
 *      windows of PDF_PAGES_PER_CALL pages, the windows the tool asks for.
 *
 * The pages are kept as psp.cz served them, so the tools parse the mirror's
 * copy with the parsers they parse the site with.
 */

/** Tisky that vanished from the open data are deleted only up to this share of those stored, unless confirmed. */
export const MAX_GONE_SHARE = 0.05;
/** More Sbírka numbers than this unknown to e-Sbírka's copy mean the copy is not whole (its first load goes in steps), not that the numbers are wrong. */
export const MAX_UNKNOWN_ACTS = 20;
/** A PDF longer than this is not converted (the tool's own ceiling, PDF_MAX_TOTAL_PAGES, is 5 000). */
const MAX_PDF_PAGES = 5_000;

export interface PspSyncOptions {
  /** Where tisky.zip is kept between runs. */
  dir: string;
  /** GET through the pacer (src/mirror/guidance/fetch.ts createFetcher). */
  fetch(url: string, options?: { maxBytes?: number; timeoutMs?: number }): Promise<GuidanceBytes>;
  /** Do not download tisky.zip: read the copy in `dir`. */
  offlineCatalogue?: boolean;
  /** Tisky whose pages are fetched in this run, at most. */
  limit?: number | null;
  /** Only these tisky ("10/50"), fetched whether due or not. */
  only?: Array<{ period: number; number: number }>;
  acceptGone?: boolean;
  converters?: DocumentConverters;
  log?: (line: string) => void;
  shouldStop?: () => boolean;
}

/** The HTML of a page from its bytes: the charset the header names, else the one the page declares, else UTF-8 (decodeHtmlBody's rule). Pure. */
export function decodeHtml(bytes: Uint8Array, contentType: string | null): string {
  const declared = /charset=\s*"?([\w-]+)/i.exec(contentType ?? "")?.[1] ?? metaCharset(new TextDecoder("latin1").decode(bytes.subarray(0, 4096)));
  if (declared) {
    try {
      return new TextDecoder(declared.toLowerCase()).decode(bytes);
    } catch {
      // An unknown label falls through to UTF-8.
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

/** Download tisky.zip into `dir` unless the copy there is as new as the server's. */
async function downloadCatalogue(dir: string, log: (line: string) => void): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "tisky.zip");
  const headers: Record<string, string> = { "user-agent": "dawmain-mirror" };
  if (existsSync(file)) headers["if-modified-since"] = statSync(file).mtime.toUTCString();
  const response = await fetch(PSP_OPENDATA_URL, { headers });
  if (response.status === 304) return;
  if (!response.ok) throw new Error(`psp.cz open data answered HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  writeFileSync(`${file}.part`, bytes);
  renameSync(`${file}.part`, file);
  const modified = Date.parse(response.headers.get("last-modified") ?? "");
  if (Number.isFinite(modified)) utimesSync(file, new Date(), new Date(modified));
  log(`psp: staženo tisky.zip (${Math.round(bytes.length / 1e6)} MB)`);
}

/** The catalogue of the tisky.zip kept in `dir`. */
function storedCatalogue(dir: string): PspCatalogue {
  return readCatalogue(unzip(new Uint8Array(readFileSync(path.join(dir, "tisky.zip")))));
}

/**
 * The tisky with the Sbírka numbers e-Sbírka's copy has no act under left out
 * — the second check of a number, after the open data's own (publishedActs):
 * the Chamber's zaver_* columns are documented to hold other things too, and
 * a number given out here reads as a promulgated act. A number of an act
 * published since e-Sbírka's last sync is left out for that night; the next
 * run finds it and rewrites it (rewriteActs). Without a copy of e-Sbírka, or
 * with one that looks unfinished, the numbers stand as read.
 */
export async function confirmActs(db: Db, tisky: TiskRow[], log: (line: string) => void = () => {}): Promise<TiskRow[]> {
  const numbers = [...new Set(tisky.flatMap((t) => t.acts))];
  if (!numbers.length) return tisky;
  const known = await actsInEsbirka(db, numbers);
  if (!known) return tisky;
  const unknown = numbers.filter((n) => !known.has(n));
  if (!unknown.length) return tisky;
  if (unknown.length > MAX_UNKNOWN_ACTS) {
    log(`psp: ${unknown.length} čísel Sbírky z otevřených dat není v kopii e-Sbírky (${unknown.slice(0, 5).join(", ")} …) — kopie není úplná, čísla se neověřují`);
    return tisky;
  }
  return tisky.map((t) => {
    const acts = t.acts.filter((a) => known.has(a));
    if (acts.length === t.acts.length) return t;
    log(`psp: tisk ${t.number} (${t.period}. období): ${t.acts.filter((a) => !known.has(a)).join(", ")} není v e-Sbírce, číslo se neuvádí`);
    return { ...t, acts };
  });
}

/**
 * `mirror psp acts`: the stored tisky's Sbírka numbers read anew from the
 * tisky.zip already in `dir` — no request to psp.cz, no other column written,
 * no tisk made due. For numbers stored under an earlier reading of the open
 * data (12/2026: the days of a deadline read as "7/2026 Sb." and the 1st
 * period's tisk numbers read as acts, 762 tisky).
 */
export async function recomputeActs(db: Db, options: { dir: string; dryRun?: boolean; log?: (line: string) => void }): Promise<ActsChange[]> {
  const tisky = await confirmActs(db, storedCatalogue(options.dir).tisky, options.log);
  return rewriteActs(db, tisky, options.dryRun);
}

export async function syncPsp(db: Db, options: PspSyncOptions): Promise<PspRunCounts> {
  const log = options.log ?? (() => {});
  const counts: PspRunCounts = { tisky: 0, crawled: 0, pages: 0, docs: 0 };
  const run = await startRun(db);
  try {
    if (!options.offlineCatalogue) await downloadCatalogue(options.dir, log);
    const catalogue = storedCatalogue(options.dir);
    catalogue.tisky = await confirmActs(db, catalogue.tisky, log);
    counts.tisky = catalogue.tisky.length;
    log(`psp: ${catalogue.tisky.length} tisků, ${catalogue.parts.length} následných tisků v otevřených datech`);

    const stored = await storedMarks(db);
    const listed = new Set(catalogue.tisky.map((t) => t.id));
    const gone = [...stored.keys()].filter((id) => !listed.has(id));
    if (gone.length > stored.size * MAX_GONE_SHARE && !options.acceptGone) {
      throw new Error(`${gone.length} of ${stored.size} stored tisky are not in the open data — a truncated tisky.zip? (--accept-gone deletes them)`);
    }
    const changed = catalogue.tisky.filter((t) => stored.get(t.id) !== t.mark);
    for (let i = 0; i < changed.length; i += 2_000) {
      const batch = changed.slice(i, i + 2_000);
      await upsertTisky(db, batch);
      const ids = new Set(batch.map((t) => t.id));
      await replaceParts(
        db,
        [...ids],
        catalogue.parts.filter((p) => ids.has(p.tiskId)),
      );
    }
    // The numbers of the tisky whose rows did not change: see rewriteActs.
    const renumbered = await rewriteActs(db, catalogue.tisky);
    if (renumbered.length) log(`psp: čísla Sbírky přepsána u ${renumbered.length} tisků`);
    await deleteTisky(db, gone);
    await db.transaction((tx) => replaceEklep(tx, catalogue.eklep));
    if (changed.length || gone.length) log(`psp: ${changed.length} tisků nových nebo změněných, ${gone.length} smazáno`);

    const due = await dueTisky(db, options.only ? null : (options.limit ?? null), options.only);
    log(`psp: ${due.length} tisků ke stažení`);
    for (const tisk of due) {
      if (options.shouldStop?.()) break;
      try {
        const done = await crawlTisk(db, tisk, options);
        counts.pages += done.pages;
        counts.docs += done.docs;
        counts.crawled += 1;
        if (counts.crawled % 50 === 0) log(`psp: ${counts.crawled}/${due.length} tisků, ${counts.docs} dokumentů`);
      } catch (error) {
        if (error instanceof SourceStopped) throw error;
        log(`psp: tisk ${tisk.number} (${tisk.period}. období) se nepodařilo stáhnout: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await finishRun(db, run, counts, null);
    return counts;
  } catch (error) {
    await finishRun(db, run, counts, error instanceof Error ? error.message : String(error)).catch(() => undefined);
    throw error;
  }
}

/** A page as the tool would get it: its HTML, or the status it answered (404). Other failures throw. */
async function page(options: PspSyncOptions, url: string): Promise<{ status: number; html: string | null }> {
  try {
    const got = await options.fetch(url, { timeoutMs: 30_000 });
    return { status: 200, html: decodeHtml(got.bytes, got.contentType) };
  } catch (error) {
    if (error instanceof GuidanceHttpError && error.status === 404) return { status: 404, html: null };
    throw error;
  }
}

/** One tisk: its history page, its parts' pages and the files they link. */
async function crawlTisk(db: Db, tisk: { id: number; period: number; number: number; mark: string; parts: number[] }, options: PspSyncOptions): Promise<{ pages: number; docs: number }> {
  const historyUrl = tiskUrl(tisk.period, tisk.number);
  const history = await page(options, historyUrl);
  await savePage(db, { url: historyUrl, tiskId: tisk.id, ...history });
  let pages = 1;
  const parts = new Set<number>([0, ...tisk.parts.filter((p) => p >= 0)]);
  const docIds = new Set<number>();
  if (history.html) {
    let parsed: ReturnType<typeof parseTisk> | null = null;
    try {
      parsed = parseTisk(history.html, historyUrl, tisk.period, tisk.number);
    } catch {
      // A page the parser does not know is kept as it is: the tool says the same about it.
    }
    for (const doc of parsed?.documents ?? []) {
      if (doc.part && doc.part.period === tisk.period && doc.part.number === tisk.number) parts.add(doc.part.part);
      if (doc.documentId) docIds.add(doc.documentId);
    }
  }
  for (const part of [...parts].sort((a, b) => a - b)) {
    const url = tiskTextUrl(tisk.period, tisk.number, part);
    const got = await page(options, url);
    await savePage(db, { url, tiskId: tisk.id, ...got });
    pages++;
    if (!got.html) continue;
    try {
      for (const doc of parseTiskText(got.html, url, tisk.period, tisk.number).documents) if (doc.documentId) docIds.add(doc.documentId);
    } catch {
      // As above: the page is kept, its files are not known.
    }
  }
  const missing = await missingDocs(db, [...docIds]);
  for (const id of missing) await saveDoc(db, await readDoc(id, options, (doc) => saveDoc(db, doc)));
  await markCrawled(db, tisk.id, tisk.mark);
  return { pages, docs: missing.length };
}

/** Files from this size on are marked before they are converted (see readDoc). */
export const MARK_BYTES = 1_000_000;

/**
 * One attached file, read as getPspDocument reads it, every window of a PDF.
 * `mark` stores a large file as unreadable before its conversion starts, and
 * the result replaces it: a file whose conversion kills the process (out of
 * memory, 12/2026) is then passed over by the next run instead of stopping
 * every run at the same place.
 */
export async function readDoc(id: number, options: Pick<PspSyncOptions, "fetch" | "converters">, mark?: (doc: DocInput) => Promise<void>): Promise<DocInput> {
  const empty = { pages: null, text: null, error: null, bytes: null, windows: [] };
  let file: { bytes: ArrayBuffer; url: string };
  try {
    file = await pspFile(id, async (url) => {
      const got = await options.fetch(url, { timeoutMs: 120_000 });
      return { bytes: got.bytes.buffer.slice(got.bytes.byteOffset, got.bytes.byteOffset + got.bytes.byteLength) as ArrayBuffer, url: got.url };
    });
  } catch (error) {
    if (error instanceof SourceError) return { id, url: `orig2.sqw?idd=${id}`, format: "unknown", ...empty, error: { kind: error.kind, message: error.message, hint: error.hint } };
    if (error instanceof GuidanceHttpError && error.status === 404) {
      return { id, url: error.url, format: "unknown", ...empty, error: { kind: "NOT_FOUND", message: `psp.cz has no document at ${error.url} (HTTP 404).`, hint: "The document_id comes from psp_get_tisk's document list." } };
    }
    throw error;
  }
  const bytes = file.bytes.byteLength;
  if (mark && bytes >= MARK_BYTES) {
    const error = { kind: "UPSTREAM_ERROR", message: `Document ${id}: its conversion did not finish.`, hint: `Open it yourself: ${file.url}` };
    await mark({ id, url: file.url, format: sniffDocument(new Uint8Array(file.bytes)), ...empty, bytes, error });
  }
  const read = (range: [number, number]) => extractDocument(SOURCE, file, range, { label: String(id), converters: options.converters });
  try {
    const first = await read([1, PDF_PAGES_PER_CALL]);
    if (!first.pdf) return { id, url: first.url, format: first.format, ...empty, bytes, text: first.text };
    const windows = [{ from: first.pdf.range[0], to: first.pdf.range[1], text: first.text, warnings: first.pdf.warnings }];
    const pages = Math.min(first.pdf.pages, MAX_PDF_PAGES);
    for (let from = first.pdf.range[1] + 1; from <= pages; from += PDF_PAGES_PER_CALL) {
      // A window that cannot be read is left out: the tool asks psp.cz for it, and from it on.
      const next = await read([from, Math.min(pages, from + PDF_PAGES_PER_CALL - 1)]).catch(() => null);
      if (!next?.pdf || next.pdf.range[1] < from) break;
      windows.push({ from: next.pdf.range[0], to: next.pdf.range[1], text: next.text, warnings: next.pdf.warnings });
    }
    return { id, url: first.url, format: "pdf", ...empty, bytes, pages: first.pdf.pages, windows };
  } catch (error) {
    if (error instanceof SourceError) {
      return { id, url: file.url, format: sniffDocument(new Uint8Array(file.bytes)), ...empty, bytes, error: { kind: error.kind, message: error.message, hint: error.hint } };
    }
    throw error;
  }
}
