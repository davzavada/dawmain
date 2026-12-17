import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Db } from "../db/client";
import { SourceStopped } from "../http";
import { convertFile, type Converted } from "./convert";
import { sha256Hex } from "./fetch";
import { indexGuidanceDoc } from "./search-index";
import { edpbCrawler } from "./sources/edpb";
import { euipoCrawler } from "./sources/euipo";
import { nbuCrawler } from "./sources/nbu";
import { nukibCrawler } from "./sources/nukib";
import { uoouCrawler } from "./sources/uoou";
import { upvCzCrawler, upvSkCrawler } from "./sources/upv";
import { findDoc, goneCandidates, liveParts, markGoneDocs, saveDoc, seenDoc, touchDoc, type GuidanceCounts, type LivePart, type StoredPart } from "./store";
import type { GuidanceContext, GuidanceCrawler, GuidanceDocInput, GuidanceFileHead, GuidancePartInput, GuidanceSource } from "./types";

/**
 * `mirror guidance sync`: read what a source lists now and store it.
 *
 * A document whose change marker is the stored one is only noted as seen.
 * Otherwise its parts are read: a file whose own marker is unchanged is
 * kept without a download, any other is downloaded and converted. One
 * unreadable file or one failed document never stops the run; a 429 / 403
 * stops the source (SourceStopped), and so do MAX_UNREADABLE_IN_A_ROW
 * documents in a row that cannot be read (the source is down, or its pages
 * changed). A few failures scattered through the run leave it a success with
 * a count; more than FAILED_GUARD allows make the CLI record it as failed.
 *
 * Documents the source no longer lists are marked gone after a run that
 * read the whole listing. A document that is listed but failed is not
 * among them: it is noted as seen. When more of the source would go at once
 * than GONE_GUARD allows, nothing is marked and the run says so — a changed
 * listing page looks exactly like that.
 *
 * A file whose marker stands is kept, but a marker that is only the text
 * beside the link does not see a file replaced under the same address:
 * where the crawler asks for it (recheckFiles), each kept file is asked for
 * its headers once in RECHECK_WEEKS and downloaded again when they say it
 * changed since it was last read.
 *
 * Without a database (`db: null`, the CLI's --dry-run) nothing is stored:
 * every document is read and converted and reported through `report`.
 */

export const GUIDANCE_CRAWLERS: Record<GuidanceSource, GuidanceCrawler> = {
  edpb: edpbCrawler,
  uoou: uoouCrawler,
  euipo: euipoCrawler,
  upv_cz: upvCzCrawler,
  upv_sk: upvSkCrawler,
  nukib: nukibCrawler,
  nbu_sk: nbuCrawler,
};

export interface PartReport {
  key: string;
  title: string;
  path: string[];
  url: string;
  lang: string | null;
  kept: boolean;
  format: string | null;
  status: string | null;
  pages: number | null;
  chars: number;
  headings: number;
  bytes: number;
  warnings: string[];
}

export interface DocReport {
  source: GuidanceSource;
  sourceId: string;
  url: string;
  title: string;
  docType: string | null;
  number: string | null;
  lang: string;
  issuedOn: string | null;
  version: string | null;
  status: string | null;
  topics: string[];
  unchanged: boolean;
  changed: boolean | null;
  parts: PartReport[];
}

/** This many listed documents in a row that cannot be read end the run with an error. */
export const MAX_UNREADABLE_IN_A_ROW = 5;

/** Nothing is marked gone when the run missed more than `min` documents and more than `share` of the source. */
export const GONE_GUARD = { min: 5, share: 0.2 } as const;

/** A run in which more than `min` documents and more than `share` of the listing failed ends as an error. */
export const FAILED_GUARD = { min: 5, share: 0.2 } as const;

/** Whether so much of the run failed that it counts as failed whole (a download host down, a page layout changed). Pure. */
export function tooManyFailed(counts: Pick<GuidanceCounts, "docs" | "failed">): boolean {
  return counts.failed > FAILED_GUARD.min && counts.failed > counts.docs * FAILED_GUARD.share;
}

/** A kept file's headers are asked for once in this many weekly runs. */
export const RECHECK_WEEKS = 4;
const WEEK_MS = 7 * 86_400_000;

/** Whether the file under `key` is in this week's share of the header check: each file once in RECHECK_WEEKS. Pure. */
export function recheckDue(key: string, now: Date): boolean {
  return parseInt(sha256Hex(key).slice(0, 8), 16) % RECHECK_WEEKS === Math.floor(now.getTime() / WEEK_MS) % RECHECK_WEEKS;
}

