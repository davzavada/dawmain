import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getOdokMaterial, odokForTisk, searchOdok } from "@/src/mirror/api/odok";
import { createMirrorApi } from "@/src/mirror/api/server";
import type { Db } from "@/src/mirror/db/client";
import { actsNamed, materialRow, newest, readYear } from "@/src/mirror/odok/opendata";
import { odokStatus } from "@/src/mirror/odok/store";
import { syncOdok } from "@/src/mirror/odok/sync";
import { readCatalogue, unzip } from "@/src/mirror/psp/opendata";
import { syncPsp } from "@/src/mirror/psp/sync";
import { GuidanceHttpError } from "@/src/mirror/guidance/fetch";
import { resetMirrorBreaker } from "@/src/sources/mirror";
import { isDocx, parseComments, parseVersions } from "@/src/sources/odok";
import { setDocumentConverters } from "@/src/sources/shared/documents";
import { withMirrorRoute } from "@/src/sources/shared/mirror-route";
import { commentsText, governmentStageLines, materialLine, versionsText } from "@/src/mcp/tools/odok";
import { createMirrorTestDb } from "./helpers/mirror-db";

/**
 * ODok / eKLEP in the mirror (migration 0032), end to end on the real
 * schema: records cut out of the real yearly open-data files
 * (tests/fixtures/odok/requests_YYYY.json — the 2018 one in its
 * Elasticsearch wrapping, personal fields of the officials removed), linked
 * to the Chamber's fixture tisky (psp-opendata/tisky.zip, its tisk_eklep
 * row of 8/74 real) → the mirror API → the odok_* tools; the portal's
 * versions and comments of one material as captured (12/2026).
 */

const FIXTURES = path.join(__dirname, "fixtures", "odok");
const PSP = path.join(__dirname, "fixtures", "psp-opendata");
const TOKEN = "t".repeat(40);
const fixture = (name: string) => JSON.parse(readFileSync(path.join(FIXTURES, name), "utf8"));
const yearFile = async (year: number) => {
  try {
    return fixture(`requests_${year}.json`);
  } catch {
    return { requests: [] };
  }
};
const NOW = new Date("2026-12-18T12:00:00Z");

let db: Db;
let close: () => Promise<void>;
let app: ReturnType<typeof createMirrorApi>;
let first: Awaited<ReturnType<typeof syncOdok>>;
const years: number[] = [];

beforeAll(async () => {
  ({ db, close } = await createMirrorTestDb());
  await syncPsp(db, { dir: PSP, offlineCatalogue: true, fetch: async (url) => Promise.reject(new GuidanceHttpError(404, url)), limit: 0 });
  first = await syncOdok(db, {
    now: NOW,
    fetchYear: async (year) => {
      years.push(year);
      return yearFile(year);
    },
  });
  app = createMirrorApi({ db, token: TOKEN });
}, 60_000);
afterAll(async () => {
  await close();
});

describe("the open data", () => {
  it("names the acts a title amends, each once, and not a draft's own blank number", () => {
    expect(actsNamed("Návrh zákona, kterým se mění zákon č. 273/2008 Sb., o Policii České republiky, a zákon č. 273/2008 Sb.")).toEqual(["273/2008"]);
    expect(actsNamed("Návrh na změnu vyhlášky 438/2006 Sb. a zákona číslo 155/1995 Sb.")).toEqual(["438/2006", "155/1995"]);
    expect(actsNamed("Návrh vyhlášky Ministerstva financí č. .../2008 Sb., kterou se stanoví")).toEqual([]);
  });

  it("reads a record, the 2018 file's wrapped ones too, and keeps the newest record of a pid", () => {
    const wrapped = readYear(fixture("requests_2018.json"));
    expect(wrapped).toHaveLength(1);
    expect(wrapped[0]).toMatchObject({ pid: "ALBSAU8D7MPB", type: "NZ", author: "MSP", ref: "1327/17", pspPeriod: null });
    const row = materialRow(fixture("requests_2025.json").requests[0])!;
    expect(row).toMatchObject({ pid: "KORND34KYGTD", amends: ["273/2008"], pspPeriod: 9, pspNumber: 807, status: "CE" });
    expect(row.textFolded).toContain("policii ceske republiky");
    const stale = { ...row, modified: "2020-01-01T00:00:00.000Z", status: "2" };
    expect(newest([row, stale])[0].status).toBe("CE");
    expect(newest([stale, row])[0].status).toBe("CE");
  });
});

