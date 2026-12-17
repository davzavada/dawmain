import { loadHtml } from "@/src/sources/shared/html";
import { GuidanceHttpError } from "../fetch";
import { HTML_CONVERTER, htmlToDmd } from "../html-dmd";
import { decodeUtf8, unreadableDoc, type FilePart, type GuidanceCrawler, type GuidanceDocInput, type GuidanceLang, type GuidancePartInput } from "../types";

/**
 * EDPB documents (edpb.europa.eu/documents_en): guidelines, recommendations,
 * opinions, binding decisions, statements, letters and reports. The listing
 * (10 a page, newest first) gives the title, the kind, the date and the
 * topics; the document's page gives its state and its files — the current
 * version first, earlier versions and consultation papers in a group of
 * their own. The Czech page of the same document lists the Czech
 * translations where the Board published them.
 */

export const EDPB_ORIGIN = "https://www.edpb.europa.eu";

export interface EdpbCard {
  /** "/documents/guidelines/guidelines-12024-on-…" — without the language suffix. */
  path: string;
  title: string;
  docType: string | null;
  issuedOn: string | null;
  topics: string[];
}

export interface EdpbFile {
  href: string;
  title: string;
  /** "PDF, 550.9 KB" as the page shows it. */
  meta: string | null;
  /** Heading of the group the file sits in ("Previous versions and public consultation"); null for the current files. */
  group: string | null;
}

