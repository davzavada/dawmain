import { loadHtml } from "@/src/sources/shared/html";
import { decodeUtf8, type GuidanceCrawler, type GuidanceDocInput, type GuidanceSource } from "../types";

/**
 * Metodiky of the two patent offices: ÚPV ČR "Praktická pomůcka pro řízení
 * před Úřadem" (upv.gov.cz, one PDF per part) and ÚPV SR "Metodika konania"
 * (indprop.gov.sk, one PDF per subject). Each page is one list of links;
 * a document is one link, named as the page names it. Both offices replace
 * a file when the methodology is revised (the Slovak one under the same
 * address), so every sync downloads the files and compares their content:
 * a changed file becomes the current part, the previous one stays stored.
 */

export interface UpvLink {
  title: string;
  fileUrl: string;
  /** What the page writes beside the link ("ČÁST F"); null when nothing. */
  label: string | null;
}

interface UpvSpec {
  source: Extract<GuidanceSource, "upv_cz" | "upv_sk">;
  label: string;
  pageUrl: string;
  /** Files of the methodology have this in their address. */
  fileMarker: string;
  lang: "cs" | "sk";
}

export const UPV_CZ: UpvSpec = {
  source: "upv_cz",
  label: "ÚPV ČR – guidance",
  pageUrl: "https://upv.gov.cz/informacni-zdroje/prakticka-pomucka-pro-rizeni-pred-uradem",
  fileMarker: "/prakticka_pomucka_rizeni_upv/",
  lang: "cs",
};

export const UPV_SK: UpvSpec = {
  source: "upv_sk",
  label: "ÚPV SR – guidance",
  pageUrl: "https://www.indprop.gov.sk/Dokumenty-a-formulare/metodiky",
  fileMarker: "/metodika_konania/",
  lang: "sk",
};

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The methodology files a page links, in page order, and the page's heading. Pure — unit-tested. */
export function parseUpvPage(html: string, spec: Pick<UpvSpec, "pageUrl" | "fileMarker">): { heading: string | null; links: UpvLink[] } {
  const $ = loadHtml(html);
  const links: UpvLink[] = [];
  $("a[href]").each((_, a) => {
    const href = $(a).attr("href") ?? "";
    if (!href.includes(spec.fileMarker)) return;
    let fileUrl: string;
    try {
      fileUrl = new URL(href, spec.pageUrl).href;
    } catch {
      return;
    }
    const title = oneLine($(a).text());
    if (!title || links.some((l) => l.fileUrl === fileUrl)) return;
    // ÚPV ČR: a table row "ČÁST F | <link> (pdf, 822 kB)" — the first cell names the part.
    const row = $(a).closest("tr");
    const label = row.length ? oneLine(row.find("td").first().text()) : "";
    links.push({ title, fileUrl, label: label && label !== title && !row.find("td").first().find("a").length ? label : null });
  });
  // The page's own name: the site's <title> is "<page> | <office>" on both sites.
  return { heading: oneLine($("title").first().text().split("|")[0]) || null, links };
}

function upvCrawler(spec: UpvSpec): GuidanceCrawler {
  return {
    source: spec.source,
    label: spec.label,
    rps: 1,
    async *discover(ctx) {
      const page = parseUpvPage(decodeUtf8((await ctx.fetch(spec.pageUrl)).bytes), spec);
      if (page.links.length === 0) throw new Error(`${spec.label}: the page links no methodology file — the page changed`);
      let listed = 0;
      for (const link of page.links) {
        if (ctx.limit !== undefined && listed >= ctx.limit) return;
        listed++;
        const doc: GuidanceDocInput = {
          source: spec.source,
          // The name is what stays when the file is replaced.
          sourceId: (link.label ?? link.title).toLowerCase(),
          url: spec.pageUrl,
          title: link.label ? `${link.label} – ${link.title}` : link.title,
          docType: page.heading,
          number: null,
          lang: spec.lang,
          issuedOn: null,
          version: null,
          status: null,
          topics: [],
          meta: { fileName: decodeURIComponent(link.fileUrl.split("/").pop() ?? "") },
          parts: async () => [{ kind: "file", key: "file", title: link.title, url: link.fileUrl, lang: spec.lang, fileUrl: link.fileUrl }],
        };
        yield doc;
      }
    },
  };
}

export const upvCzCrawler = upvCrawler(UPV_CZ);
export const upvSkCrawler = upvCrawler(UPV_SK);