describe("mirror odok sync", () => {
  it("reads every year on the first run, and the newest record of each material stands", async () => {
    expect(years[0]).toBe(2007);
    expect(years.at(-1)).toBe(2026);
    expect(first.materials).toBe(4);
    // ALBSDQK9WKJD is in the 2011 file too, with an older state: the 2026 record stands.
    expect((await getOdokMaterial(db, "ALBSDQK9WKJD"))?.status).toBe("B");
  });

  it("later reads this year and the last one, and writes nothing unchanged", async () => {
    years.length = 0;
    const again = await syncOdok(db, { now: NOW, fetchYear: async (year) => (years.push(year), yearFile(year)) });
    expect(years).toEqual([2025, 2026]);
    expect(again.changed).toBe(0);
    const status = await odokStatus(db);
    expect(status).toMatchObject({ materials: 4, linked: 3 });
    expect(status.lastRun).toMatchObject({ complete: true, years: "2025–2026", changed: 0 });
  });

  it("links a material to its tisk by its psp field or by the Chamber's tisk_eklep, never by a guess", async () => {
    expect((await getOdokMaterial(db, "RACK8CMJSJ3I"))?.tisk).toMatchObject({ period: 6, number: 362 });
    // No psp field in this record (as for bills ODok has not numbered yet): tisk_eklep names 8/74's kept row.
    expect((await getOdokMaterial(db, "ALBSAU8D7MPB"))?.tisk).toMatchObject({ period: 8, number: 74 });
    // A tisk the Chamber's records here do not hold: said, not linked.
    const police = await getOdokMaterial(db, "KORND34KYGTD");
    expect(police?.tisk).toBeNull();
    expect(police?.pspClaimed).toEqual({ period: 9, number: 807 });
    expect((await odokForTisk(db, 8, 74)).map((m) => m.pid)).toEqual(["ALBSAU8D7MPB"]);
    expect((await odokForTisk(db, 10, 50)).map((m) => m.pid)).toEqual(["ALBSDQK9WKJD"]);
  });

  it("keeps only tisk_eklep rows of tisky it holds, mapped to the row kept for the number", () => {
    const catalogue = readCatalogue(unzip(new Uint8Array(readFileSync(path.join(PSP, "tisky.zip")))));
    expect(catalogue.eklep).toEqual([{ pid: "ALBSAU8D7MPB", tiskId: 40769 }]);
  });
});

describe("the catalogue searched", () => {
  const search = (input: Partial<Parameters<typeof searchOdok>[1]>) => searchOdok(db, { limit: 10, offset: 0, ...input });

  it("by words of the title or the reason, the act a draft amends, the předkladatel, the type", async () => {
    expect((await search({ query: "Občanský zákoník" })).hits.map((h) => h.pid)).toEqual(["RACK8CMJSJ3I"]);
    expect((await search({ query: "policii" })).hits.map((h) => h.pid)).toEqual(["KORND34KYGTD"]);
    expect((await search({ act: "273/2008 Sb." })).hits.map((h) => h.pid)).toEqual(["KORND34KYGTD"]);
    expect((await search({ author: "MSP" })).hits.map((h) => h.pid).sort()).toEqual(["ALBSAU8D7MPB", "RACK8CMJSJ3I"]);
    expect((await search({ author: "spravedlnosti" })).total).toBe(2);
    expect((await search({ types: ["PNZ"] })).hits.map((h) => h.pid)).toEqual(["ALBSDQK9WKJD"]);
    expect((await search({ query: "policii", types: ["NNV"] })).total).toBe(0);
  });

  it("what is in the připomínkové řízení on a day, and by the date entered", async () => {
    expect((await search({ openOn: "2024-03-20" })).hits.map((h) => h.pid)).toEqual(["KORND34KYGTD"]);
    expect((await search({ openOn: "2024-05-20" })).total).toBe(0);
    expect((await search({ from: "2026-01-01" })).hits.map((h) => h.pid)).toEqual(["ALBSDQK9WKJD"]);
  });

  it("answers over HTTP, and refuses what is not a pid", async () => {
    const get = (p: string) => app.request(p, { headers: { authorization: `Bearer ${TOKEN}` } });
    const found = (await (await get("/v1/odok/search?q=zakonik&limit=5")).json()) as { total: number };
    expect(found.total).toBe(1);
    expect((await get("/v1/odok/materials/KORND34KYGTD")).status).toBe(200);
    expect((await get("/v1/odok/materials/NOTHING00000")).status).toBe(404);
    expect((await get("/v1/odok/materials/x'1")).status).toBe(400);
    expect((await get("/v1/odok/search?open=2024-13-01")).status).toBe(400);
    const tisk = (await (await get("/v1/odok/tisk?period=6&number=362")).json()) as { materials: Array<{ pid: string }> };
    expect(tisk.materials.map((m) => m.pid)).toEqual(["RACK8CMJSJ3I"]);
    const status = (await (await get("/v1/status")).json()) as { odok?: { materials: number } };
    expect(status.odok).toMatchObject({ materials: 4 });
  });
});

