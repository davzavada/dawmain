import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { kindsOf, pspDocument, searchPspMirror, splitPages } from "@/src/mirror/api/psp";
import { createMirrorApi } from "@/src/mirror/api/server";
import type { Db } from "@/src/mirror/db/client";
import { GuidanceHttpError } from "@/src/mirror/guidance/fetch";
import { foldTitle, parseUnl, readCatalogue, unzip } from "@/src/mirror/psp/opendata";
import { pspStatus } from "@/src/mirror/psp/store";
import { syncPsp } from "@/src/mirror/psp/sync";
import { resetMirrorBreaker } from "@/src/sources/mirror";
import { withMirrorRoute } from "@/src/sources/shared/mirror-route";
import { createMirrorTestDb } from "./helpers/mirror-db";

/**
 * Sněmovní tisky in the mirror (migration 0031), end to end on the real
 * schema: tisky.zip cut out of the real open data (tisky 4/1110, 6/362,
 * 10/50 and the two rows of 8/74, with their history and following tisky) → `mirror psp sync` with
 * psp.cz answered from the captured pages (tests/fixtures/psp) → the mirror
 * API → the psp_* tools, whose reads go to the same API instead of psp.cz.
 */

const OPENDATA = path.join(__dirname, "fixtures", "psp-opendata");
const PAGES = path.join(__dirname, "fixtures", "psp");
const TOKEN = "t".repeat(40);
const page = (name: string) => readFileSync(path.join(PAGES, name));

/** The converted text of PDF pages: one ⟦s. N⟧ marker a page, as the converter writes them. */
const pagesText = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `⟦s. ${from + i}⟧ strana ${from + i}`).join("\n\n");
const converters = {
  pdf: vi.fn(async (_bytes: ArrayBuffer, range: [number, number]) => {
    const to = Math.min(range[1], 130);
    return { text: pagesText(range[0], to), pages: 130, range: [range[0], to] as [number, number], warnings: [] };
  }),
  docx: vi.fn(async () => "ZÁKON\n\n§ 1\n\nDŮVODOVÁ ZPRÁVA\n\nK § 1: Ustanovení vymezuje předmět úpravy."),
};

/** psp.cz as the crawler meets it: the captured pages, a DOCX and a PDF; anything else 404. */
const asked: string[] = [];
async function site(url: string) {
  asked.push(url);
  const bytes = (body: Uint8Array, contentType: string) => ({ url, contentType, bytes: body });
  if (url === "https://www.psp.cz/sqw/historie.sqw?o=10&t=50") return bytes(page("historie-10-50.html"), "text/html; charset=utf-8");
  if (url === "https://www.psp.cz/sqw/text/tiskt.sqw?O=10&CT=50&CT1=0") return bytes(page("tiskt-10-50.html"), "text/html; charset=utf-8");
  if (url.endsWith("idd=266803")) return bytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...new TextEncoder().encode("word/document.xml")]), "application/octet-stream");
  if (url.endsWith("idd=266807")) return bytes(new TextEncoder().encode("%PDF-1.4 celý tisk"), "application/pdf");
  throw new GuidanceHttpError(404, url);
}

let db: Db;
let close: () => Promise<void>;
let app: ReturnType<typeof createMirrorApi>;
let synced: Awaited<ReturnType<typeof syncPsp>>;

beforeAll(async () => {
  ({ db, close } = await createMirrorTestDb());
  synced = await syncPsp(db, { dir: OPENDATA, offlineCatalogue: true, fetch: site, converters, only: [{ period: 10, number: 50 }] });
  app = createMirrorApi({ db, token: TOKEN });
}, 60_000);
afterAll(async () => {
  await close();
});

