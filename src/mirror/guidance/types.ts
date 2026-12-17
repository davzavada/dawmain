import type { Pacer } from "../http";

/**
 * Metodiky a stanoviska úřadů kept locally (migration 0028). A source lists
 * its documents; each document has parts: a file to download, or a text the
 * source already read (a page body, one topic of the EUIPO Guidelines).
 * Every field holds what the source states — nothing is inferred.
 */

export const GUIDANCE_SOURCES = ["edpb", "uoou", "euipo", "upv_cz", "upv_sk", "nukib", "nbu_sk"] as const;
export type GuidanceSource = (typeof GUIDANCE_SOURCES)[number];

export type GuidanceArea = "osobni-udaje" | "dusevni-vlastnictvi" | "kyberneticka-bezpecnost";
export type GuidanceLang = "cs" | "sk" | "en";

export const GUIDANCE_AREA: Record<GuidanceSource, GuidanceArea> = {
  edpb: "osobni-udaje",
  uoou: "osobni-udaje",
  euipo: "dusevni-vlastnictvi",
  upv_cz: "dusevni-vlastnictvi",
  upv_sk: "dusevni-vlastnictvi",
  nukib: "kyberneticka-bezpecnost",
  nbu_sk: "kyberneticka-bezpecnost",
};

/** Bytes as the source sent them. */
export interface GuidanceBytes {
  url: string;
  contentType: string | null;
  bytes: Uint8Array;
}

interface PartBase {
  /** Names the part within its document: the file's URL, a topic id, "body". */
  key: string;
  title: string;
  /** Headings above the part in the source's own table of contents. */
  path?: string[];
  /** Where a reader opens it. */
  url: string;
  /** null: the source does not say. */
  lang: GuidanceLang | null;
  /** The source's change marker (size, hash, date): with it unchanged a stored file is not downloaded again. */
  fingerprint?: string | null;
}

/** A file the sync downloads and converts (PDF, DOCX; anything else is kept without text). */
export interface FilePart extends PartBase {
  kind: "file";
  fileUrl: string;
}

/** A text the source module read itself: its DMD and the response it came from. */
export interface TextPart extends PartBase {
  kind: "text";
  dmd: string;
  converter: string;
  original: GuidanceBytes;
}

export type GuidancePartInput = FilePart | TextPart;

export interface GuidanceDocInput {
  source: GuidanceSource;
  sourceId: string;
  url: string;
  title: string;
  docType: string | null;
  number: string | null;
  lang: GuidanceLang;
  /** YYYY-MM-DD. */
  issuedOn: string | null;
  version: string | null;
  status: string | null;
  topics: string[];
  meta: Record<string, unknown>;
  /** The source's change marker of the whole document; unchanged = `parts` is not called. */
  fingerprint?: string | null;
  /** Read the document's parts (network). Called only for a new or changed document. */
  parts(): Promise<GuidancePartInput[]>;
}

export interface GuidanceContext {
  pacer: Pacer;
  log(line: string): void;
  /** GET through the pacer (and the disk cache, when one is set). */
  fetch(url: string, options?: { accept?: string; maxBytes?: number; timeoutMs?: number }): Promise<GuidanceBytes>;
  /** Pilot: stop listing after this many documents. */
  limit?: number;
  shouldStop?(): boolean;
}

export interface GuidanceCrawler {
  source: GuidanceSource;
  /** Named in logs and in upstream measurements. */
  label: string;
  /** Requests per second. */
  rps: number;
  /**
   * Every document the source lists now. `complete: false` on the last
   * yielded batch is not expressed here: a crawler that could not read its
   * whole listing throws.
   */
  discover(ctx: GuidanceContext): AsyncGenerator<GuidanceDocInput>;
}

export function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}
