/**
 * JSON shapes of the Vlastní soubory web API (GET /api/files/summary,
 * /api/files/documents, /api/files/documents/[id]) —
 * produced on the server (src/files/web.ts), read by the client components
 * in app/(site)/_zdroje. Types only: safe to import from client code.
 */

import type { FilesMode } from "./config";
import type { BibMeta, ConversionQuality, DocStatus, DocType, FileKind, PageLabelSource, ProposedMeta, Rights } from "./types";

/** Per-library document counts. */
export interface LibraryDocCounts {
  total: number;
  ready: number;
  review: number;
  /** queued + processing */
  processing: number;
  error: number;
  /** Ready — what the assistant actually searches. */
  searchable: number;
}

/** One library as the modal, the home page and the nav see it. */
export interface LibrarySummary {
  id: string;
  kind: "user" | "org";
  name: string;
  /** owner of the personal library; manager (org:admin) or member of a team. */
  role: "owner" | "org:admin" | "org:member";
  pro: boolean;
  canUpload: boolean;
  canManageAll: boolean;
  /** URL segment of the library page: "osobni" for the personal library, the team's slug (or id) otherwise. */
  handle: string;
  /** Team logo (Clerk organization image the admin uploaded); null = show initials. Always null for the personal library. */
  logoUrl: string | null;
  /** Storage quota in bytes (originals of the documents). */
  quotaBytes: number;
  /** Bytes of the originals stored or being uploaded; null when not loaded (library without Pro, or the feature is off — no database wake). */
  bytesUsed: number | null;
  /** Null when not loaded (library without Pro, or the feature is off — its list loads when opened). */
  counts: LibraryDocCounts | null;
}

export type SummaryResponse =
  | { state: "signed_out" }
  /** The feature is off on this deployment (env), or the database is not configured. */
  | { state: "unavailable"; mode: FilesMode }
  | {
      state: "ok";
      /** Effective mode: "on", "readonly" (search, read, delete — no uploads) or "off". */
      mode: FilesMode;
      termsAccepted: boolean;
      /** The personal library (Pro or not), then the user's teams by name; empty for a banned account. */
      libraries: LibrarySummary[];
      /** UKAŽ (the doctrine tools) is switched on for this account; the home page shows the row greyed out without it. Absent in older hints: off. */
      ukaz?: boolean;
      /** Largest original one upload may store (LIMITS.maxFileBytes); a bigger file is refused before conversion. */
      maxFileBytes: number;
    };

/** One row of the modal's document list. */
export interface DocumentListItem {
  id: string;
  libraryId: string;
  /** Confirmed (or provisional) title; the file name until ingest wrote one. */
  title: string;
  fileName: string;
  fileKind: FileKind;
  fileBytes: number | null;
  status: DocStatus;
  statusDetail: string | null;
  uploadedAt: string;
  mine: boolean;
  /** May edit metadata: a Pro library, and the uploader or the owner / team manager. */
  canEdit: boolean;
  /** May delete and export the text: the uploader or the owner / team manager — Pro not required. */
  canDelete: boolean;
  docType: DocType;
  /** Where an article appeared ("Právník 2/2024"); null for other types. */
  publication: string | null;
  /** Pages of the PDF; null for a text without pages. */
  physicalPages: number | null;
  billablePages: number;
  /** Conversion flags worth a badge: footnotes unsure, OCR/plain, lost numbering, instruction-like text. */
  flags: string[];
  /** The folder the document sits in; null = the library's root. */
  folderId: string | null;
  /**
   * The original file: "ready" can be downloaded (GET …/original), "uploading"
   * is on its way (or was abandoned mid-way), "missing" was never stored
   * (documents uploaded before originals were kept: only the text exists).
   */
  original: OriginalState;
}

export type OriginalState = "missing" | "uploading" | "ready";

/** A folder of a library. Folders nest; a name is unique among its siblings (case-insensitive). */
export interface FolderItem {
  id: string;
  libraryId: string;
  /** null = in the library's root. */
  parentId: string | null;
  name: string;
  createdAt: string;
  mine: boolean;
}

export interface DocumentListResponse {
  libraryId: string;
  documents: DocumentListItem[];
  folders: FolderItem[];
  total: number;
}

/** The detail / review panel. */
export interface DocumentDetail extends DocumentListItem {
  libraryName: string;
  meta: BibMeta;
  proposed: ProposedMeta | null;
  metaVersion: number;
  confirmedAt: string | null;
  charCount: number;
  pageLabelSource: PageLabelSource;
  converter: string;
  rights: Rights;
  quality: ConversionQuality;
  /** The first ~1,500 characters as plain text (render as text, never as HTML). */
  preview: string;
}

/** Every error body: a fixed Czech message; 409 on upload also names the duplicate. */
export interface ErrorBody {
  error: string;
  duplicate?: { id: string; title: string | null };
  /** 422 from the metadata form: field → Czech message. */
  fields?: Record<string, string>;
}
