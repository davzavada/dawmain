import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { parseDmd } from "@/src/files/dmd/parse";
import { buildTsQuery } from "@/src/files/text/analyze";
import { excerptOf, findSection, outlineOf, windowsOf, withFilePages } from "@/src/mirror/api/guidance";
import { createMirrorApi } from "@/src/mirror/api/server";
import type { Db } from "@/src/mirror/db/client";
import { chunksOf, indexBodyUnderContents, indexGuidanceDoc, reindexGuidance } from "@/src/mirror/guidance/search-index";
import { saveDoc, type StoredPart } from "@/src/mirror/guidance/store";
import type { GuidanceDocInput, GuidanceLang, GuidanceSource } from "@/src/mirror/guidance/types";
import { formatGuidanceDoc, mainPart, pdfPageUrl, registerGuidance } from "@/src/mcp/tools/guidance";
import { resetMirrorBreaker } from "@/src/sources/mirror";
import { createMirrorTestDb } from "./helpers/mirror-db";

/**
 * The guidance library end to end on the real schema (migrations 0028, 0029):
 * stored documents → their search index → the mirror API's routes → the two
 * MCP tools, whose requests go to the same API instead of the network.
 */

const TOKEN = "t".repeat(40);
let pg: PGlite;
let db: Db;
let close: () => Promise<void>;
let app: ReturnType<typeof createMirrorApi>;
const ids: Record<string, number> = {};

const bytes = (text: string) => new TextEncoder().encode(text);

function part(key: string, dmd: string | null, over: { title?: string; lang?: GuidanceLang | null; pages?: number | null; format?: string } = {}): StoredPart {
  return {
    kind: "new",
    key,
    title: over.title ?? key,
    path: [],
    url: `https://x.test/${key}`,
    lang: over.lang ?? null,
    fingerprint: null,
    converted: { format: over.format ?? "pdf", status: dmd === null ? "unsupported" : "ok", dmd, converter: dmd === null ? null : "pdf@1", pages: over.pages ?? null, warnings: [] },
    original: { url: `https://x.test/${key}`, contentType: "application/pdf", bytes: bytes(`${key}:${dmd ?? ""}`) },
  };
}

async function store(name: string, source: GuidanceSource, fields: Partial<GuidanceDocInput>, parts: StoredPart[]): Promise<void> {
  const doc: GuidanceDocInput = {
    source,
    sourceId: name,
    url: `https://x.test/doc/${name}`,
    title: name,
    docType: null,
    number: null,
    lang: "cs",
    issuedOn: null,
    version: null,
    status: null,
    topics: [],
    meta: {},
    parts: async () => [],
    ...fields,
  };
  const saved = await saveDoc(db, doc, parts);
  await indexGuidanceDoc(db, saved.id);
  ids[name] = saved.id;
}

const KAMERY = [
  "[s. 1]",
  "",
  "# Doporučení ke kamerovým systémům",
  "",
  "Úvodní odstavec o tom, proč úřad doporučení vydává.",
  "",
  "## Právní důvod zpracování",
  "",
  "Právním důvodem provozování kamerového systému bude zpravidla oprávněný zájem správce.[^1]",
  "",
  "[^1]: Čl. 6 odst. 1 písm. f) obecného nařízení.",
  "",
  "[s. 2]",
  "",
  "## Balanční test",
  "",
  "Správce porovná svůj oprávněný zájem se zájmy a právy subjektů údajů. Kamery na toaletách testem neprojdou.",
  "",
  "## Doba uchování záznamů",
  "",
  "Záznamy se uchovávají jen po dobu nezbytnou, obvykle několik dnů.",
].join("\n");

