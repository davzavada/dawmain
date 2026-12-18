import { SourceError } from "./shared/errors";
import { fetchUpstream } from "./shared/http";
import { PDF_PAGES_PER_CALL, extractDocument, sniffDocument, type ExtractedDocument } from "./shared/documents";
import { DOCUMENT_TTL_MS, TtlCache, memoKey } from "./shared/cache";
import { noteMirrorFallback } from "./shared/mirror-route";
import { getMirrorOdokMaterial, mirrorConfigured, searchMirrorOdok, type MirrorOdokSearchParams } from "./mirror";
import type { OdokMaterial, OdokMaterialSummary } from "@/src/mirror/api/odok";
import { odokMaterialUrl } from "@/src/mirror/api/odok";
import { materialRow } from "@/src/mirror/odok/opendata";

/**
 * ODok / eKLEP — the government's legislative stage (Úřad vlády,
 * https://odok.gov.cz/portal/veklep/): every návrh zákona, nařízení vlády,
 * vyhláška, věcný záměr and stanovisko vlády k poslaneckému návrhu from its
 * entry into the připomínkové řízení to the government's approval.
 *
 * The CATALOGUE comes from the mirror (src/mirror/odok: the yearly open-data
 * files, nightly) — the search is the mirror's alone. What a material holds
 * beyond its catalogue record — its versions (verze do připomínkového řízení,
 * verze pro jednání vlády, projednaná verze …), the comments of the
 * připomínkové řízení (zásadní, doporučující, bez připomínek) and the files
 * themselves (návrh, důvodová zpráva, RIA, platné znění s vyznačením změn,
 * vypořádání připomínek) — is read from the portal, for one material, when
 * the user asks for it. The portal's robots.txt forbids crawling, so nothing
 * here walks it: one material's JSON, one file, each a user's request.
 *
 *   material         /portal/veklep/material/{pid}/json
 *   versions         /portal/veklep/material/verze/{pid}/json      → versions_list
 *   comments         /portal/veklep/material/pripominky/{pid}/json → reviews_list
 *   a file           https://www.odok.cz/portal/services/download/attachment/{pid}/
 * (captured 12/2026, tests/fixtures/odok/).
 */

export const SOURCE = "ODok / eKLEP (Úřad vlády)";

const PORTAL = "https://odok.gov.cz/portal/veklep/material";
const attachmentUrl = (pid: string) => `https://www.odok.cz/portal/services/download/attachment/${encodeURIComponent(pid)}/`;

export const ODOK_PID = /^[A-Z0-9]{8,20}$/;

const jsonCache = new TtlCache<unknown>(DOCUMENT_TTL_MS, 24);
const fileCache = new TtlCache<ExtractedDocument>(DOCUMENT_TTL_MS, 6);

function checkPid(pid: string, what = "pid"): void {
  if (!ODOK_PID.test(pid)) throw new SourceError(SOURCE, "INPUT_INVALID", `${what} "${pid}" is not an ODok identifier.`, "ODok identifiers look like KORND34KYGTD; odok_search gives them.");
}

async function portalJson(url: string): Promise<unknown> {
  return jsonCache.through(url, async () => {
    const response = await fetchUpstream(SOURCE, url, { headers: { accept: "application/json" } });
    if (response.status === 404) throw new SourceError(SOURCE, "NOT_FOUND", `ODok has nothing at ${url} (HTTP 404).`, "Check the pid (odok_search gives it).");
    if (!response.ok) throw new SourceError(SOURCE, "UPSTREAM_ERROR", `ODok answered HTTP ${response.status} for ${url}.`, "Try again in a minute.");
    const body = await response.text();
    try {
      return JSON.parse(body);
    } catch {
      // The portal answers an unknown material with its HTML "nenalezeno" page.
      throw new SourceError(SOURCE, "NOT_FOUND", `ODok shows no material at ${url}.`, "Check the pid (odok_search gives it).");
    }
  });
}

// ---------- the catalogue (mirror) ----------

export async function searchOdok(params: MirrorOdokSearchParams): Promise<{ total: number; hits: OdokMaterialSummary[] }> {
  if (!mirrorConfigured()) {
    throw new SourceError(SOURCE, "UPSTREAM_UNREACHABLE", "The ODok catalogue is kept in the Dawmain database, which this server is not connected to.", "Search the portal yourself: https://odok.gov.cz/portal/veklep/");
  }
  const result = await searchMirrorOdok(params);
  return result ?? { total: 0, hits: [] };
}

/**
 * One material's catalogue record: the mirror's, else (a material entered
 * since the last night, or the database down) the portal's own JSON, read
 * the way the open data are.
 */
export async function getOdokMaterial(pid: string): Promise<OdokMaterial> {
  checkPid(pid);
  if (mirrorConfigured()) {
    try {
      const held = await getMirrorOdokMaterial(pid);
      if (held) return held;
      noteMirrorFallback(`the Dawmain database does not hold ODok material ${pid}`, "missing");
    } catch (error) {
      noteMirrorFallback(`the Dawmain database failed (${error instanceof Error ? error.message : String(error)})`, "outage");
    }
  }
  const row = materialRow(await portalJson(`${PORTAL}/${pid}/json`));
  if (!row) throw new SourceError(SOURCE, "NOT_FOUND", `ODok shows no material ${pid}.`, "Check the pid (odok_search gives it).");
  return {
    pid: row.pid,
    ref: row.ref,
    refAuthor: row.refAuthor,
    type: row.type,
    typeName: row.typeName,
    status: row.status,
    statusName: row.statusName,
    title: row.title,
    author: row.author,
    authorName: row.authorName,
    created: row.created,
    modified: row.modified,
    reviewUntil: row.reviewUntil,
    reviewers: row.reviewers,
    description: row.description,
    reason: row.reason,
    keywords: row.keywords,
    lawAreas: row.lawAreas,
    amends: row.amends,
    attachments: row.attachments.map((a) => ({ pid: a.pid, type: a.type, type_name: a.typeName, name: a.name, size: a.size, modified: a.modified })),
    governmentProgram: row.governmentProgram,
    tisk: null,
    pspClaimed: row.pspPeriod !== null && row.pspNumber !== null ? { period: row.pspPeriod, number: row.pspNumber } : null,
    url: odokMaterialUrl(row.pid),
  };
}