export interface EdpbPage {
  status: string | null;
  consultationUrl: string | null;
  files: EdpbFile[];
  /** Text of the page beside the files, as HTML; "" when it has none. */
  bodyHtml: string;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The cards of one listing page. Pure — unit-tested. */
export function parseEdpbListing(html: string): EdpbCard[] {
  const $ = loadHtml(html);
  const cards: EdpbCard[] = [];
  $(".document-card").each((_, el) => {
    const card = $(el);
    const href = card.find("a.document-card__link").attr("href") ?? "";
    const path = href.replace(/^https?:\/\/[^/]+/, "").replace(/_[a-z]{2}$/, "");
    const title = oneLine(card.find("h3 .document-card__title, h3.document-card__title").first().text());
    if (!path.startsWith("/") || !title) return;
    const datetime = card.find("time[datetime]").first().attr("datetime") ?? "";
    cards.push({
      path,
      title,
      docType: oneLine(card.find(".document-card__document-type").first().text()) || null,
      issuedOn: /^\d{4}-\d{2}-\d{2}/.exec(datetime)?.[0] ?? null,
      topics: card
        .find(".document-card__topics span")
        .map((__, span) => oneLine($(span).text()).replace(/^#/, ""))
        .get()
        .filter(Boolean),
    });
  });
  return cards;
}

/** A document's page: state, files, text. Pure — unit-tested. */
export function parseEdpbPage(html: string): EdpbPage {
  const $ = loadHtml(html);
  const root = $(".document-full").first();
  const files: EdpbFile[] = [];
  root.find("article.file").each((_, el) => {
    const link = $(el).find(".file__title a[href]").first();
    const href = link.attr("href");
    if (!href) return;
    const group = oneLine($(el).closest(".document-full__files-group").find(".document-full__files-group--title").first().text()) || null;
    files.push({ href, title: oneLine(link.text()), meta: oneLine($(el).find(".file__meta").first().text()) || null, group });
  });
  const consultation = root.find("a.document-full__public-consultation-link").attr("href") ?? null;
  const body = root.find(".document-full__content").first().clone();
  body.find(".document-full__files, .document-full__relevant-topics, .document-full__public-consultation, .document-full__header, .document-full__meta, h1").remove();
  return {
    status: oneLine(root.find(".document-full__version").first().text()) || null,
    consultationUrl: consultation ? new URL(consultation, EDPB_ORIGIN).href : null,
    files,
    bodyHtml: oneLine(body.text()) ? (body.html() ?? "") : "",
  };
}

/** "Guidelines 1/2024 on …" → "1/2024": the number as the title writes it. */
export function edpbNumber(title: string): string | null {
  return /\b(\d{1,3}\/(?:19|20)\d{2})\b/.exec(title)?.[1] ?? null;
}

/** The language a file name ends with ("…_v2_en.pdf", "…_cs.pdf"); null when it names none we keep. */
export function edpbFileLang(href: string): GuidanceLang | null {
  const match = /_(cs|sk|en)(?:_[a-z0-9]{1,4})?\.[a-z0-9]{2,5}$/i.exec(href.split(/[?#]/)[0]);
  return match ? (match[1].toLowerCase() as GuidanceLang) : null;
}

function filePart(file: EdpbFile, lang: GuidanceLang | null): FilePart {
  const fileUrl = new URL(file.href, EDPB_ORIGIN).href;
  return {
    kind: "file",
    key: fileUrl,
    title: file.title || fileUrl.split("/").pop() || fileUrl,
    path: file.group ? [file.group] : [],
    url: fileUrl,
    lang,
    fingerprint: `${fileUrl}|${file.meta ?? ""}`,
    fileUrl,
  };
}

/** Listing pages are read until one comes back empty; never more than this many. */
const MAX_LISTING_PAGES = 400;

export const edpbCrawler: GuidanceCrawler = {
  source: "edpb",
  label: "EDPB – guidance",
  rps: 1,
  // A file's marker is its address and the size the page prints beside the link.
  recheckFiles: true,
  async *discover(ctx) {
    let listed = 0;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_LISTING_PAGES; page++) {
      const listing = await ctx.fetch(`${EDPB_ORIGIN}/documents_en?page=${page}`);
      const cards = parseEdpbListing(decodeUtf8(listing.bytes));
      if (cards.length === 0) {
        if (page === 0) throw new Error("EDPB: the first listing page has no documents — the page changed");
        return;
      }
      for (const card of cards) {
        if (seen.has(card.path)) continue;
        seen.add(card.path);
        if (ctx.limit !== undefined && listed >= ctx.limit) return;
        listed++;
        const url = `${EDPB_ORIGIN}${card.path}_en`;
        let doc: GuidanceDocInput;
        try {
          const en = await ctx.fetch(url);
          const page = parseEdpbPage(decodeUtf8(en.bytes));
          // The Czech page lists the same files plus the Czech ones; a document without the page is not an error.
          const cs = await ctx.fetch(`${EDPB_ORIGIN}${card.path}_cs`)
            .then((r) => parseEdpbPage(decodeUtf8(r.bytes)))
            .catch((error: unknown) => {
              if (error instanceof GuidanceHttpError && error.status === 404) return null;
              throw error;
            });
          const parts: GuidancePartInput[] = [];
          const body = page.bodyHtml ? htmlToDmd(page.bodyHtml) : "";
          if (body) parts.push({ kind: "text", key: "body", title: card.title, url, lang: "en", dmd: body, converter: HTML_CONVERTER, original: en });
          const known = new Set(page.files.map((f) => f.href));
          for (const file of page.files) parts.push(filePart(file, edpbFileLang(file.href)));
          for (const file of cs?.files ?? []) {
            if (known.has(file.href)) continue;
            known.add(file.href);
            parts.push(filePart(file, edpbFileLang(file.href)));
          }
          doc = {
            source: "edpb",
            sourceId: card.path,
            url,
            title: card.title,
            docType: card.docType,
            number: edpbNumber(card.title),
            lang: "en",
            issuedOn: card.issuedOn,
            version: null,
            status: page.status,
            topics: card.topics,
            meta: { ...(page.consultationUrl ? { consultationUrl: page.consultationUrl } : {}) },
            parts: async () => parts,
          };
        } catch (error) {
          // One document's page failing (a 404, a 500) is not the listing failing: the rest is still read.
          yield unreadableDoc("edpb", card.path, error);
          continue;
        }
        yield doc;
      }
    }
  },
};
