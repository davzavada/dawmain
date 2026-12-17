import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { contentsEntries, contentsTree, findContentsNode, MANY_PARTS } from "@/src/mirror/api/guidance";
import { createMirrorApi } from "@/src/mirror/api/server";
import type { Db } from "@/src/mirror/db/client";
import { indexGuidanceDoc } from "@/src/mirror/guidance/search-index";
import { saveDoc, type StoredPart } from "@/src/mirror/guidance/store";
import { registerGuidance } from "@/src/mcp/tools/guidance";
import { resetMirrorBreaker } from "@/src/sources/mirror";
import { createMirrorTestDb } from "./helpers/mirror-db";

/**
 * A publication of topics — the EUIPO Guidelines, about 2 000 parts of one
 * document — through the API and the tools: it is browsed by its contents,
 * a short chapter is read whole, a topic names its neighbours, and a search
 * hit says which chapter and topic its passage lies in.
 */

const TOKEN = "t".repeat(40);
let db: Db;
let close: () => Promise<void>;
let app: ReturnType<typeof createMirrorApi>;
let docId = "";
const partIds: Record<string, string> = {};

const bytes = (text: string) => new TextEncoder().encode(text);

function topic(key: string, title: string, path: string[], body: string): StoredPart {
  const dmd = `# ${title}\n\n${body}`;
  return {
    kind: "new",
    key,
    title,
    path,
    url: `https://x.test/gl/${key}`,
    lang: "en",
    fingerprint: null,
    converted: { format: "html", status: "ok", dmd, converter: "html@1", pages: null, warnings: [] },
    original: { url: `https://x.test/api/page/${key}`, contentType: "application/json", bytes: bytes(dmd) },
  };
}

const PART_B = "Part B Examination";
const SECTION_4 = "Section 4 Absolute grounds for refusal";
const CHAPTER_3 = "Chapter 3 Non-distinctive trade marks";
const CHAPTER_4 = "Chapter 4 Descriptive trade marks";

function topics(): StoredPart[] {
  const out: StoredPart[] = [
    topic("a", "Part A General rules", [], ""),
    topic("a1", "1 Introduction", ["Part A General rules"], "Means of communication with the Office."),
    topic("b", PART_B, [], ""),
    topic("b4", SECTION_4, [PART_B], ""),
    topic("b43", CHAPTER_3, [PART_B, SECTION_4], ""),
    topic("b431", "1 General remarks", [PART_B, SECTION_4, CHAPTER_3], "A sign must be capable of distinguishing the goods of one undertaking; slogans are assessed like any other sign."),
    topic("b432", "2 Word elements", [PART_B, SECTION_4, CHAPTER_3], "Single letters and banal word elements are devoid of distinctive character."),
    topic("b44", CHAPTER_4, [PART_B, SECTION_4], ""),
    topic("b441", "1 General remarks", [PART_B, SECTION_4, CHAPTER_4], "A descriptive sign consists of an indication of the kind, quality or geographical origin of the goods."),
  ];
  // A long chapter: forty topics of two thousand characters each.
  const long = "Chapter 5 Shapes";
  out.push(topic("b45", long, [PART_B, SECTION_4], ""));
  for (let i = 1; i <= 40; i++) out.push(topic(`b45-${i}`, `${i} Shape case ${i}`, [PART_B, SECTION_4, long], `Shape marks, example ${i}. ${"The shape results from the nature of the goods. ".repeat(40)}`));
  return out;
}

beforeAll(async () => {
  const made = await createMirrorTestDb();
  ({ db, close } = made);
  const saved = await saveDoc(
    db,
    {
      source: "euipo",
      sourceId: "2319054",
      url: "https://x.test/gl/2319054",
      title: "Trade mark guidelines",
      docType: "Trade mark Guidelines",
      number: null,
      lang: "en",
      issuedOn: "2026-03-31",
      version: "2026",
      status: "Adopted",
      topics: [],
      meta: {},
      parts: async () => [],
    },
    topics(),
  );
  await indexGuidanceDoc(db, saved.id);
  docId = String(saved.id);
  for (const row of (await made.pg.query<{ id: string; key: string }>(`SELECT id::text, key FROM mirror.guidance_part`)).rows) partIds[row.key] = row.id;
  app = createMirrorApi({ db, token: TOKEN, databaseAnswers: async () => true } as never);
});
afterAll(async () => {
  await close();
});

