import { layoutToDmd, PDF_CONVERTER, readPdf } from "@/src/files/convert/pdf";
import { ConvertError, DEFAULT_CONVERT_OPTIONS } from "@/src/files/convert/types";
import { normalizeDmd } from "@/src/files/dmd/normalize";
import { DMD_LIMITS, DmdLimitError } from "@/src/files/dmd/types";
import { sniffDocument } from "@/src/sources/shared/documents";
import { HTML_CONVERTER, htmlToDmd } from "./html-dmd";

/**
 * A downloaded file as DMD. PDF goes through the converter of Vlastní
 * zdroje (pages, headings, footnotes), DOCX through mammoth's HTML and the
 * HTML reader here. Anything else (XLSX, legacy .doc, pictures) is kept as
 * the original only: `status` says why there is no text. Nothing throws for
 * a bad file — one unreadable attachment must not stop a document.
 */

export type TextStatus = "ok" | "empty" | "scan" | "encrypted" | "broken" | "too-large" | "unsupported";

export interface Converted {
  /** pdf, docx, html, or the file's extension for what is not read. */
  format: string;
  status: TextStatus;
  dmd: string | null;
  converter: string | null;
  pages: number | null;
  warnings: string[];
}

export const DOCX_CONVERTER = "docx-html@1";

/** A PDF longer than this is read in runs of pages and joined: the layout holds the whole run in memory. */
const PDF_RUN_PAGES = 400;

let workerReady: Promise<unknown> | null = null;
/** pdf.js's fake worker must be loaded before the first document (see src/zotero/pdf-text.ts). */
function ensurePdfWorker(): Promise<unknown> {
  // @ts-expect-error pdfjs-dist ships no types for the worker entry
  workerReady ??= import("pdfjs-dist/legacy/build/pdf.worker.mjs").catch((error: unknown) => {
    workerReady = null;
    throw error;
  });
  return workerReady;
}

const CONVERT_STATUS: Record<ConvertError["code"], TextStatus> = {
  scan: "scan",
  encrypted: "encrypted",
  broken: "broken",
  too_large: "too-large",
  unsupported: "unsupported",
};

function extensionOf(url: string): string {
  const name = url.split(/[?#]/)[0].split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : "bin";
}

async function convertPdf(bytes: Uint8Array): Promise<Converted> {
  const base = { format: "pdf", converter: PDF_CONVERTER };
  try {
    await ensurePdfWorker();
    const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const doc = await readPdf(data);
    const pages = doc.pages.length;
    if (pages > DMD_LIMITS.maxPages) return { ...base, status: "too-large", dmd: null, pages, warnings: [`PDF má ${pages} stran`] };
    const warnings: string[] = [];
    const chunks: string[] = [];
    for (let from = 1; from <= pages; from += PDF_RUN_PAGES) {
      const result = layoutToDmd(doc, { ...DEFAULT_CONVERT_OPTIONS, pageRange: [from, Math.min(pages, from + PDF_RUN_PAGES - 1)] });
      chunks.push(result.dmd);
      warnings.push(...result.warnings);
    }
    const dmd = normalizeDmd(chunks.join("\n\n")).text;
    if (dmd.length > DMD_LIMITS.maxChars) return { ...base, status: "too-large", dmd: null, pages, warnings };
    return { ...base, status: dmd.trim() ? "ok" : "empty", dmd: dmd.trim() ? dmd : null, pages, warnings: [...new Set(warnings)] };
  } catch (error) {
    if (error instanceof ConvertError) return { ...base, status: CONVERT_STATUS[error.code], dmd: null, pages: null, warnings: [error.message] };
    if (error instanceof DmdLimitError) return { ...base, status: "too-large", dmd: null, pages: null, warnings: [error.message] };
    return { ...base, status: "broken", dmd: null, pages: null, warnings: [error instanceof Error ? error.message : String(error)] };
  }
}

async function convertDocx(bytes: Uint8Array): Promise<Converted> {
  const base = { format: "docx", converter: DOCX_CONVERTER, pages: null };
  try {
    const mod = (await import("mammoth")) as typeof import("mammoth") & { default?: typeof import("mammoth") };
    const mammoth = mod.default ?? mod;
    const result = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) }, { convertImage: mammoth.images.imgElement(async () => ({ src: "" })) });
    const dmd = htmlToDmd(result.value);
    return { ...base, status: dmd ? "ok" : "empty", dmd: dmd || null, warnings: [] };
  } catch (error) {
    return { ...base, status: "broken", dmd: null, warnings: [error instanceof Error ? error.message : String(error)] };
  }
}

export async function convertFile(file: { url: string; bytes: Uint8Array }): Promise<Converted> {
  const format = sniffDocument(file.bytes);
  if (format === "pdf") return convertPdf(file.bytes);
  // A ZIP container is a DOCX only when it says so: XLSX and PPTX open with the same bytes.
  if (format === "docx" && /^do[ct][xm]$/.test(extensionOf(file.url))) return convertDocx(file.bytes);
  if (format === "html") {
    const dmd = htmlToDmd(new TextDecoder("utf-8").decode(file.bytes));
    return { format: "html", status: dmd ? "ok" : "empty", dmd: dmd || null, converter: HTML_CONVERTER, pages: null, warnings: [] };
  }
  return { format: extensionOf(file.url), status: "unsupported", dmd: null, converter: null, pages: null, warnings: [] };
}