describe("the open data", () => {
  it("reads UNL rows: Windows-1250, a | after every field, \\ escaping", () => {
    const bytes = new Uint8Array([...new TextEncoder().encode("1|a\\|b|"), 0xe8, ...new TextEncoder().encode("|\n2|x\\\ny||\n")]);
    expect(parseUnl(bytes)).toEqual([
      ["1", "a|b", "č"],
      ["2", "x\ny", ""],
    ]);
  });

  it("reads the tisky with their kind, state, Sbírka number and following tisky", () => {
    const catalogue = readCatalogue(unzip(new Uint8Array(readFileSync(path.join(OPENDATA, "tisky.zip")))));
    const byNumber = new Map(catalogue.tisky.map((t) => [`${t.period}/${t.number}`, t]));
    expect([...byNumber.keys()].sort()).toEqual(["10/50", "4/1110", "6/362", "8/74"]);
    // 8/74 is in the data twice (sent again in 3/2018): psp.cz has one address a number, the later row stands for it.
    expect(catalogue.tisky).toHaveLength(4);
    expect(byNumber.get("8/74")).toMatchObject({ id: 40769, submitted: "2018-03-15", acts: ["255/2019"], done: true });
    expect(catalogue.parts.every((p) => byNumber.get("8/74")!.id === p.tiskId || p.tiskId !== 40711)).toBe(true);
    expect(byNumber.get("4/1110")).toMatchObject({ kindName: "Vládní návrh zákona", acts: ["221/2006"], done: true });
    expect(byNumber.get("6/362")).toMatchObject({ title: "Vl.n.z. - občanský zákoník", acts: ["89/2012"] });
    expect(byNumber.get("10/50")).toMatchObject({ kindName: "Poslanecký návrh zákona", title: "Novela z. o důchodovém pojištění", done: false });
    const opinion = catalogue.parts.find((p) => p.tiskId === byNumber.get("10/50")!.id && p.part === 1);
    expect(opinion?.result?.toLowerCase()).toContain("nesouhlas");
  });

  it("folds titles for the search as the site's filter does: no diacritics, no case", () => {
    expect(foldTitle("Novela z. o DŮCHODOVÉM pojištění")).toBe("novela z. o duchodovem pojisteni");
  });
});

describe("mirror psp sync", () => {
  it("stores the catalogue, and the pages and files of the tisk asked", async () => {
    const status = await pspStatus(db);
    expect(status).toMatchObject({ tisky: 4, crawled: 1, due: 3 });
    expect(synced.crawled).toBe(1);
    expect(asked).toContain("https://www.psp.cz/sqw/historie.sqw?o=10&t=50");
    expect(asked).toContain("https://www.psp.cz/sqw/text/tiskt.sqw?O=10&CT=50&CT1=0");
    const pages = await db.query<{ url: string; status: number }>("SELECT url, status FROM mirror.psp_page ORDER BY url");
    expect(pages.rows).toContainEqual({ url: "https://www.psp.cz/sqw/historie.sqw?o=10&t=50", status: 200 });
    // The stanovisko vlády (50/1) was not captured: psp.cz's 404 is kept as such.
    expect(pages.rows).toContainEqual({ url: "https://www.psp.cz/sqw/text/tiskt.sqw?O=10&CT=50&CT1=1", status: 404 });
    const docs = await db.query<{ id: number; format: string | null; pages: number | null; kind: string | null }>(
      "SELECT id, format, pages, error->>'kind' AS kind FROM mirror.psp_doc ORDER BY id",
    );
    expect(docs.rows).toContainEqual({ id: 266803, format: "docx", pages: null, kind: null });
    expect(docs.rows).toContainEqual({ id: 266807, format: "pdf", pages: 130, kind: null });
    expect(docs.rows.find((d) => d.id === 266804)).toMatchObject({ kind: "NOT_FOUND" });
    const windows = await db.query<{ from_page: number; to_page: number }>("SELECT from_page, to_page FROM mirror.psp_doc_window WHERE doc_id = 266807 ORDER BY from_page");
    expect(windows.rows).toEqual([
      { from_page: 1, to_page: 60 },
      { from_page: 61, to_page: 120 },
      { from_page: 121, to_page: 130 },
    ]);
  });

  it("asks psp.cz nothing again when nothing changed", async () => {
    asked.length = 0;
    const again = await syncPsp(db, { dir: OPENDATA, offlineCatalogue: true, fetch: site, converters, limit: 0 });
    expect(again.crawled).toBe(0);
    expect(asked).toEqual([]);
  });
});