const get = async (url: string) => {
  const response = await app.request(url, { headers: { authorization: `Bearer ${TOKEN}` } });
  return { status: response.status, body: (await response.json()) as never as Record<string, never> };
};

describe("the contents of a publication (pure)", () => {
  const parts = [
    { id: "1", title: "Part A", path: [], chars: 10 },
    { id: "2", title: "1 General remarks", path: ["Part A"], chars: 100 },
    { id: "3", title: "Annex", path: ["Part A", "Chapter 9 Costs"], chars: 50 },
    { id: "4", title: "Annex", path: ["Part A", "Chapter 9 Costs"], chars: 60 },
    { id: "5", title: "1 General remarks", path: ["Part B", "Chapter 3 Úvodní poznámky"], chars: 70 },
  ];
  const root = contentsTree(parts);

  it("contentsTree: headings from the parts' paths, with what lies under each", () => {
    expect(root.topics).toBe(5);
    expect(root.chars).toBe(290);
    expect(root.children.map((n) => [n.title, n.part, n.topics, n.chars])).toEqual([
      ["Part A", "1", 4, 220],
      ["Part B", null, 1, 70],
    ]);
    // A heading that is no topic itself, and two topics of one name beside each other.
    const chapter = root.children[0].children[1];
    expect([chapter.title, chapter.part, chapter.children.map((n) => n.part)]).toEqual(["Chapter 9 Costs", null, ["3", "4"]]);
  });

  it("findContentsNode: words of a heading, the exact one first, the headings above it to tell two apart", () => {
    expect(findContentsNode(root, "general remarks")?.part).toBe("2");
    expect(findContentsNode(root, "Part B › General remarks")?.part).toBe("5");
    expect(findContentsNode(root, "chapter 3 > 1 general remarks")?.part).toBe("5");
    expect(findContentsNode(root, "uvodni poznamky")?.title).toBe("Chapter 3 Úvodní poznámky");
    expect(findContentsNode(root, "costs")?.path).toEqual(["Part A", "Chapter 9 Costs"]);
    expect(findContentsNode(root, "Part A")?.part).toBe("1");
    expect(findContentsNode(root, "nothing like it")).toBeNull();
    expect(findContentsNode(root, " › ")).toBeNull();
  });

  it("contentsEntries: as deep as fits, the rest folded", () => {
    expect(contentsEntries(root).map((e) => [e.depth, e.title, e.folded])).toEqual([
      [1, "Part A", false],
      [2, "1 General remarks", false],
      [2, "Chapter 9 Costs", false],
      [3, "Annex", false],
      [3, "Annex", false],
      [1, "Part B", false],
      [2, "Chapter 3 Úvodní poznámky", false],
      [3, "1 General remarks", false],
    ]);
    expect(contentsEntries(root, 4).map((e) => [e.depth, e.title, e.folded])).toEqual([
      [1, "Part A", true],
      [1, "Part B", true],
    ]);
  });
});

