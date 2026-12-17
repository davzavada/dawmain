import { createHash } from "node:crypto";
import { loadHtml } from "@/src/sources/shared/html";
import { HTML_CONVERTER, htmlToDmd } from "../html-dmd";
import { decodeUtf8, unreadableDoc, type GuidanceContext, type GuidanceCrawler, type GuidanceDocInput, type GuidancePartInput } from "../types";

/**
 * NBÚ SR (nbu.gov.sk), read from the static JSON the site itself loads:
 * /data/stat/art/sk/{id}.json is one article (its text in `vars.obsah`, a
 * file entry's download link in its component HTML), and
 * /data/stat/loc/{first 3 hex of sha256(path)}.json maps a page address to
 * its article.
 *
 * Kept is the page "Metodiky" and what it leads to: the articles it lists
 * and links (výklady, metodiky, the topic pages), and under each topic page
 * the documents that page lists. Links out of a topic page's text are not
 * followed — they lead to the rest of the site.
 */

export const NBU_ORIGIN = "https://www.nbu.gov.sk";
export const NBU_ROOT_PATH = "metodiky";

export interface NbuArticle {
  basic: { ID: string; name: string; nadrad?: string; artpro?: string; crea?: string; chan?: string; link?: string };
  vars?: Record<string, unknown>;
  comps?: Record<string, unknown>;
}