describe("the API's answers", () => {
  it("splits a window into its pages by the markers, and refuses to guess when they do not count them", () => {
    expect(splitPages(pagesText(3, 5), 3)).toEqual(["⟦s. 3⟧ strana 3", "⟦s. 4⟧ strana 4", "⟦s. 5⟧ strana 5"]);
    expect(splitPages(pagesText(3, 5), 4)).toBeNull();
  });

  it("serves a PDF window as converted, another range cut out of the windows, and nothing past the end", async () => {
    expect(await pspDocument(db, 266807, [61, 120])).toMatchObject({ format: "pdf", text: pagesText(61, 120), pdf: { pages: 130, range: [61, 120] } });
    expect(await pspDocument(db, 266807, [50, 70])).toMatchObject({ text: pagesText(50, 70), pdf: { range: [50, 70] } });
    expect(await pspDocument(db, 266807, [121, 180])).toMatchObject({ text: pagesText(121, 130), pdf: { range: [121, 130] } });
    expect(await pspDocument(db, 266807, [131, 190])).toMatchObject({ text: "", pdf: { range: [131, 130] } });
    expect(await pspDocument(db, 266803, [1, 60])).toMatchObject({ format: "docx", text: expect.stringContaining("K § 1") });
    expect(await pspDocument(db, 266804, [1, 60])).toMatchObject({ error: { kind: "NOT_FOUND" } });
    expect(await pspDocument(db, 999, [1, 60])).toBeNull();
  });

  it("searches as the site's form: title words, number, the Sbírka number across periods, druh, pending", async () => {
    const byTitle = await searchPspMirror(db, { query: "duchodovem", period: 10, needed: 100 });
    expect(byTitle.hits[0]).toMatchObject({ period: 10, number: 50, part: 0, url: "https://www.psp.cz/sqw/historie.sqw?o=10&t=50" });
    // The following tisky of a tisk the title matched are listed after it, as on the site.
    expect(byTitle.hits.map((h) => h.part)).toContain(1);
    expect((await searchPspMirror(db, { query: "duchodovem", period: 9, needed: 100 })).total).toBe(0);
    const byAct = await searchPspMirror(db, { act: "221/2006 Sb.", period: 10, needed: 100 });
    // As the site answers it (tests/fixtures/psp/tisky-search-sbirka.html): the bill alone, its title as listed.
    expect(byAct.hits).toEqual([
      expect.objectContaining({ period: 4, number: 1110, part: 0, title: "Vl.n.z. o vymáhání práv z průmyslového vlastnictví - EU", cells: ["Vládní návrh zákona", "221/2006 Sb."] }),
    ]);
    expect((await searchPspMirror(db, { number: 362, period: 6, needed: 100 })).hits[0]).toMatchObject({ number: 362, title: "Vl.n.z. - občanský zákoník - EU" });
    const opinions = await searchPspMirror(db, { number: 50, period: 10, types: ["government_opinions"], needed: 100 });
    expect(opinions.hits.length).toBeGreaterThan(0);
    expect(opinions.hits.every((h) => h.part > 0)).toBe(true);
    expect((await searchPspMirror(db, { act: "221/2006", period: 10, onlyPending: true, needed: 100 })).total).toBe(0);
    expect(kindsOf(undefined)).toEqual({ main: "all", part: "all" });
  });

  it("answers over HTTP, and refuses an address that is not a page it keeps", async () => {
    const get = (p: string) => app.request(p, { headers: { authorization: `Bearer ${TOKEN}` } });
    const ok = await get(`/v1/psp/page?url=${encodeURIComponent("https://www.psp.cz/sqw/historie.sqw?o=10&t=50")}`);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { html: string }).html).toContain("důchodovém pojištění");
    expect((await get(`/v1/psp/page?url=${encodeURIComponent("https://www.psp.cz/sqw/historie.sqw?o=6&t=362")}`)).status).toBe(404);
    expect((await get(`/v1/psp/page?url=${encodeURIComponent("https://example.com/")}`)).status).toBe(400);
    expect((await get("/v1/psp/documents/266807?from=1&to=100")).status).toBe(400);
    expect((await get("/v1/psp/search?period=10")).status).toBe(400);
    const status = (await (await get("/v1/status")).json()) as { psp?: { tisky: number } };
    expect(status.psp).toMatchObject({ tisky: 4 });
  });
});