/** Whether the headers say the file is not the one stored: changed after it was last read, or of another size. Pure. */
export function headSaysChanged(head: GuidanceFileHead, stored: Pick<LivePart, "originalBytes" | "fetchedAt">): boolean {
  if (head.lastModified && stored.fetchedAt && head.lastModified.getTime() > stored.fetchedAt.getTime()) return true;
  return head.contentLength !== null && stored.originalBytes !== null && head.contentLength !== stored.originalBytes;
}

export interface SyncGuidanceOptions {
  /** Read every document and file again, whatever the change markers say. */
  refetch?: boolean;
  /** Mark gone whatever the run did not see, however much of the source it is (after a human looked). */
  acceptGone?: boolean;
  /** The run's clock, for the weekly share of the header check (tests). */
  now?: Date;
  report?(doc: DocReport): void;
  /** Dry run: write each part's DMD here to look at. */
  dumpDir?: string | null;
}

function textConverted(part: Extract<GuidancePartInput, { kind: "text" }>): Converted {
  const dmd = part.dmd.trim();
  return { format: "html", status: dmd ? "ok" : "empty", dmd: dmd || null, converter: part.converter, pages: null, warnings: [] };
}

function headingCount(dmd: string | null): number {
  return dmd ? (dmd.match(/^#{1,6} /gm)?.length ?? 0) : 0;
}

/** A kept file's turn in the header check: true when the server says it is no longer the stored one. */
async function replacedInPlace(ctx: GuidanceContext, fileUrl: string, before: LivePart, now: Date): Promise<boolean> {
  if (!ctx.head || !recheckDue(before.key, now)) return false;
  try {
    const head = await ctx.head(fileUrl);
    return head !== null && headSaysChanged(head, before);
  } catch (error) {
    if (error instanceof SourceStopped) throw error;
    // No answer this time: the file stays as stored, its next turn is in RECHECK_WEEKS.
    return false;
  }
}

async function readParts(
  ctx: GuidanceContext,
  doc: GuidanceDocInput,
  live: LivePart[],
  options: SyncGuidanceOptions & { recheckFiles?: boolean },
): Promise<{ stored: StoredPart[]; failed: number }> {
  const inputs = await doc.parts();
  const stored: StoredPart[] = [];
  const keys = new Set<string>();
  let failed = 0;
  for (const part of inputs) {
    if (keys.has(part.key)) continue;
    keys.add(part.key);
    const base = { key: part.key, title: part.title, path: part.path ?? [], url: part.url, lang: part.lang };
    if (part.kind === "text") {
      stored.push({ kind: "new", ...base, fingerprint: part.fingerprint ?? null, converted: textConverted(part), original: part.original });
      continue;
    }
    const before = live.find((p) => p.key === part.key);
    if (before && !options.refetch && part.fingerprint && before.fingerprint === part.fingerprint) {
      if (!options.recheckFiles || !(await replacedInPlace(ctx, part.fileUrl, before, options.now ?? new Date()))) {
        stored.push({ kind: "kept", partId: before.id, ...base });
        continue;
      }
      ctx.log(`${doc.source}: ${doc.sourceId}: soubor ${part.fileUrl} se pod stejnou adresou změnil, čtu ho znovu`);
    }
    try {
      const original = await ctx.fetch(part.fileUrl);
      stored.push({ kind: "new", ...base, fingerprint: part.fingerprint ?? null, converted: await convertFile({ url: part.fileUrl, bytes: original.bytes }), original });
    } catch (error) {
      if (error instanceof SourceStopped) throw error;
      failed++;
      ctx.log(`${doc.source}: ${doc.sourceId}: soubor ${part.fileUrl} nestažen (${error instanceof Error ? error.message : String(error)})`);
      // What is stored under the key stays the document's part until the file can be read again.
      if (before) stored.push({ kind: "kept", partId: before.id, ...base });
    }
  }
  return { stored, failed };
}

function reportOf(doc: GuidanceDocInput, stored: StoredPart[], changed: boolean | null): DocReport {
  return {
    source: doc.source,
    sourceId: doc.sourceId,
    url: doc.url,
    title: doc.title,
    docType: doc.docType,
    number: doc.number,
    lang: doc.lang,
    issuedOn: doc.issuedOn,
    version: doc.version,
    status: doc.status,
    topics: doc.topics,
    unchanged: false,
    changed,
    parts: stored.map((part) => ({
      key: part.key,
      title: part.title,
      path: part.path,
      url: part.url,
      lang: part.lang,
      kept: part.kind === "kept",
      format: part.kind === "new" ? part.converted.format : null,
      status: part.kind === "new" ? part.converted.status : null,
      pages: part.kind === "new" ? part.converted.pages : null,
      chars: part.kind === "new" ? (part.converted.dmd?.length ?? 0) : 0,
      headings: part.kind === "new" ? headingCount(part.converted.dmd) : 0,
      bytes: part.kind === "new" ? part.original.bytes.byteLength : 0,
      warnings: part.kind === "new" ? part.converted.warnings : [],
    })),
  };
}

function dump(dir: string, doc: GuidanceDocInput, stored: StoredPart[]): void {
  const folder = path.join(dir, doc.source);
  mkdirSync(folder, { recursive: true });
  const name = sha256Hex(doc.sourceId).slice(0, 12);
  for (const [ord, part] of stored.entries()) {
    if (part.kind === "new" && part.converted.dmd) writeFileSync(path.join(folder, `${name}-${String(ord).padStart(4, "0")}.dmd`), `<!-- ${doc.title} | ${part.title} | ${part.url} -->\n${part.converted.dmd}\n`);
  }
}

export async function syncGuidance(
  crawler: GuidanceCrawler,
  ctx: GuidanceContext,
  db: Db | null,
  options: SyncGuidanceOptions,
  counts: GuidanceCounts,
  runStartedAt: Date,
): Promise<{ complete: boolean; gone: number; heldBack: { unseen: number; live: number } | null }> {
  let stoppedEarly = false;
  let unreadableInARow = 0;
  /** A listed document that could not be read or stored: counted, noted as seen, and the run ends when it keeps happening. */
  const failedDoc = async (source: GuidanceSource, sourceId: string, why: string): Promise<void> => {
    counts.failed++;
    ctx.log(`${source}: ${sourceId}: ${why}`);
    if (db) await seenDoc(db, source, sourceId).catch(() => undefined);
    if (++unreadableInARow >= MAX_UNREADABLE_IN_A_ROW) {
      throw new Error(`${unreadableInARow} documents in a row could not be read (last: ${sourceId}: ${why}) — the source is down or its pages changed`);
    }
  };
  for await (const doc of crawler.discover(ctx)) {
    if (ctx.shouldStop?.()) {
      stoppedEarly = true;
      break;
    }
    counts.docs++;
    if ("unreadable" in doc) {
      await failedDoc(doc.source, doc.sourceId, doc.unreadable);
      continue;
    }
    let failure: string | null = null;
    try {
      const state = db ? await findDoc(db, doc.source, doc.sourceId) : null;
      if (db && state && !state.gone && !options.refetch && doc.fingerprint && state.fingerprint === doc.fingerprint) {
        await touchDoc(db, state.id);
        options.report?.({ ...reportOf(doc, [], false), unchanged: true });
        unreadableInARow = 0;
        continue;
      }
      const live = db && state ? await liveParts(db, state.id) : [];
      const { stored, failed } = await readParts(ctx, doc, live, { ...options, recheckFiles: crawler.recheckFiles });
      if (failed > 0) counts.failed++;
      let changed: boolean | null = null;
      if (db) {
        const saved = await saveDoc(db, doc, stored);
        changed = saved.changed;
        // The search index follows the stored text: only parts whose text is new are derived.
        await indexGuidanceDoc(db, saved.id);
        if (changed) counts.changed++;
      } else if (options.dumpDir) dump(options.dumpDir, doc, stored);
      options.report?.(reportOf(doc, stored, changed));
      unreadableInARow = 0;
    } catch (error) {
      if (error instanceof SourceStopped) throw error;
      failure = error instanceof Error ? error.message : String(error);
    }
    if (failure !== null) await failedDoc(doc.source, doc.sourceId, failure);
  }
  // A pilot (limit) or a stopped run saw only a part of the listing. A crawler that could not read its listing threw.
  const complete = !stoppedEarly && ctx.limit === undefined;
  if (!db || !complete) return { complete, gone: 0, heldBack: null };
  const { unseen, live } = await goneCandidates(db, crawler.source, runStartedAt);
  if (!options.acceptGone && unseen > GONE_GUARD.min && unseen > live * GONE_GUARD.share) return { complete, gone: 0, heldBack: { unseen, live } };
  return { complete, gone: await markGoneDocs(db, crawler.source, runStartedAt), heldBack: null };
}