describe("GET /v1/guidance/* for a publication", () => {
  it("docs/:id: the count of its parts, not the parts", async () => {
    const { body } = await get(`/v1/guidance/docs/${docId}`);
    expect(body.partCount).toBe(50);
    expect(body.partCount).toBeGreaterThan(MANY_PARTS);
    expect(body.parts).toEqual([]);
  });

  it("docs/:id/contents: the top, a long chapter as its contents, a short one with its text, one topic by name", async () => {
    const top = (await get(`/v1/guidance/docs/${docId}/contents`)).body as never as { total: number; at: string[]; entries: Array<{ depth: number; title: string; topics: number; folded: boolean }>; text?: string };
    expect(top.total).toBe(50);
    expect(top.at).toEqual([]);
    expect(top.text).toBeUndefined();
    expect(top.entries.filter((e) => e.depth === 1).map((e) => [e.title, e.topics])).toEqual([
      ["Part A General rules", 2],
      [PART_B, 48],
    ]);

    const long = (await get(`/v1/guidance/docs/${docId}/contents?under=${encodeURIComponent("chapter 5 shapes")}`)).body as never as { at: string[]; topics: number; entries: unknown[]; text?: string };
    expect(long.at).toEqual([PART_B, SECTION_4, "Chapter 5 Shapes"]);
    expect(long.topics).toBe(41);
    expect(long.entries).toHaveLength(40);
    expect(long.text).toBeUndefined();

    const short = (await get(`/v1/guidance/docs/${docId}/contents?under=${encodeURIComponent("Chapter 3")}`)).body as never as { topics: number; text: string };
    expect(short.topics).toBe(3);
    expect(short.text).toContain(`=== ${CHAPTER_3} (part ${partIds.b43}) ===`);
    expect(short.text).toContain(`=== ${CHAPTER_3} › 2 Word elements (part ${partIds.b432}) ===`);
    expect(short.text).toContain("Single letters and banal word elements are devoid of distinctive character.");
    expect(short.text.indexOf("1 General remarks")).toBeLessThan(short.text.indexOf("2 Word elements"));

    const one = (await get(`/v1/guidance/docs/${docId}/contents?under=${encodeURIComponent("Chapter 4 › General remarks")}`)).body;
    expect(one.topic).toBe(partIds.b441);
    const none = (await get(`/v1/guidance/docs/${docId}/contents?under=xyz`)).body as never as { notFound: boolean; entries: unknown[] };
    expect(none.notFound).toBe(true);
    expect(none.entries.length).toBeGreaterThan(0);
    expect((await get(`/v1/guidance/docs/999999/contents`)).status).toBe(404);
    expect((await get(`/v1/guidance/docs/${docId}/contents?under=${"a".repeat(301)}`)).status).toBe(400);
  });

  it("parts/:id: a topic knows its place and its neighbours, and lists no other parts", async () => {
    const read = (await get(`/v1/guidance/parts/${partIds.b432}`)).body as never as { otherParts: unknown[]; place: { index: number; total: number; path: string[]; prev: { id: string }; next: { id: string } }; text: string };
    expect(read.otherParts).toEqual([]);
    expect(read.place.total).toBe(50);
    expect(read.place.index).toBe(7);
    expect(read.place.path).toEqual([PART_B, SECTION_4, CHAPTER_3]);
    expect(read.place.prev.id).toBe(partIds.b431);
    expect(read.place.next.id).toBe(partIds.b44);
    expect(read.text).toContain("Single letters");
  });

  it("search: up to five passages of the publication, each with the headings above its topic", async () => {
    const { body } = await get(`/v1/guidance/search?q=${encodeURIComponent("shape nature goods")}&source=euipo`);
    const hit = (body as never as { hits: Array<{ matches: number; passages: Array<{ part: string; partTitle: string; partPath: string[] }> }> }).hits[0];
    expect(hit.matches).toBe(40);
    expect(hit.passages).toHaveLength(5);
    expect(new Set(hit.passages.map((p) => p.part)).size).toBe(5);
    expect(hit.passages[0].partPath).toEqual([PART_B, SECTION_4, "Chapter 5 Shapes"]);
  });
});