beforeAll(async () => {
  ({ pg, db, close } = await createMirrorTestDb());
  await store(
    "kamery",
    "uoou",
    { title: "Doporučení ke kamerovým systémům ve školách", docType: "Metodiky a doporučení pro správce", number: "01/2025", issuedOn: "2025-03-10", topics: ["Kamery"] },
    [part("stranka", "Krátký úvod na stránce úřadu.", { format: "html", lang: "cs" }), part("kamery.pdf", KAMERY, { pages: 2 })],
  );
  await store(
    "consent",
    "edpb",
    { title: "Guidelines 05/2020 on consent under Regulation 2016/679", docType: "Guidelines", number: "05/2020", lang: "en", issuedOn: "2020-05-04", status: "Final", version: "1.1" },
    [
      part("en.pdf", "# Elements of valid consent\n\nConsent must be freely given, specific, informed and unambiguous. Cookie walls do not lead to valid consent.", { lang: "en", pages: 1 }),
      part("cs.pdf", "# Prvky platného souhlasu\n\nSouhlas musí být svobodný, konkrétní, informovaný a jednoznačný. Cookie walls nevedou k platnému souhlasu.", { lang: "cs", pages: 1 }),
      part("priloha.xlsx", null, { format: "xlsx" }),
    ],
  );
  await store("nis2", "nukib", { title: "Přehled povinností podle nového zákona o kybernetické bezpečnosti", docType: "Rychlý přehled", issuedOn: "2026-11-06" }, [
    part("body", "Poskytovatel regulované služby hlásí kybernetické bezpečnostní incidenty.", { format: "html" }),
  ]);
  app = createMirrorApi({ db, token: TOKEN, databaseAnswers: async () => true } as never);
});
afterAll(async () => {
  await close();
});

const get = async (url: string) => {
  const response = await app.request(url, { headers: { authorization: `Bearer ${TOKEN}` } });
  return { status: response.status, body: (await response.json()) as never as Record<string, never> };
};