describe("the portal's versions and comments", () => {
  it("lists the versions oldest first, each with its files", () => {
    const versions = parseVersions(fixture("verze-KORND34KYGTD.json"));
    expect(versions[0]).toMatchObject({ pid: "KORND34L4QIU", kind: "Verze do připomínkového řízení" });
    expect(versions.map((v) => v.date)).toEqual([...versions.map((v) => v.date)].sort());
    expect(versions.some((v) => v.files.some((f) => f.type === "pz"))).toBe(true);
    const text = versionsText({ title: "Návrh zákona", url: "u" }, versions);
    expect(text).toContain('attachment: "ALBSD9GDJVBU"');
    expect(text).toContain("Platné znění s vyznačením navrhovaných změn a doplnění");
  });

  it("lists the comments by who made them, with their kind and files", () => {
    const comments = parseComments(fixture("pripominky-KORND34KYGTD.json"));
    expect(comments).toHaveLength(6);
    expect(comments.some((c) => c.kindCode === "Z" && c.files.some((f) => f.type === "pr"))).toBe(true);
    const text = commentsText({ title: "Návrh zákona", url: "u" }, comments);
    expect(text).toMatch(/^Připomínky \(6: /m);
    expect(text).toContain("Zásadní připomínka");
  });

  it("tells a Word file from another ZIP by its entries", () => {
    const zip = (names: string[]) => new TextEncoder().encode(`PK\u0003\u0004${names.join("\u0000")}`);
    expect(isDocx(zip(["[Content_Types].xml", "word/document.xml"]))).toBe(true);
    expect(isDocx(zip(["dopis1.pdf", "dopis2.pdf"]))).toBe(false);
    expect(isDocx(zip(["[Content_Types].xml", "xl/workbook.xml"]))).toBe(false);
  });
});

describe("the odok_* tools", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }>; structuredContent?: unknown }>;
  async function tools(): Promise<Record<string, Handler>> {
    const { registerOdok } = await import("@/src/mcp/tools/odok");
    const handlers: Record<string, Handler> = {};
    registerOdok({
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
      if (url.startsWith("http://mirror.test")) return app.request(url.replace("http://mirror.test", ""), init);
      const json = (name: string) => new Response(readFileSync(path.join(FIXTURES, name)), { headers: { "content-type": "application/json" } });
      if (url === "https://odok.gov.cz/portal/veklep/material/verze/KORND34KYGTD/json") return json("verze-KORND34KYGTD.json");
      if (url === "https://odok.gov.cz/portal/veklep/material/pripominky/KORND34KYGTD/json") return json("pripominky-KORND34KYGTD.json");
      if (url === "https://odok.gov.cz/portal/veklep/material/NEWMATERIAL1/json") return json("material-KORND34KYGTD.json");
      if (url === "https://www.odok.cz/portal/services/download/attachment/ALBSD9GDJVBU/") return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...new TextEncoder().encode("word/document.xml")]));
      if (url === "https://www.odok.cz/portal/services/download/attachment/ALBSD6NBH4WF/") return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...new TextEncoder().encode("dopis.pdf")]));
      throw new Error(`asked ${url}`);
    });
    resetMirrorBreaker();
  };
  beforeAll(() => setDocumentConverters({ pdf: vi.fn(), docx: vi.fn(async () => "§ 1\n\nPlatné znění s vyznačením změn.") } as never));
  afterAll(() => setDocumentConverters());
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("odok_search answers from the catalogue, each hit with its tisk and the call that reads it", async () => {
    serve();
    const { odok_search } = await tools();
    const result = await odok_search({ act: "273/2008", limit: 10, page: 1 });
    expect(result.content[0].text).toContain("1 ODok materials naming act 273/2008");
    expect(result.content[0].text).toContain('odok_get_material {pid: "KORND34KYGTD"}');
    expect(result.content[0].text).toContain("ODok names sněmovní tisk 807 (9. období), which the Chamber's records do not hold");
    const civil = await odok_search({ query: "občanský zákoník", limit: 10, page: 1 });
    expect(civil.content[0].text).toContain("psp_get_tisk {period: 6, number: 362}");
    expect(fetched.every((url) => url.startsWith("http://mirror.test/v1/odok/"))).toBe(true);
    expect((await odok_search({ limit: 10, page: 1 })).isError).toBe(true);
  });

  it("odok_get_material: the record from the catalogue, versions and comments from the portal, one file's text", async () => {
    serve();
    const { odok_get_material } = await tools();
    const overview = await odok_get_material({ pid: "KORND34KYGTD", show: "overview", page: 1 });
    expect(overview.content[0].text).toContain("Named in the title (acts it amends): 273/2008 Sb.");
    expect(fetched).toEqual(["http://mirror.test/v1/odok/materials/KORND34KYGTD"]);
    const versions = await odok_get_material({ pid: "KORND34KYGTD", show: "versions", page: 1 });
    expect(versions.content[0].text).toContain("Verze pro jednání vlády");
    const comments = await odok_get_material({ pid: "KORND34KYGTD", show: "comments", page: 1 });
    expect(comments.content[0].text).toContain("Zásadní připomínka");
    const file = await odok_get_material({ pid: "KORND34KYGTD", attachment: "ALBSD9GDJVBU", page: 1 });
    expect(file.content[0].text).toContain("Platné znění s vyznačením změn.");
    const zip = await odok_get_material({ pid: "KORND34KYGTD", attachment: "ALBSD6NBH4WF", page: 1 });
    expect(zip.isError).toBe(true);
    expect(zip.content[0].text).toContain("ZIP archive");
  });

  it("reads a material the catalogue does not hold yet from the portal, and says why", async () => {
    serve();
    const { odok_get_material } = await tools();
    const { result, route } = await withMirrorRoute(() => odok_get_material({ pid: "NEWMATERIAL1", show: "overview", page: 1 }));
    expect(route.fallbacks).toEqual([{ reason: "the Dawmain database does not hold ODok material NEWMATERIAL1", why: "missing" }]);
    expect(result.content[0].text).toContain("o Policii České republiky");
  });
});