describe("guidance_search and guidance_get_document on a publication", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  const tools: Record<string, { handler: Handler; parse: (args: unknown) => Record<string, unknown> }> = {};

  beforeAll(() => {
    registerGuidance({
      registerTool: (name: string, config: { inputSchema: { parse(v: unknown): Record<string, unknown> } }, handler: Handler) => {
        tools[name] = { handler, parse: (args) => config.inputSchema.parse(args) };
      },
    } as never);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const call = async (name: string, args: Record<string, unknown>) => {
    vi.stubEnv("MIRROR_API_URL", "http://mirror.test");
    vi.stubEnv("MIRROR_API_TOKEN", TOKEN);
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => app.request(String(input instanceof Request ? input.url : input).replace("http://mirror.test", ""), init));
    resetMirrorBreaker();
    const result = await tools[name].handler(tools[name].parse(args));
    return { text: result.content[0].text, isError: result.isError === true };
  };

  it("a hit names the chapter and the topic, and its call opens the topic", async () => {
    const { text } = await call("guidance_search", { query: "devoid of distinctive character", source: ["euipo"] });
    expect(text).toContain("1. [EUIPO] Trade mark guidelines — Trade mark Guidelines, 2026-03-31, status: Adopted, version: 2026");
    expect(text).toContain(`en, "${SECTION_4} › ${CHAPTER_3} › 2 Word elements": Single letters and banal word elements are «devoid» «of» «distinctive» «character».`);
    expect(text).toContain(`→ guidance_get_document id: ${docId}, part: ${partIds.b432}, section: 0`);
  });

  it("id alone gives the contents, not fifty parts", async () => {
    const { text } = await call("guidance_get_document", { id: docId });
    expect(text).toContain("The publication has 50 topics,");
    expect(text).toContain(`– ${PART_B} (48 topics, `);
    expect(text).toContain(`    – ${CHAPTER_3} (3 topics, `);
    expect(text).toContain(`its own text: part ${partIds.b43}`);
    expect(text).toContain(`      – 2 Word elements (part ${partIds.b432}, `);
    expect(text).toContain(`Open a heading: guidance_get_document id: ${docId}, section: "<its heading>"`);
    expect(text.split("\n").length).toBeLessThan(70);
    expect(text).not.toContain("·");
  });

  it("id with a chapter's heading reads a short chapter whole and lists a long one", async () => {
    const short = (await call("guidance_get_document", { id: docId, section: "Chapter 4 Descriptive" })).text;
    expect(short).toContain(`${PART_B} › ${SECTION_4} › ${CHAPTER_4} — 2 topics,`);
    expect(short).toContain("the whole chapter");
    expect(short).toContain("A descriptive sign consists of an indication of the kind");
    const long = (await call("guidance_get_document", { id: docId, section: "Chapter 5" })).text;
    expect(long).toContain("Chapter 5 Shapes — 41 topics,");
    expect(long).toContain("Under it:");
    expect(long).toContain(`– 7 Shape case 7 (part ${partIds["b45-7"]}, `);
    const none = (await call("guidance_get_document", { id: docId, section: "no such heading" })).text;
    expect(none).toContain('No heading of the publication matches "no such heading". Its contents from the top:');
  });

  it("a topic is read by its part or by its heading, and names what comes before and after", async () => {
    for (const args of [{ id: docId, part: partIds.b441 }, { id: docId, section: "Chapter 4 › 1 General remarks" }]) {
      const { text } = await call("guidance_get_document", args);
      expect(text).toContain(`Topic 9 of 50, under: ${PART_B} › ${SECTION_4} › ${CHAPTER_4}.`);
      expect(text).toContain("A descriptive sign consists of an indication of the kind");
      expect(text).toContain(`Previous topic: guidance_get_document id: ${docId}, part: ${partIds.b44} ("${CHAPTER_4}")`);
      expect(text).toContain(`Next topic: guidance_get_document id: ${docId}, part: ${partIds.b45} ("Chapter 5 Shapes")`);
      expect(text).toContain(`The chapter around it: guidance_get_document id: ${docId}, section: "${SECTION_4} › ${CHAPTER_4}"`);
      expect(text).not.toContain("Other parts of the document");
    }
  });

  it("pages mean nothing in a publication", async () => {
    const { text, isError } = await call("guidance_get_document", { id: docId, pages: "1-2" });
    expect(isError).toBe(true);
    expect(text).toContain("read by topic");
  });
});