describe("the index", () => {
  it("cuts a part into chunks that know their section, headings above and pages", () => {
    const chunks = chunksOf(KAMERY);
    expect(chunks.map((c) => [c.section, c.heading, c.path, c.pageFrom])).toEqual([
      [0, "Doporučení ke kamerovým systémům", [], 1],
      [1, "Právní důvod zpracování", ["Doporučení ke kamerovým systémům"], 1],
      [2, "Balanční test", ["Doporučení ke kamerovým systémům"], 2],
      [3, "Doba uchování záznamů", ["Doporučení ke kamerovým systémům"], 2],
    ]);
    expect(chunks[1].body).toContain("[^1]: Čl. 6");
  });

  it("indexes the text that a converted PDF hangs under its contents heading", () => {
    const dmd = ["# Obsah", "", "1 Podání 3", "2 Průzkum 5", "", "## 1 Podání", "", "Podání se činí písemně. ".repeat(20), "", "## 2 Průzkum", "", "Úřad zkoumá zápisnou způsobilost. ".repeat(20)].join("\n");
    const parsed = parseDmd(dmd);
    expect(parsed.sections.map((s) => s.indexed)).toEqual([false, false, false]);
    indexBodyUnderContents(parsed.sections, parsed.text.length);
    expect(parsed.sections.map((s) => s.indexed)).toEqual([false, true, true]);
    const chunks = chunksOf(dmd);
    expect(chunks.map((c) => [c.heading, c.path])).toEqual([
      ["1 Podání", []],
      ["2 Průzkum", []],
    ]);
    // A contents page that is only a contents page stays out.
    const short = parseDmd(["# Obsah", "", "1 Podání 3", "", "# 1 Podání", "", "Podání se činí písemně. ".repeat(40)].join("\n"));
    indexBodyUnderContents(short.sections, short.text.length);
    expect(short.sections.map((s) => s.indexed)).toEqual([false, true]);
  });

  it("derives a part once: a second pass touches nothing, a forced one everything", async () => {
    expect(await indexGuidanceDoc(db, ids.kamery)).toBe(0);
    expect(await reindexGuidance(db)).toEqual({ docs: 0, parts: 0 });
    expect((await reindexGuidance(db, { force: true })).parts).toBe(6);
    const rows = (await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM mirror.guidance_chunk`)).rows;
    expect(rows[0].n).toBe(8);
  });
});

describe("pure helpers of the API", () => {
  it("excerptOf: a window around the words, with their places in it", () => {
    const { excerpt, highlights } = excerptOf("Úvod.\n\nPrávním důvodem bude oprávněný zájem správce.[^1]\n\n[^1]: Čl. 6.", buildTsQuery("oprávněný zájem").terms);
    expect(highlights.map(([a, b]) => excerpt.slice(a, b))).toEqual(["oprávněný", "zájem"]);
    expect(excerptOf("Bez shody v textu.", ["kamer"])).toEqual({ excerpt: "Bez shody v textu.", highlights: [] });
  });

  it("findSection: by number, then by the words of a heading", () => {
    const { sections } = parseDmd(KAMERY);
    expect(findSection(sections, "2")?.heading).toBe("Balanční test");
    expect(findSection(sections, "balancni test")?.ord).toBe(2);
    expect(findSection(sections, "doba uchování")?.ord).toBe(3);
    expect(findSection(sections, "neexistuje")).toBeNull();
  });

  it("windowsOf: cuts at paragraphs and covers the range exactly", () => {
    const text = Array.from({ length: 40 }, (_, i) => `Odstavec ${i} ${"x".repeat(80)}`).join("\n\n");
    const windows = windowsOf(text, 0, text.length, 1000);
    expect(windows.length).toBeGreaterThan(3);
    expect(windows.map((w) => text.slice(w.from, w.to)).join("")).toBe(text);
    for (const w of windows.slice(0, -1)) expect(text.slice(w.to - 2, w.to)).toBe("\n\n");
    expect(windowsOf("abc", 0, 3)).toEqual([{ from: 0, to: 3 }]);
  });

  it("outlineOf: past the cap only the upper levels", () => {
    const dmd = Array.from({ length: 30 }, (_, i) => `# Část ${i}\n\n## Oddíl ${i}.1\n\nText.\n\n## Oddíl ${i}.2\n\nText.`).join("\n\n");
    const parsed = parseDmd(dmd);
    expect(outlineOf(parsed).entries).toHaveLength(90);
    const capped = outlineOf(parsed, 50);
    expect(capped.levels).toBe(1);
    expect(capped.entries).toHaveLength(30);
  });
});

describe("withFilePages", () => {
  // A guideline with a cover page: the file's second page is printed as page 1.
  const COVER = ["[s. i]", "", "# Guidelines 1/2024", "", "[s. 1]", "", "## Introduction", "", "The first paragraph runs [s. 2] over a page break.", "", "A literal \\[s. 9] is text.", "", "[s. 3]", "", "## Balancing"].join("\n");

  it("counts every page mark from the file's first page and keeps the printed number beside it", () => {
    const parsed = parseDmd(COVER);
    expect(parsed.pages.map((p) => [p.ord, p.label])).toEqual([
      [1, "i"],
      [2, "1"],
      [3, "2"],
      [4, "3"],
    ]);
    const whole = withFilePages(parsed.text, parsed.pages, 0, parsed.text.length);
    expect(whole).toContain("[s. 1, printed i]\n");
    expect(whole).toContain("[s. 2, printed 1]\n");
    expect(whole).toContain("runs [s. 3, printed 2] over");
    expect(whole).toContain("[s. 4, printed 3]\n");
    // The escaped mark is not a page.
    expect(whole).toContain("\\[s. 9] is text");
    // A window in the middle: only its own marks, numbered as in the whole.
    const from = parsed.text.indexOf("## Introduction");
    const to = parsed.text.indexOf("A literal");
    expect(withFilePages(parsed.text, parsed.pages, from, to)).toBe("## Introduction\n\nThe first paragraph runs [s. 3, printed 2] over a page break.\n\n");
  });

  it("leaves a file whose pages are printed as they are counted, and a text whose marks it cannot match", () => {
    const parsed = parseDmd(KAMERY);
    expect(withFilePages(parsed.text, parsed.pages, 0, parsed.text.length)).toBe(parsed.text);
    expect(withFilePages("[s. 5]\n\nText.", [], 0, 14)).toBe("[s. 5]\n\nText.");
  });
});

describe("GET /v1/guidance/*", () => {
  it("search: every word in one passage; the document once, with the passage's section and its call", async () => {
    const { status, body } = await get("/v1/guidance/search?q=opr%C3%A1vn%C4%9Bn%C3%BD+z%C3%A1jem+toalety");
    expect(status).toBe(200);
    const result = body as never as { total: number; relaxed: boolean; hits: Array<{ id: string; source: string; number: string; matches: number; passages: Array<{ part: string; section: number; heading: string; path: string[]; pageFrom: number; excerpt: string; highlights: number[][] }> }> };
    expect(result).toMatchObject({ total: 1, relaxed: false });
    const hit = result.hits[0];
    expect(hit).toMatchObject({ id: String(ids.kamery), source: "uoou", number: "01/2025", matches: 1 });
    expect(hit.passages).toHaveLength(1);
    expect(hit.passages[0]).toMatchObject({ section: 2, heading: "Balanční test", path: ["Doporučení ke kamerovým systémům"], pageFrom: 2, partUrl: "https://x.test/kamery.pdf", partFormat: "pdf" });
    expect(hit.passages[0].highlights.map(([a, b]) => hit.passages[0].excerpt.slice(a, b))).toEqual(expect.arrayContaining(["oprávněný", "zájem", "toaletách"]));
  });

  it("search: a title counts, diacritics and word forms do not, and one section gives one passage", async () => {
    const byTitle = (await get("/v1/guidance/search?q=guidelines+05/2020")).body as never as { hits: Array<{ id: string; matches: number }> };
    expect(byTitle.hits.map((h) => [h.id, h.matches])).toEqual([[String(ids.consent), 0]]);
    const folded = (await get("/v1/guidance/search?q=opravneny+zajem")).body as never as { total: number; hits: Array<{ matches: number; passages: Array<{ section: number }> }> };
    expect(folded.total).toBe(1);
    expect(folded.hits[0].matches).toBe(2);
    expect(folded.hits[0].passages.map((p) => p.section)).toEqual([1, 2]);
  });

  it("search: no passage with every word → those with any, marked relaxed", async () => {
    const result = (await get("/v1/guidance/search?q=cookie+incidenty")).body as never as { total: number; relaxed: boolean; hits: Array<{ id: string }> };
    expect(result.relaxed).toBe(true);
    expect(result.hits.map((h) => h.id).sort()).toEqual([String(ids.consent), String(ids.nis2)].sort());
  });

  it("search: filters by source, area, type, language and date; without words it lists, newest first", async () => {
    const hitsOf = async (qs: string) => ((await get(`/v1/guidance/search?${qs}`)).body as never as { hits: Array<{ id: string; passages: Array<{ lang: string }> }> }).hits;
    expect((await hitsOf("")).map((h) => h.id)).toEqual([String(ids.nis2), String(ids.kamery), String(ids.consent)]);
    expect((await hitsOf("source=edpb,nukib")).map((h) => h.id)).toEqual([String(ids.nis2), String(ids.consent)]);
    expect((await hitsOf("area=osobni-udaje&from=2021-01-01")).map((h) => h.id)).toEqual([String(ids.kamery)]);
    expect((await hitsOf("type=guide")).map((h) => h.id)).toEqual([String(ids.consent)]);
    expect((await hitsOf("q=cookie&lang=cs"))[0].passages.map((p) => p.lang)).toEqual(["cs"]);
    expect((await hitsOf("q=cookie&lang=en"))[0].passages.map((p) => p.lang)).toEqual(["en"]);
    expect(await hitsOf("q=cookie&lang=sk")).toEqual([]);
    expect((await get("/v1/guidance/search?source=wipo")).status).toBe(400);
    expect((await get("/v1/guidance/search?from=2025-13-01")).status).toBe(400);
    expect((await get("/v1/guidance/search?limit=500")).status).toBe(400);
  });

  it("search: a document that is one PDF names the file, per language; a web page or a split text names none", async () => {
    type Files = Array<{ lang: string | null; url: string; pages: number | null }>;
    const filesOf = async (): Promise<Record<string, Files>> => {
      const hits = ((await get("/v1/guidance/search")).body as never as { hits: Array<{ id: string; files: Files }> }).hits;
      return Object.fromEntries(hits.map((h) => [h.id, h.files.map(({ lang, url, pages }) => ({ lang, url, pages }))]));
    };
    const files = await filesOf();
    // The page that only introduces the PDF does not stand in its way.
    expect(files[ids.kamery]).toEqual([{ lang: "cs", url: "https://x.test/kamery.pdf", pages: 2 }]);
    // The document's own language first.
    expect(files[ids.consent]).toEqual([
      { lang: "en", url: "https://x.test/en.pdf", pages: 1 },
      { lang: "cs", url: "https://x.test/cs.pdf", pages: 1 },
    ]);
    expect(files[ids.nis2]).toEqual([]);
    // Found by words, the hit carries the same files.
    const found = ((await get("/v1/guidance/search?q=kamery+toalety")).body as never as { hits: Array<{ files: Files }> }).hits[0];
    expect(found.files.map((f) => f.url)).toEqual(["https://x.test/kamery.pdf"]);

    // An earlier version kept in a folder of the document is not its file; neither is one the source dropped.
    await pg.query(`UPDATE mirror.guidance_part SET path = '{"Previous versions"}' WHERE key = 'cs.pdf'`);
    await pg.query(`UPDATE mirror.guidance_part SET gone_at = now() WHERE key = 'kamery.pdf'`);
    // A page with a quarter of the text beside the PDF: neither is the document.
    const intro = (await pg.query<{ char_count: number }>(`SELECT char_count FROM mirror.guidance_part WHERE key = 'stranka'`)).rows[0].char_count;
    await pg.query(`UPDATE mirror.guidance_part SET char_count = (SELECT char_count / 3 FROM mirror.guidance_part WHERE key = 'kamery.pdf') WHERE key = 'stranka'`);
    try {
      const changed = await filesOf();
      expect(changed[ids.consent].map((f) => f.lang)).toEqual(["en"]);
      expect(changed[ids.kamery]).toEqual([]);
      await pg.query(`UPDATE mirror.guidance_part SET gone_at = NULL WHERE key = 'kamery.pdf'`);
      expect((await filesOf())[ids.kamery]).toEqual([]);
    } finally {
      await pg.query(`UPDATE mirror.guidance_part SET path = '{}' WHERE key = 'cs.pdf'`);
      await pg.query(`UPDATE mirror.guidance_part SET gone_at = NULL WHERE key = 'kamery.pdf'`);
      await pg.query(`UPDATE mirror.guidance_part SET char_count = $1 WHERE key = 'stranka'`, [intro]);
    }
  });

  it("search: a part the source replaced or dropped is not found", async () => {
    await pg.query(`UPDATE mirror.guidance_part SET superseded_at = now() WHERE key = 'cs.pdf'`);
    try {
      expect(((await get("/v1/guidance/search?q=svobodn%C3%BD+souhlas")).body as never as { total: number }).total).toBe(0);
    } finally {
      await pg.query(`UPDATE mirror.guidance_part SET superseded_at = NULL WHERE key = 'cs.pdf'`);
    }
  });

  it("sources: what the library holds, with the types the sources use", async () => {
    const { body } = await get("/v1/guidance/sources");
    const sources = (body as never as { sources: Array<{ source: string; area: string; docs: number; docTypes: unknown[]; langs: string[]; newest: string }> }).sources;
    expect(sources.map((s) => [s.source, s.area, s.docs])).toEqual([
      ["edpb", "osobni-udaje", 1],
      ["nukib", "kyberneticka-bezpecnost", 1],
      ["uoou", "osobni-udaje", 1],
    ]);
    expect(sources[0]).toMatchObject({ docTypes: [{ name: "Guidelines", docs: 1 }], langs: ["cs", "en"], newest: "2020-05-04" });
  });

  it("docs/:id: the document with its current parts; an unknown or withdrawn one is 404", async () => {
    const { body } = await get(`/v1/guidance/docs/${ids.consent}`);
    expect(body).toMatchObject({ title: "Guidelines 05/2020 on consent under Regulation 2016/679", status: "Final", version: "1.1", issuedOn: "2020-05-04" });
    expect((body as never as { parts: Array<{ lang: string | null; format: string; textStatus: string }> }).parts.map((p) => [p.lang, p.format, p.textStatus])).toEqual([
      ["en", "pdf", "ok"],
      ["cs", "pdf", "ok"],
      [null, "xlsx", "unsupported"],
    ]);
    expect((await get("/v1/guidance/docs/999999")).status).toBe(404);
    expect((await get("/v1/guidance/docs/abc")).status).toBe(404);
  });

  it("parts/:id: outline, a section with what lies above it, pages, the whole, and what is not there", async () => {
    const pdf = (await pg.query<{ id: string }>(`SELECT id::text FROM mirror.guidance_part WHERE key = 'kamery.pdf'`)).rows[0].id;
    const outline = (await get(`/v1/guidance/parts/${pdf}?outline=1`)).body as never as { sections: number; outline: { entries: Array<{ section: number; level: number; heading: string; pageFrom: number }> }; otherParts: unknown[] };
    expect(outline.sections).toBe(4);
    expect(outline.outline.entries.map((e) => [e.section, e.level, e.heading, e.pageFrom])).toEqual([
      [0, 1, "Doporučení ke kamerovým systémům", 1],
      [1, 2, "Právní důvod zpracování", 1],
      [2, 2, "Balanční test", 2],
      [3, 2, "Doba uchování záznamů", 2],
    ]);
    expect(outline.otherParts).toHaveLength(1);

    const section = (await get(`/v1/guidance/parts/${pdf}?section=2`)).body as never as { range: unknown; text: string; page: number; pageCount: number };
    expect(section.range).toMatchObject({ kind: "section", section: 2, path: ["Doporučení ke kamerovým systémům", "Balanční test"], pageFrom: 2 });
    expect(section.text).toBe("## Balanční test\n\nSprávce porovná svůj oprávněný zájem se zájmy a právy subjektů údajů. Kamery na toaletách testem neprojdou.");
    expect([section.page, section.pageCount]).toEqual([1, 1]);

    const byHeading = (await get(`/v1/guidance/parts/${pdf}?section=${encodeURIComponent("právní důvod")}`)).body as never as { text: string };
    expect(byHeading.text).toContain("[^1]: Čl. 6 odst. 1 písm. f)");
    const pages = (await get(`/v1/guidance/parts/${pdf}?pages=2`)).body as never as { range: { kind: string }; text: string };
    expect(pages.range.kind).toBe("pages");
    expect(pages.text.startsWith("[s. 2]")).toBe(true);
    expect(pages.text).not.toContain("Právní důvod");
    const whole = (await get(`/v1/guidance/parts/${pdf}`)).body as never as { range: { kind: string; chars: number }; text: string };
    expect(whole.range).toMatchObject({ kind: "whole", chars: KAMERY.length });

    expect(((await get(`/v1/guidance/parts/${pdf}?section=nic`)).body as never as { notFound: string }).notFound).toBe("section");
    expect(((await get(`/v1/guidance/parts/${pdf}?pages=9`)).body as never as { notFound: string }).notFound).toBe("pages");
    expect((await get(`/v1/guidance/parts/${pdf}?section=1&pages=2`)).status).toBe(400);
    expect((await get(`/v1/guidance/parts/${pdf}?pages=5-2`)).status).toBe(400);
    expect((await get("/v1/guidance/parts/999999")).status).toBe(404);
  });

  it("needs the API's token", async () => {
    expect((await app.request("/v1/guidance/search")).status).toBe(401);
  });
});

describe("guidance_search and guidance_get_document", () => {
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
    return (await tools[name].handler(tools[name].parse(args))).content[0].text;
  };

  it("a search answers with documents, their passages and the call that opens each", async () => {
    const text = await call("guidance_search", { query: "oprávněný zájem" });
    expect(text).toContain('"oprávněný zájem": 1 document — 1–1, best match first:');
    expect(text).toContain("1. [ÚOOÚ] Doporučení ke kamerovým systémům ve školách — Metodiky a doporučení pro správce, No 01/2025, 2025-03-10");
    // The document is cited by its PDF; the authority's page about it stands under it.
    expect(text).toContain("Topics: Kamery. Odkaz: https://x.test/kamery.pdf (the document's PDF, cs)\n   The authority's page about it: https://x.test/doc/kamery\n");
    expect(text).toContain('"Doporučení ke kamerovým systémům › Balanční test", p. 2: Správce porovná svůj «oprávněný» «zájem»');
    const pdf = (await pg.query<{ id: string }>(`SELECT id::text FROM mirror.guidance_part WHERE key = 'kamery.pdf'`)).rows[0].id;
    expect(text).toContain(`→ guidance_get_document id: ${ids.kamery}, part: ${pdf}, section: 2`);
    // A passage of a PDF is cited by the file opened at its page, on the line between the excerpt and the call.
    expect(text).toContain("     Odkaz: https://x.test/kamery.pdf#page=2 (the PDF, opened at p. 2)\n     → guidance_get_document");
    expect(text).toContain("A passage of a PDF has an Odkaz of its own");
    expect(text).not.toContain("·");
    // A passage of a web page has the document's Odkaz only, and that is the authority's page.
    const html = await call("guidance_search", { query: "incidenty", source: ["nukib"] });
    expect(html).toContain("Odkaz: https://x.test/doc/nis2\n");
    expect(html).not.toContain("#page=");
    expect(html).not.toContain("The authority's page about it");
  });

  it("a document in two languages is cited by the PDF in the language of what was found", async () => {
    const both = await call("guidance_search", { query: "cookie" });
    expect(both).toContain("Odkaz: https://x.test/en.pdf (the document's PDF, en)\n   Its PDF in cs: https://x.test/cs.pdf\n   The authority's page about it: https://x.test/doc/consent\n");
    const czech = await call("guidance_search", { query: "cookie", lang: "cs" });
    expect(czech).toContain("Odkaz: https://x.test/cs.pdf (the document's PDF, cs)\n   Its PDF in en: https://x.test/en.pdf\n");
    expect(czech).toContain("A document's Odkaz is the PDF itself where one file is the document");
  });

  it("a listing opens with the library and its document types", async () => {
    const text = await call("guidance_search", { area: "osobni-udaje" });
    expect(text).toContain("EDPB (source: edpb; osobni-udaje) — 1 documents, newest 2020-05-04, languages: cs, en");
    expect(text).toContain("Types: Guidelines (1).");
    expect(text).not.toContain("NÚKIB (source");
    expect(text).toContain("2 documents (osobni-udaje) — 1–2, newest first:");
    expect(await call("guidance_search", { query: "zcela neznámé slovo" })).toContain("No document matches");
  });

  it("reads the main part of a document, or lists parts where none is the main one", async () => {
    const kamery = await call("guidance_get_document", { id: String(ids.kamery) });
    expect(kamery).toContain("[ÚOOÚ] Doporučení ke kamerovým systémům ve školách");
    expect(kamery).toContain("The whole part,");
    expect(kamery).toContain("## Balanční test");
    expect(kamery).toContain("Other parts of the document:");
    const consent = await call("guidance_get_document", { id: String(ids.consent) });
    expect(consent).toContain(`3 parts — read one with guidance_get_document id: ${ids.consent}, part: <part>:`);
    expect(consent).toContain("no text (unsupported)");
    expect(await call("guidance_get_document", { id: "424242" })).toContain("holds no document 424242");
  });

  it("reads one section, and answers a section that is not there with the outline", async () => {
    const pdf = (await pg.query<{ id: string }>(`SELECT id::text FROM mirror.guidance_part WHERE key = 'kamery.pdf'`)).rows[0].id;
    const section = await call("guidance_get_document", { id: String(ids.kamery), part: pdf, section: "2" });
    expect(section).toContain("Section 2: Doporučení ke kamerovým systémům › Balanční test (p. 2)");
    expect(section).toContain("Odkaz: https://x.test/kamery.pdf#page=2 (the PDF, opened at p. 2)");
    const pages = await call("guidance_get_document", { id: String(ids.kamery), part: pdf, pages: "1" });
    expect(pages).toContain("Odkaz: https://x.test/kamery.pdf#page=1 (the PDF, opened at p. 1)");
    // The whole part is cited by the file itself.
    const whole = await call("guidance_get_document", { id: String(ids.kamery), part: pdf });
    expect(whole).toContain("Odkaz: https://x.test/kamery.pdf\n");
    expect(whole).not.toContain("#page=");
    expect(section).not.toContain("Doba uchování");
    const missing = await call("guidance_get_document", { id: String(ids.kamery), part: pdf, section: "smlouva" });
    expect(missing).toContain('No heading of this part matches section "smlouva"');
    expect(missing).toContain("  2. Balanční test (p. 2,");
    const outline = await call("guidance_get_document", { id: String(ids.kamery), part: pdf, outline: true });
    expect(outline).toContain("Outline — 4 headings (number = section):");
  });

  it("without the mirror it says so", async () => {
    vi.stubEnv("MIRROR_API_URL", "");
    vi.stubEnv("MIRROR_API_TOKEN", "");
    const result = await tools.guidance_search.handler(tools.guidance_search.parse({ query: "souhlas" }));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("mirror");
  });
});

