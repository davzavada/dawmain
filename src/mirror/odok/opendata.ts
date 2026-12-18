import { foldTitle } from "../psp/opendata";

/**
 * ODok / eKLEP open data (Úřad vlády): https://odok.gov.cz/portal/katalog/stranky/opendata/
 *
 *   https://www.odok.cz/opendata/dataset/odok/requests_YYYY.json   (2007 → this year)
 *
 * One JSON a year: { requests: [material, …] } — each material once, in the
 * file of the year of its last change (metadata.date_modified). A material
 * changed again later is ALSO left in the older file with its older state
 * (171 of 8 763 in 12/2026), so the record with the newest date_modified
 * stands. The 2018 file wraps each record as Elasticsearch hits do
 * ({_source: material}). Schema: material_schema_v2.json on the same page.
 *
 * Only these yearly files are read. The portal itself (odok.gov.cz/portal,
 * odok.cz/portal) forbids robots everything (robots.txt "Disallow: /"): its
 * pages are read one material at a time, when a user asks (src/sources/odok.ts).
 */

export const ODOK_OPENDATA_BASE = "https://www.odok.cz/opendata/dataset/odok";
export const ODOK_FIRST_YEAR = 2007;

export const odokYearUrl = (year: number) => `${ODOK_OPENDATA_BASE}/requests_${year}.json`;

export interface OdokAttachment {
  pid: string;
  type: string | null;
  typeName: string | null;
  name: string;
  size: number | null;
  modified: string | null;
}

export interface MaterialRow {
  pid: string;
  ref: string | null;
  refAuthor: string | null;
  type: string | null;
  typeName: string | null;
  status: string | null;
  statusName: string | null;
  title: string;
  author: string | null;
  authorName: string | null;
  created: string | null;
  modified: string;
  reviewUntil: string | null;
  reviewers: string[];
  description: string | null;
  reason: string | null;
  keywords: string[];
  lawAreas: string[];
  amends: string[];
  attachments: OdokAttachment[];
  pspPeriod: number | null;
  pspNumber: number | null;
  governmentProgram: string | null;
  titleFolded: string;
  textFolded: string;
}

type Json = Record<string, unknown>;

const obj = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null);
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.replace(/\s+/g, " ").trim() : null);
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.map(text).filter((v): v is string => v !== null) : []);
const stamp = (value: unknown): string | null => {
  const v = text(value);
  return v && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null;
};
const positive = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : Number(text(value));
  return Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * The Sbírka numbers a title names — "mění zákon č. 273/2008 Sb.", "vyhlášky
 * 438/2006 Sb." — as "273/2008", in order, once each. A number without its
 * figure ("vyhlášky č. …/2008 Sb.", a draft's own number left blank) is not one. Pure.
 */
export function actsNamed(title: string): string[] {
  const found: string[] = [];
  for (const m of title.matchAll(/(?<![\d/])(\d{1,4})\s*\/\s*((?:19|20)\d{2})\s*Sb\b/g)) {
    const act = `${Number(m[1])}/${m[2]}`;
    if (!found.includes(act)) found.push(act);
  }
  return found;
}

/** One record of the open data → its row; null when it has no pid, title or date of change. Pure. */
export function materialRow(record: unknown): MaterialRow | null {
  const item = obj(obj(record)?._source) ?? obj(record);
  if (!item) return null;
  const pid = text(item.pid);
  const title = text(item.title);
  const modified = stamp(obj(item.metadata)?.date_modified);
  if (!pid || !title || !modified) return null;
  const identifier = obj(item.identifier);
  const type = obj(item.type);
  const status = obj(item.status);
  const organization = obj(obj(item.author)?.organization);
  const review = obj(item.review_process);
  const psp = obj(item.psp);
  const pspNumber = positive(psp?.id);
  const pspPeriod = positive(psp?.period);
  const attachments: OdokAttachment[] = [];
  for (const a of Array.isArray(item.attachments) ? item.attachments : []) {
    const att = obj(a);
    const attPid = text(att?.pid);
    if (!att || !attPid) continue;
    attachments.push({
      pid: attPid,
      type: text(obj(att.type)?.id),
      typeName: text(obj(att.type)?.name),
      name: text(att.old_name) ?? text(att.name) ?? attPid,
      size: typeof att.size === "number" ? att.size : null,
      modified: stamp(att.date_modified),
    });
  }
  const description = text(item.description);
  const reason = text(item.reason);
  const keywords = texts(item.keywords);
  return {
    pid,
    ref: text(identifier?.id_no),
    refAuthor: text(identifier?.id_no_ext),
    type: text(type?.id),
    typeName: text(type?.name),
    status: text(status?.id),
    statusName: text(status?.name),
    title,
    author: text(organization?.id),
    authorName: text(organization?.name),
    created: stamp(obj(item.metadata)?.date_created),
    modified,
    reviewUntil: stamp(review?.date_finish),
    reviewers: (Array.isArray(review?.reviewers) ? review.reviewers : []).map((r) => text(obj(r)?.name) ?? text(obj(r)?.id)).filter((r): r is string => r !== null),
    description,
    reason,
    keywords,
    lawAreas: texts(item.law_areas),
    amends: actsNamed(title),
    attachments,
    // A period without a number (or the reverse) links nothing.
    pspPeriod: pspNumber !== null && pspPeriod !== null && pspPeriod <= 99 ? pspPeriod : null,
    pspNumber: pspNumber !== null && pspPeriod !== null && pspPeriod <= 99 ? pspNumber : null,
    governmentProgram: stamp(obj(item.government_program)?.date)?.slice(0, 10) ?? null,
    titleFolded: foldTitle(title),
    textFolded: foldTitle([title, description, reason, ...keywords].filter(Boolean).join(" ")),
  };
}

/** The materials of one yearly file, the newest record of each pid. Pure. */
export function readYear(json: unknown): MaterialRow[] {
  const list = obj(json)?.requests ?? json;
  if (!Array.isArray(list)) throw new Error("ODok open data: no requests list");
  return newest(list.map(materialRow).filter((r): r is MaterialRow => r !== null));
}

/** One row a pid: the one changed last. Pure. */
export function newest(rows: MaterialRow[]): MaterialRow[] {
  const byPid = new Map<string, MaterialRow>();
  for (const row of rows) {
    const held = byPid.get(row.pid);
    if (!held || held.modified < row.modified) byPid.set(row.pid, row);
  }
  return [...byPid.values()];
}