/** Ids of the articles an article's list components show. Pure — unit-tested. */
export function nbuListedIds(article: NbuArticle): string[] {
  const ids: string[] = [];
  for (const group of Object.values(article.comps ?? {})) {
    if (!group || typeof group !== "object" || Array.isArray(group)) continue;
    for (const comp of Object.values(group as Record<string, unknown>)) {
      const items = (comp as { data?: { items?: unknown } } | null)?.data?.items;
      if (Array.isArray(items)) for (const id of items) if (typeof id === "string" && /^\d+$/.test(id) && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

function obsah(article: NbuArticle): string {
  const value = article.vars?.obsah;
  return typeof value === "string" ? value : "";
}

/** Paths of the site's own pages the article's text links ("som-pzs"). Pure — unit-tested. */
export function nbuLinkedPaths(article: NbuArticle): string[] {
  const $ = loadHtml(obsah(article));
  const paths: string[] = [];
  $("a[href]").each((_, a) => {
    const href = $(a).attr("href") ?? "";
    if (!href.startsWith("/") || href.startsWith("//") || href.startsWith("/data/") || /\.[a-z0-9]{2,5}$/i.test(href.split(/[?#]/)[0])) return;
    const path = href.split(/[?#]/)[0].replace(/^\/+|\/+$/g, "");
    if (path && !paths.includes(path)) paths.push(path);
  });
  return paths;
}

/** Attachments ("/data/att/3024.pdf") named anywhere in the article, with the size note beside the link when there is one. Pure — unit-tested. */
export function nbuAttachments(article: NbuArticle): Array<{ fileUrl: string; title: string; note: string | null }> {
  const found: Array<{ fileUrl: string; title: string; note: string | null }> = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (!value.includes("/data/att/")) return;
      const $ = loadHtml(value);
      $('a[href*="/data/att/"]').each((_, a) => {
        const fileUrl = new URL($(a).attr("href") ?? "", NBU_ORIGIN).href;
        const text = $(a).text().replace(/\s+/g, " ").trim();
        const note = /\(([a-z0-9]{2,5}, [\d.,]+ ?[kMG]?B)\)/i.exec($(a).parent().text().replace(/\s+/g, " "))?.[1] ?? null;
        const known = found.find((f) => f.fileUrl === fileUrl);
        // The same file is linked twice: once as "Stiahnuť súbor", once under its name.
        if (known) {
          if (/^stiahnuť súbor$/i.test(known.title) && text) known.title = text;
          known.note ??= note;
        } else found.push({ fileUrl, title: text || fileUrl.split("/").pop() || fileUrl, note });
      });
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  };
  visit(article.vars);
  visit(article.comps);
  for (const file of found) if (/^stiahnuť súbor$/i.test(file.title)) file.title = article.basic.name.trim();
  return found;
}

/** The static file a page address is looked up in. */
export function nbuLocUrl(path: string): string {
  return `${NBU_ORIGIN}/data/stat/loc/${createHash("sha256").update(path).digest("hex").slice(0, 3)}.json`;
}

/** The site answers a missing JSON file with its HTML shell and HTTP 200. */
function parseJson<T>(bytes: Uint8Array, url: string): T {
  const text = decodeUtf8(bytes);
  if (text.trimStart().startsWith("<")) throw new Error(`NBÚ: ${url} is not a data file (the site's page shell came back)`);
  return JSON.parse(text) as T;
}

async function articleIdOf(ctx: GuidanceContext, path: string): Promise<string | null> {
  const url = nbuLocUrl(path);
  let rows: Array<{ location?: string; art?: string; lang?: string }>;
  try {
    rows = parseJson(( await ctx.fetch(url, { accept: "application/json" })).bytes, url);
  } catch (error) {
    if (error instanceof Error && error.message.includes("not a data file")) return null;
    throw error;
  }
  return rows.find((row) => row.location === path && (row.lang ?? "sk") === "sk")?.art ?? null;
}

export const nbuCrawler: GuidanceCrawler = {
  source: "nbu_sk",
  label: "NBÚ SR – guidance",
  rps: 1,
  // A file's marker is its address, the note beside the link and the article's date of change.
  recheckFiles: true,
  async *discover(ctx) {
    const read = async (id: string) => {
      const url = `${NBU_ORIGIN}/data/stat/art/sk/${id}.json`;
      const response = await ctx.fetch(url, { accept: "application/json" });
      return { article: parseJson<NbuArticle>(response.bytes, url), response };
    };
    const rootId = await articleIdOf(ctx, NBU_ROOT_PATH);
    if (!rootId) throw new Error("NBÚ: the page /metodiky/ is not in the site's address table — the site changed");
    const root = await read(rootId);

    // What the root page leads to, in page order; then the documents listed under each of those.
    const queue: string[] = [rootId];
    const add = (id: string | null) => {
      if (id && !queue.includes(id)) queue.push(id);
    };
    for (const path of nbuLinkedPaths(root.article)) add(await articleIdOf(ctx, path));
    for (const id of nbuListedIds(root.article)) add(id);
    const firstLevel = queue.length;

    let listed = 0;
    for (let i = 0; i < queue.length; i++) {
      if (ctx.limit !== undefined && listed >= ctx.limit) return;
      listed++;
      let loaded: Awaited<ReturnType<typeof read>>;
      try {
        loaded = queue[i] === rootId ? root : await read(queue[i]);
        if (!loaded.article.basic?.ID || !loaded.article.basic.name) throw new Error(`NBÚ: article ${queue[i]} has no name — the data changed`);
      } catch (error) {
        // An article of the first level lists further documents: without it the listing is not whole.
        if (i < firstLevel) throw error;
        yield unreadableDoc("nbu_sk", queue[i], error);
        continue;
      }
      const { article, response } = loaded;
      if (i > 0 && i < firstLevel) for (const id of nbuListedIds(article)) add(id);
      const url = article.basic.link ? `${NBU_ORIGIN}${article.basic.link}` : `${NBU_ORIGIN}/${article.basic.ID}-sk/`;
      const title = article.basic.name.replace(/\s+/g, " ").trim();
      const parts: GuidancePartInput[] = [];
      const dmd = htmlToDmd(obsah(article));
      if (dmd) parts.push({ kind: "text", key: "body", title, url, lang: "sk", dmd, converter: HTML_CONVERTER, original: response });
      for (const file of nbuAttachments(article)) {
        parts.push({ kind: "file", key: file.fileUrl, title: file.title, url: file.fileUrl, lang: null, fingerprint: file.note ? `${file.fileUrl}|${file.note}|${article.basic.chan ?? ""}` : null, fileUrl: file.fileUrl });
      }
      const doc: GuidanceDocInput = {
        source: "nbu_sk",
        sourceId: article.basic.ID,
        url,
        title,
        docType: null,
        number: null,
        lang: "sk",
        issuedOn: null,
        version: null,
        status: null,
        topics: [],
        meta: { parentId: article.basic.nadrad ?? null, created: article.basic.crea ?? null, changed: article.basic.chan ?? null },
        parts: async () => parts,
      };
      yield doc;
    }
  },
};