describe("the psp_* tools over the mirror", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }>; structuredContent?: unknown }>;
  async function tools(): Promise<Record<string, Handler>> {
    const { registerPsp } = await import("@/src/mcp/tools/psp");
    const handlers: Record<string, Handler> = {};
    registerPsp({
      registerTool(name: string, _config: unknown, callback: Handler) {
        handlers[name] = callback;
      },
    } as never);
    return handlers;
  }
  let fetched: string[];
  const serve = () => {
    fetched = [];
    vi.stubEnv("MIRROR_API_URL", "http://mirror.test");
    vi.stubEnv("MIRROR_API_TOKEN", TOKEN);
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      fetched.push(url);
      if (!url.startsWith("http://mirror.test")) throw new Error(`asked ${url}`);
      return app.request(url.replace("http://mirror.test", ""), init);
    });
    resetMirrorBreaker();
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("psp_get_tisk reads the history from the mirror, psp.cz unasked", async () => {
    serve();
    const { psp_get_tisk } = await tools();
    const { result, route } = await withMirrorRoute(() => psp_get_tisk({ period: 10, number: 50, page: 1 }));
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toMatch(/^Sněmovní tisk 50 — Novela z\. o důchodovém pojištění/);
    expect(result.content[0].text).toContain("Stanovisko vlády rozesláno poslancům 17. 2. 2026 jako tisk 50/1 (nesouhlas).");
    expect(route.fallbacks).toEqual([]);
    // The history from the copy of psp.cz, the government's stage from the ODok catalogue beside it.
    expect(fetched.every((url) => url.startsWith("http://mirror.test/v1/psp/") || url.startsWith("http://mirror.test/v1/odok/tisk?"))).toBe(true);
  });

  it("psp_get_text reads the part's page and its file from the mirror, and a PDF by its page windows", async () => {
    serve();
    const { psp_get_text } = await tools();
    const { result, route } = await withMirrorRoute(() => psp_get_text({ period: 10, number: 50, part: 0, page: 1 }));
    expect(result.content[0].text).toContain("K § 1: Ustanovení vymezuje předmět úpravy.");
    expect(result.structuredContent).toMatchObject({ format: "docx" });
    const pdf = await withMirrorRoute(() => psp_get_text({ document_id: 266807, page: 1, pdf_pages: "61-120" }));
    expect(pdf.result.content[0].text).toContain("PDF: pages 61–120 of 130 converted.");
    expect(pdf.result.content[0].text).toContain("⟦s. 61⟧ strana 61");
    expect([...route.fallbacks, ...pdf.route.fallbacks]).toEqual([]);
    expect(fetched.every((url) => url.startsWith("http://mirror.test/v1/psp/"))).toBe(true);
  });

  it("psp_search answers from the mirror, the Sbírka number across periods", async () => {
    serve();
    const { psp_search } = await tools();
    const { result, route } = await withMirrorRoute(() => psp_search({ act: "221/2006", only_pending: false, limit: 10, page: 1 }));
    expect(result.content[0].text).toContain("1110");
    expect(route.fallbacks).toEqual([]);
  });

  it("goes to psp.cz for a tisk the mirror has not fetched yet, and says why", async () => {
    serve();
    const { psp_get_tisk } = await tools();
    const { result, route } = await withMirrorRoute(() => psp_get_tisk({ period: 6, number: 362, page: 1 }));
    expect(route.fallbacks).toEqual([{ reason: "the Dawmain database does not hold tisk 6/362", why: "missing" }]);
    expect(fetched).toContain("https://www.psp.cz/sqw/historie.sqw?o=6&t=362");
    // psp.cz is not reachable in the test: the tool says so.
    expect(result.isError).toBe(true);
  });
});