describe("pdfPageUrl", () => {
  it("adds the page to a PDF's address and to nothing else", () => {
    expect(pdfPageUrl({ url: "https://x.test/a.pdf", format: "pdf" }, 12)).toBe("https://x.test/a.pdf#page=12");
    expect(pdfPageUrl({ url: "https://x.test/a.pdf", format: "pdf" }, null)).toBeNull();
    expect(pdfPageUrl({ url: "https://x.test/a.pdf", format: "pdf" }, 0)).toBeNull();
    expect(pdfPageUrl({ url: "https://x.test/a.docx", format: "docx" }, 3)).toBeNull();
    expect(pdfPageUrl({ url: "https://x.test/page", format: "html" }, 3)).toBeNull();
    expect(pdfPageUrl({ url: "https://x.test/a.pdf#nameddest=x", format: "pdf" }, 3)).toBeNull();
    expect(pdfPageUrl({ url: null, format: "pdf" }, 3)).toBeNull();
    // A mirror older than the field sends neither the address nor the format.
    expect(pdfPageUrl({}, 3)).toBeNull();
  });
});

describe("mainPart, formatGuidanceDoc", () => {
  const p = (id: string, chars: number, textStatus = "ok") => ({ id, title: null, lang: null, format: "pdf", textStatus, pages: null, chars, url: null, path: [] });
  it("the only readable part, or the one holding nearly all the text", () => {
    expect(mainPart({ parts: [p("1", 100), p("2", 0, "scan")] })).toBe("1");
    expect(mainPart({ parts: [p("1", 240), p("2", 38_000)] })).toBe("2");
    expect(mainPart({ parts: [p("1", 30_000), p("2", 31_000)] })).toBeNull();
    expect(mainPart({ parts: [p("1", 0, "scan")] })).toBeNull();
  });
  it("a document without text points at the source", () => {
    expect(formatGuidanceDoc({ id: "1", source: "nukib", area: "kyberneticka-bezpecnost", title: "T", docType: null, number: null, lang: "cs", issuedOn: null, version: null, status: null, topics: [], url: "https://x.test/t", firstSeen: "2026-12-17", lastChanged: "2026-12-17", partCount: 0, parts: [] })).toContain(
      "holds no text of this document",
    );
  });
});
