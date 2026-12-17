import { loadHtml } from "@/src/sources/shared/html";
import { HTML_CONVERTER, htmlToDmd } from "../html-dmd";
import { decodeUtf8, unreadableDoc, type GuidanceCrawler, type GuidanceDocInput, type GuidancePartInput } from "../types";

/**
 * ÚOOÚ (uoou.gov.cz): metodiky a doporučení pro správce and the Q&A pages
 * for professionals and for the public. The pages are taken from the
 * site's own sitemap (every address under the three sections) and from the
 * links of the methodology overview, which also points to a few documents
 * filed elsewhere on the site. A page is its text plus the files it links
 * (the methodologies themselves are PDFs).
 */

export const UOOU_ORIGIN = "https://uoou.gov.cz";
export const UOOU_SITEMAP = `${UOOU_ORIGIN}/sitemap/cs.xml`;
export const UOOU_OVERVIEW = `${UOOU_ORIGIN}/profesional/metodiky-a-doporuceni-pro-spravce`;

export const UOOU_SECTIONS = ["/profesional/metodiky-a-doporuceni-pro-spravce", "/profesional/qa-otazky-a-odpovedi", "/verejnost/qa-otazky-a-odpovedi"] as const;

const FILE_RE = /\.(pdf|docx?|xlsx?|odt|rtf|pptx?)$/i;

export interface SitemapEntry {
  path: string;
  lastmod: string | null;
}

/** Addresses of the sitemap under the kept sections. Pure — unit-tested. */
export function parseUoouSitemap(xml: string): SitemapEntry[] {
  const entries: SitemapEntry[] = [];
  for (const match of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const loc = /<loc>\s*([^<\s]+)\s*<\/loc>/.exec(match[1])?.[1];
    if (!loc || !loc.startsWith(UOOU_ORIGIN)) continue;
    const path = loc.slice(UOOU_ORIGIN.length).replace(/\/$/, "");
    // The section's own page is a list of its pages, not a document.
    if (!UOOU_SECTIONS.some((section) => path.startsWith(`${section}/`))) continue;
    entries.push({ path, lastmod: /<lastmod>\s*([^<\s]+)\s*<\/lastmod>/.exec(match[1])?.[1] ?? null });
  }
  return entries;
}

export interface UoouPage {
  title: string;
  /** Breadcrumb labels above the page, top first, without "Úvod". */
  breadcrumbs: string[];
  bodyHtml: string;
  /** Files and pages the text links to, absolute. */
  files: Array<{ url: string; title: string }>;
  links: string[];
}

/** One page of the site. Pure — unit-tested. */
export function parseUoouPage(html: string, pageUrl: string): UoouPage {
  const $ = loadHtml(html);
  const main = $("main").first();
  const title = main.find("h1").first().text().replace(/\s+/g, " ").trim();
  const breadcrumbs = main
    .find(".u-breadcrumb li")
    .map((_, li) => $(li).text().replace(/\s+/g, " ").trim())
    .get()
    .filter((label) => label && label !== "Úvod");
  // The last crumb is the page itself.
  if (breadcrumbs.at(-1) === title) breadcrumbs.pop();
  const body = main.clone();
  body.find(".u-breadcrumb-box, h1, nav, .u-footer__top, footer, .u-newsletter, form").remove();
  const files: UoouPage["files"] = [];
  const links: string[] = [];
  body.find("a[href]").each((_, a) => {
    const href = $(a).attr("href") ?? "";
    let url: URL;
    try {
      url = new URL(href, pageUrl);
    } catch {
      return;
    }
    if (url.origin !== UOOU_ORIGIN) return;
    url.hash = "";
    if (FILE_RE.test(url.pathname)) {
      if (!files.some((f) => f.url === url.href)) files.push({ url: url.href, title: $(a).text().replace(/\s+/g, " ").trim() || url.pathname.split("/").pop() || url.href });
    } else if (!links.includes(url.href)) links.push(url.href);
  });
  return { title, breadcrumbs, bodyHtml: body.html() ?? "", files, links };
}

export const uoouCrawler: GuidanceCrawler = {
  source: "uoou",
  label: "ÚOOÚ – guidance",
  rps: 1,
  async *discover(ctx) {
    const sitemap = parseUoouSitemap(decodeUtf8((await ctx.fetch(UOOU_SITEMAP)).bytes));
    if (sitemap.length === 0) throw new Error("ÚOOÚ: the sitemap lists no page of the kept sections — the site changed");
    const lastmod = new Map(sitemap.map((e) => [e.path, e.lastmod]));
    const paths = sitemap.map((e) => e.path);
    // Documents the overview links that live outside the sections (news items with a statement of the Office).
    const overview = parseUoouPage(decodeUtf8((await ctx.fetch(UOOU_OVERVIEW)).bytes), UOOU_OVERVIEW);
    for (const link of overview.links) {
      const path = new URL(link).pathname.replace(/\/$/, "");
      if (path && path !== "/profesional" && !paths.includes(path) && !(UOOU_SECTIONS as readonly string[]).includes(path)) paths.push(path);
    }
    let listed = 0;
    for (const path of paths) {
      if (ctx.limit !== undefined && listed >= ctx.limit) return;
      listed++;
      const url = `${UOOU_ORIGIN}${path}`;
      let doc: GuidanceDocInput;
      try {
        const response = await ctx.fetch(url);
        const page = parseUoouPage(decodeUtf8(response.bytes), url);
        if (!page.title) throw new Error(`ÚOOÚ: ${url} has no heading — the page changed`);
        const parts: GuidancePartInput[] = [];
        const dmd = htmlToDmd(page.bodyHtml);
        if (dmd) parts.push({ kind: "text", key: "body", title: page.title, url, lang: "cs", dmd, converter: HTML_CONVERTER, original: response });
        for (const file of page.files) parts.push({ kind: "file", key: file.url, title: file.title, url: file.url, lang: null, fileUrl: file.url });
        doc = {
          source: "uoou",
          sourceId: path,
          url,
          title: page.title,
          // The section the site files the page under, in its words.
          docType: page.breadcrumbs.at(-1) ?? null,
          number: null,
          lang: "cs",
          issuedOn: null,
          version: null,
          status: null,
          topics: [],
          meta: { breadcrumbs: page.breadcrumbs, ...(lastmod.get(path) ? { sitemapLastmod: lastmod.get(path) } : {}) },
          parts: async () => parts,
        };
      } catch (error) {
        // One page failing is not the sitemap failing: the rest is still read.
        yield unreadableDoc("uoou", path, error);
        continue;
      }
      yield doc;
    }
  },
};