// ---------- versions and comments (portal, one material) ----------

export interface OdokFile {
  pid: string;
  type: string | null;
  typeName: string | null;
  name: string;
  size: number | null;
}

export interface OdokVersion {
  pid: string;
  kind: string | null;
  status: string | null;
  date: string | null;
  files: OdokFile[];
}

export interface OdokComment {
  pid: string;
  from: string | null;
  kind: string | null;
  kindCode: string | null;
  date: string | null;
  ref: string | null;
  files: OdokFile[];
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null);
const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.replace(/\s+/g, " ").trim() : null);

function filesOf(item: Json): OdokFile[] {
  const list = Array.isArray(item.attachments) ? item.attachments : [];
  return list
    .map(obj)
    .filter((a): a is Json => a !== null && str(a.pid) !== null)
    .sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0))
    .map((a) => ({
      pid: str(a.pid)!,
      type: str(obj(a.type)?.id),
      typeName: str(obj(a.type)?.name),
      name: str(a.old_name) ?? str(a.name) ?? str(a.pid)!,
      size: typeof a.size === "number" ? a.size : null,
    }));
}

/** The versions_list of a material's verze JSON, oldest first. Pure — unit-tested. */
export function parseVersions(json: unknown): OdokVersion[] {
  const list = obj(json)?.versions_list;
  if (!Array.isArray(list)) return [];
  return list
    .map(obj)
    .filter((v): v is Json => v !== null)
    .map((v) => ({
      pid: str(obj(v.identifier)?.pid) ?? str(v.pid) ?? "",
      kind: str(obj(v.version_type)?.name),
      status: str(obj(v.status)?.name),
      date: str(v.date_authorized) ?? str(obj(v.metadata)?.date_created),
      files: filesOf(v),
    }))
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
}

/** The reviews_list of a material's připomínky JSON: who commented, how, with which files. Pure — unit-tested. */
export function parseComments(json: unknown): OdokComment[] {
  const list = obj(json)?.reviews_list;
  if (!Array.isArray(list)) return [];
  return list
    .map(obj)
    .filter((r): r is Json => r !== null)
    .map((r) => ({
      pid: str(r.pid) ?? "",
      from: str(obj(obj(r.author)?.organization)?.name),
      kind: str(obj(r.review_type)?.name),
      kindCode: str(obj(r.review_type)?.id),
      date: str(r.date_authorized) ?? str(obj(r.metadata)?.date_created),
      ref: str(obj(r.identifier)?.id_no_ext),
      files: filesOf(r),
    }))
    .sort((a, b) => (a.from ?? "").localeCompare(b.from ?? "", "cs"));
}

export async function getOdokVersions(pid: string): Promise<OdokVersion[]> {
  checkPid(pid);
  return parseVersions(await portalJson(`${PORTAL}/verze/${pid}/json`));
}

export async function getOdokComments(pid: string): Promise<OdokComment[]> {
  checkPid(pid);
  return parseComments(await portalJson(`${PORTAL}/pripominky/${pid}/json`));
}

// ---------- one file ----------

/** The text of one attached file (PDF by windows of pages, DOCX whole). A ZIP, a .doc or a scan: the link to open it. */
export async function getOdokFile(pid: string, pdfRange: [number, number] = [1, PDF_PAGES_PER_CALL]): Promise<ExtractedDocument> {
  checkPid(pid, "attachment");
  const url = attachmentUrl(pid);
  return fileCache.through(memoKey("odok-file", { pid, pdfRange }), async () => {
    const response = await fetchUpstream(SOURCE, url, { headers: { accept: "*/*" }, timeoutMs: 40_000 });
    if (response.status === 404) throw new SourceError(SOURCE, "NOT_FOUND", `ODok has no file at ${url} (HTTP 404).`, "The attachment pid comes from odok_get_material's file lists.");
    if (!response.ok) throw new SourceError(SOURCE, "UPSTREAM_ERROR", `ODok answered HTTP ${response.status} for ${url}.`, "Try again in a minute.");
    const bytes = await response.arrayBuffer();
    if (sniffDocument(new Uint8Array(bytes)) === "docx" && !isDocx(new Uint8Array(bytes))) {
      throw new SourceError(SOURCE, "UPSTREAM_ERROR", `File ${pid} is a ZIP archive (or another Office file than Word).`, `This server reads PDF and DOCX. Open it yourself: ${url}`);
    }
    return extractDocument(SOURCE, { bytes, url }, pdfRange, { label: pid });
  });
}

/** A ZIP whose entries are a Word document's (word/…): its central directory, at the end, names them all. Pure. */
export function isDocx(bytes: Uint8Array): boolean {
  const latin = (part: Uint8Array) => new TextDecoder("latin1").decode(part);
  return latin(bytes.subarray(Math.max(0, bytes.length - 65_536))).includes("word/document") || latin(bytes.subarray(0, 65_536)).includes("word/document");
}