describe("texts", () => {
  const material = {
    pid: "KORND34KYGTD",
    ref: "518/24",
    type: "NZ",
    typeName: "Návrh zákona",
    status: "CE",
    statusName: "CE – zaevidováno v PSP",
    title: "Návrh zákona, kterým se mění zákon č. 273/2008 Sb.",
    author: "MV",
    authorName: "Ministerstvo vnitra",
    created: "2024-03-06T15:19:08.000Z",
    modified: "2025-02-20T13:30:05.000Z",
    reviewUntil: "2024-04-05T21:59:59.000Z",
    amends: ["273/2008"],
    tisk: { period: 9, number: 807, title: "Novela z. o Policii ČR", acts: [], done: false },
    pspClaimed: null,
    url: "https://odok.gov.cz/portal/veklep/material/KORND34KYGTD/",
  };

  it("a hit and psp_get_tisk's government stage name the tisk and the call", () => {
    expect(materialLine(material, 1)).toBe(
      '1. [NZ] Návrh zákona, kterým se mění zákon č. 273/2008 Sb.\n   Ministerstvo vnitra, č. j. 518/24, CE – zaevidováno v PSP, od 2024-03-06, připomínky do 2024-04-05\n   sněmovní tisk 807 (9. období) → psp_get_tisk {period: 9, number: 807}\n   → odok_get_material {pid: "KORND34KYGTD"}  https://odok.gov.cz/portal/veklep/material/KORND34KYGTD/',
    );
    expect(governmentStageLines([])).toEqual([]);
    expect(governmentStageLines([material]).join("\n")).toContain('Ministerstvo vnitra, CE – zaevidováno v PSP, od 2024-03-06, připomínky do 2024-04-05 → odok_get_material {pid: "KORND34KYGTD"}');
  });
});
