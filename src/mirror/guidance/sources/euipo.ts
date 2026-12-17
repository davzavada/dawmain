import { loadHtml } from "@/src/sources/shared/html";
import { HTML_CONVERTER, htmlToDmd } from "../html-dmd";
import { decodeUtf8, type GuidanceContext, type GuidanceCrawler, type GuidanceDocInput, type GuidanceLang, type GuidancePartInput } from "../types";

/**
 * EUIPO Guidelines (guidelines.euipo.europa.eu), read through the JSON API
 * of the portal itself: /api/publications lists every edition in every
 * language, /api/toc/{publication}/{node} the table of contents level by
 * level, /api/page/{publication}/{topic} one topic as HTML.
 *
 * Kept is one publication per family (trade marks, designs) and language
 * (English, Czech): the newest by entry into force among those the portal
 * does not mark obsolete (it leaves the flag off some superseded
 * translations, so the flag alone does not pick one). Each topic is a part
 * of the document, with the headings above it as its path. The
 * publication's own version stamp is the change marker: an unchanged
 * publication costs one request.
 */

export const EUIPO_GL_ORIGIN = "https://guidelines.euipo.europa.eu";

export const EUIPO_FAMILIES = ["Trade mark Guidelines", "Design Guidelines"] as const;
export const EUIPO_LANGS: readonly GuidanceLang[] = ["en", "cs"];

export interface EuipoPublication {
  Id: string;
  Title: string;
  ProductFamily: string[] | null;
  ProductReleaseVersion: string[] | null;
  Language: string;
  CreatedOn: string | null;
  Version: string | null;
  EntryIntoForce: string | null;
  EditionVersion: string | null;
  AprpovalStatus: string | null;
  IsPubObsolete: string | null;
}

/** The publications to keep. Pure — unit-tested. */
export function pickEuipoPublications(all: EuipoPublication[]): EuipoPublication[] {
  const picked: EuipoPublication[] = [];
  for (const family of EUIPO_FAMILIES) {
    for (const lang of EUIPO_LANGS) {
      const candidates = all
        .filter((p) => p.Language === lang && p.ProductFamily?.[0] === family && p.IsPubObsolete !== "Yes" && p.EntryIntoForce)
        .sort((a, b) => (b.EntryIntoForce ?? "").localeCompare(a.EntryIntoForce ?? "") || Number(b.Id) - Number(a.Id));
      if (candidates[0]) picked.push(candidates[0]);
    }
  }
  return picked;
}

export interface EuipoTocNode {
  Id: string;
  Title: string | null;
  Url: string | null;
  HasChildNodes: boolean;
}

export interface EuipoTopic {
  topicId: string;
  title: string;
  path: string[];
  url: string;
}

/** "/2319054/2445755/trade-mark-guidelines/1-introduction" → "2445755". */
export function euipoTopicId(url: string): string | null {
  return /^\/\d+\/(\d+)(?:\/|$)/.exec(url)?.[1] ?? null;
}

async function json<T>(ctx: GuidanceContext, url: string): Promise<T> {
  return JSON.parse(decodeUtf8((await ctx.fetch(url, { accept: "application/json" })).bytes)) as T;
}

/** The whole table of contents in reading order. */
export async function readEuipoToc(ctx: GuidanceContext, publicationId: string): Promise<EuipoTopic[]> {
  const topics: EuipoTopic[] = [];
  const seen = new Set<string>();
  const visit = async (nodeId: string | null, path: string[], depth: number): Promise<void> => {
    if (depth > 12) throw new Error(`EUIPO: table of contents of ${publicationId} is deeper than 12 levels`);
    const nodes = await json<EuipoTocNode[]>(ctx, `${EUIPO_GL_ORIGIN}/api/toc/${publicationId}${nodeId ? `/${nodeId}` : ""}`);
    for (const node of nodes) {
      const title = (node.Title ?? "").replace(/\s+/g, " ").trim();
      const topicId = node.Url ? euipoTopicId(node.Url) : null;
      if (topicId && node.Url && !seen.has(topicId)) {
        seen.add(topicId);
        topics.push({ topicId, title: title || topicId, path, url: `${EUIPO_GL_ORIGIN}${node.Url}` });
      }
      if (node.HasChildNodes) await visit(node.Id, title ? [...path, title] : path, depth + 1);
    }
  };
  await visit(null, [], 0);
  return topics;
}

