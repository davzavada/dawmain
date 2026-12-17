import { HTML_CONVERTER, htmlToDmd } from "../html-dmd";
import { decodeUtf8, unreadableDoc, type GuidanceContext, type GuidanceCrawler, type GuidanceDocInput, type GuidancePartInput } from "../types";

/**
 * NÚKIB portal (portal.nukib.gov.cz), read through the content API of the
 * portal itself: "Podpůrné materiály" (metodiky a doporučení, informativní
 * články, rychlé přehledy) and the FAQ. An item is its text (summary, body
 * and titled sections) and its attached files; its category and tags are
 * the portal's own labels (the colour the portal appends to them is
 * dropped). `_modified` is the item's change marker.
 */

export const NUKIB_ORIGIN = "https://portal.nukib.gov.cz";
const API = `${NUKIB_ORIGIN}/api/v1/cockpit`;

interface Collection {
  /** Content collection of the portal's CMS. */
  name: string;
  /** Where the portal shows it; an item's page is `${route}/${_id}`. */
  route: string;
}

export const NUKIB_COLLECTIONS: Collection[] = [
  { name: "materialy", route: "/informacni-servis/podpurne-materialy" },
  { name: "faq", route: "/informacni-servis/faq/prehled-faq" },
];

export interface NukibFile {
  _id?: string;
  path?: string;
  title?: string;
  mime?: string;
  size?: number;
  _hash?: string;
}

export interface NukibItem {
  _id: string;
  _modified?: number;
  _published?: string;
  title?: string;
  summary?: string;
  content?: string;
  content_sections?: unknown;
  category?: string | null;
  tags?: unknown;
  files?: unknown;
  tlp?: string | null;
  author?: string | null;
  status?: string | null;
}

/** "Metodiky a doporučení:blue" → "Metodiky a doporučení". */
export function nukibLabel(value: string): string {
  return value.replace(/:[a-z]+$/i, "").trim();
}

/** A field the API gives as a list or as that list in a JSON string. */
function listOf<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === "string" && value.trim().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** The item's text as one HTML document: summary, body, then each titled section. Pure — unit-tested. */
export function nukibItemHtml(item: NukibItem): string {
  const sections = listOf<{ title?: string; content?: string }>(item.content_sections);
  return [
    item.summary ?? "",
    item.content ?? "",
    ...sections.map((s) => `${s.title?.trim() ? `<h2>${escapeHtml(s.title.trim())}</h2>` : ""}${s.content ?? ""}`),
  ].join("\n");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function nukibFiles(item: NukibItem): Array<{ key: string; title: string; fileUrl: string; fingerprint: string | null }> {
  return listOf<NukibFile>(item.files)
    .filter((f) => typeof f.path === "string" && f.path.length > 1)
    .map((f) => {
      // The list answer gives the path inside the uploads folder, the item answer from the site root.
      const path = f.path!.startsWith("/storage/") ? f.path! : `/storage/uploads${f.path!.startsWith("/") ? "" : "/"}${f.path!}`;
      const fileUrl = `${NUKIB_ORIGIN}${encodeURI(path)}`;
      return { key: f._id ?? fileUrl, title: f.title?.trim() || path.split("/").pop() || fileUrl, fileUrl, fingerprint: f._hash ?? null };
    });
}

export function nukibDoc(item: NukibItem, collection: Collection, raw: { url: string; contentType: string | null; bytes: Uint8Array }): GuidanceDocInput {
  const url = `${NUKIB_ORIGIN}${collection.route}/${item._id}`;
  const title = (item.title ?? "").replace(/\s+/g, " ").trim();
  const parts: GuidancePartInput[] = [];
  const dmd = htmlToDmd(nukibItemHtml(item));
  if (dmd) parts.push({ kind: "text", key: "body", title, url, lang: "cs", dmd, converter: HTML_CONVERTER, original: raw });
  for (const file of nukibFiles(item)) parts.push({ kind: "file", key: file.key, title: file.title, url: file.fileUrl, lang: null, fingerprint: file.fingerprint, fileUrl: file.fileUrl });
  return {
    source: "nukib",
    sourceId: `${collection.name}:${item._id}`,
    url,
    title,
    docType: item.category ? nukibLabel(item.category) : null,
    number: null,
    lang: "cs",
    issuedOn: /^\d{4}-\d{2}-\d{2}/.exec(item._published ?? "")?.[0] ?? null,
    version: null,
    status: null,
    topics: listOf<string>(item.tags).filter((t) => typeof t === "string").map(nukibLabel),
    meta: { collection: collection.name, ...(item.tlp ? { tlp: item.tlp } : {}), ...(item.author ? { author: item.author } : {}), ...(item.status ? { portalStatus: item.status } : {}) },
    fingerprint: item._modified === undefined ? null : String(item._modified),
    parts: async () => parts,
  };
}

async function items(ctx: GuidanceContext, collection: Collection): Promise<string[]> {
  const response = await ctx.fetch(`${API}/content/${collection.name}`, { accept: "application/json" });
  const body = JSON.parse(decodeUtf8(response.bytes)) as { items?: Array<{ _id?: string }> };
  const ids = (body.items ?? []).map((i) => i._id).filter((id): id is string => typeof id === "string" && /^[0-9a-f]{8,40}$/i.test(id));
  if (ids.length === 0) throw new Error(`NÚKIB: collection ${collection.name} is empty — the API changed`);
  return ids;
}

export const nukibCrawler: GuidanceCrawler = {
  source: "nukib",
  label: "NÚKIB – guidance",
  rps: 1,
  async *discover(ctx) {
    let listed = 0;
    for (const collection of NUKIB_COLLECTIONS) {
      for (const id of await items(ctx, collection)) {
        if (ctx.limit !== undefined && listed >= ctx.limit) return;
        listed++;
        // The item's own answer: the list leaves the uploads folder out of file paths.
        let doc: GuidanceDocInput;
        try {
          const response = await ctx.fetch(`${API}/content/${collection.name}/${id}`, { accept: "application/json" });
          const item = (JSON.parse(decodeUtf8(response.bytes)) as { item?: NukibItem }).item;
          if (!item?._id || !item.title) throw new Error(`NÚKIB: item ${id} of ${collection.name} has no title — the API changed`);
          doc = nukibDoc(item, collection, response);
        } catch (error) {
          // One item failing is not the collection's list failing: the rest is still read.
          yield unreadableDoc("nukib", `${collection.name}:${id}`, error);
          continue;
        }
        yield doc;
      }
    }
  },
};
