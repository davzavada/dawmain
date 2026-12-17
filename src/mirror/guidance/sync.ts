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
import { findDoc, liveParts, markGoneDocs, saveDoc, touchDoc, type GuidanceCounts, type StoredPart } from "./store";
import type { GuidanceContext, GuidanceCrawler, GuidanceDocInput, GuidancePartInput, GuidanceSource } from "./types";

/**
 * `mirror guidance sync`: read what a source lists now and store it.
 *
 * A document whose change marker is the stored one is only noted as seen.
 * Otherwise its parts are read: a file whose own marker is unchanged is
 * kept without a download, any other is downloaded and converted. One
 * unreadable file or one failed document never stops the run; a 429 / 403
 * stops the source (SourceStopped). Documents the source no longer lists
 * are marked gone only after a run that read the whole listing without a
 * single failure.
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

export interface SyncGuidanceOptions {
  /** Read every document and file again, whatever the change markers say. */
  refetch?: boolean;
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

async function readParts(
  ctx: GuidanceContext,
  doc: GuidanceDocInput,
  live: Awaited<ReturnType<typeof liveParts>>,
  options: SyncGuidanceOptions,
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
      stored.push({ kind: "kept", partId: before.id, ...base });
      continue;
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
): Promise<{ complete: boolean; gone: number }> {
  let stoppedEarly = false;
  for await (const doc of crawler.discover(ctx)) {
    if (ctx.shouldStop?.()) {
      stoppedEarly = true;
      break;
    }
    counts.docs++;
    try {
      const state = db ? await findDoc(db, doc.source, doc.sourceId) : null;
      if (db && state && !state.gone && !options.refetch && doc.fingerprint && state.fingerprint === doc.fingerprint) {
        await touchDoc(db, state.id);
        options.report?.({ ...reportOf(doc, [], false), unchanged: true });
        continue;
      }
      const live = db && state ? await liveParts(db, state.id) : [];
      const { stored, failed } = await readParts(ctx, doc, live, options);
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
    } catch (error) {
      if (error instanceof SourceStopped) throw error;
      counts.failed++;
      ctx.log(`${doc.source}: ${doc.sourceId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // A pilot (limit) or a stopped run saw only a part of the listing.
  const complete = !stoppedEarly && ctx.limit === undefined && counts.failed === 0;
  const gone = db && complete ? await markGoneDocs(db, crawler.source, runStartedAt) : 0;
  return { complete, gone };
}