interface EuipoPage {
  Regions?: Array<{ Entities?: Array<{ topicBody?: { Fragments?: Array<{ Html?: string }> } }> }>;
}

/**
 * The HTML of one topic. Each topic ends with the portal's navigation — links
 * to its subtopics and "Parent topic: …" — which repeats the table of
 * contents and would be found by every search for a chapter's name: cut.
 * Pure — unit-tested.
 */
export function euipoPageHtml(page: EuipoPage): string {
  return (page.Regions ?? [])
    .flatMap((region) => region.Entities ?? [])
    .flatMap((entity) => entity.topicBody?.Fragments ?? [])
    .map((fragment) => withoutDeleted((fragment.Html ?? "").replace(/<div class="related-links">[\s\S]*$/, "")).trim())
    .join("\n");
}

/**
 * A topic the edition changed carries both wordings: the text it removed in
 * elements of class `deleted`, the new one in `inserted` beside it
 * (`<span class="keyword deleted">5.13 </span><span class="keyword inserted">5.12 </span>`,
 * 10 of 5 546 topics on 2026-12-17). The removed text is not the topic's
 * text. A fragment without the class is returned as it came.
 */
function withoutDeleted(html: string): string {
  if (!/class="[^"]*\bdeleted\b/.test(html)) return html;
  const $ = loadHtml(`<body>${html}</body>`);
  $(".deleted").remove();
  return $("body").html() ?? "";
}

export const euipoCrawler: GuidanceCrawler = {
  source: "euipo",
  label: "EUIPO Guidelines – guidance",
  rps: 1,
  async *discover(ctx) {
    const all = await json<EuipoPublication[]>(ctx, `${EUIPO_GL_ORIGIN}/api/publications`);
    const picked = pickEuipoPublications(all);
    if (picked.length === 0) throw new Error("EUIPO: no current publication of the Guidelines — the listing changed");
    let listed = 0;
    for (const publication of picked) {
      if (ctx.limit !== undefined && listed >= ctx.limit) return;
      listed++;
      const lang = publication.Language as GuidanceLang;
      const doc: GuidanceDocInput = {
        source: "euipo",
        sourceId: publication.Id,
        url: `${EUIPO_GL_ORIGIN}/${publication.Id}`,
        title: publication.Title.replace(/\s+/g, " ").trim(),
        docType: publication.ProductFamily?.[0] ?? null,
        number: null,
        lang,
        issuedOn: /^\d{4}-\d{2}-\d{2}/.exec(publication.EntryIntoForce ?? "")?.[0] ?? null,
        version: publication.ProductReleaseVersion?.[0] ?? null,
        status: publication.AprpovalStatus,
        topics: [],
        meta: { editionVersion: publication.EditionVersion, publicationVersion: publication.Version, createdOn: publication.CreatedOn, entryIntoForce: publication.EntryIntoForce },
        fingerprint: [publication.Version, publication.EditionVersion, publication.CreatedOn, publication.AprpovalStatus].join("|"),
        parts: async () => {
          const topics = await readEuipoToc(ctx, publication.Id);
          // Pilot runs read the first topics only.
          const wanted = ctx.limit !== undefined ? topics.slice(0, ctx.limit * 15) : topics;
          const parts: GuidancePartInput[] = [];
          for (const topic of wanted) {
            if (ctx.shouldStop?.()) throw new Error("stopped");
            const response = await ctx.fetch(`${EUIPO_GL_ORIGIN}/api/page/${publication.Id}/${topic.topicId}`, { accept: "application/json" });
            const dmd = htmlToDmd(euipoPageHtml(JSON.parse(decodeUtf8(response.bytes)) as EuipoPage));
            parts.push({ kind: "text", key: topic.topicId, title: topic.title, path: topic.path, url: topic.url, lang, dmd, converter: HTML_CONVERTER, original: response });
          }
          return parts;
        },
      };
      yield doc;
    }
  },
};
