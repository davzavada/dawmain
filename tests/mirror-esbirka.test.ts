import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { esbirkaDetail, esbirkaFragments, esbirkaHistory, esbirkaQuery, rankCandidates, searchEsbirka } from "@/src/mirror/api/esbirka";
import { createMirrorApi } from "@/src/mirror/api/server";
import type { Db } from "@/src/mirror/db/client";
import { lineValue, readDumpItems } from "@/src/mirror/esbirka/dump";
import { pickVersion, versionRow, versionType } from "@/src/mirror/esbirka/model";
import { esbirkaStatus } from "@/src/mirror/esbirka/store";
import { syncEsbirka } from "@/src/mirror/esbirka/sync";
import { mirrorPathOf, parseActDetail, parseFragments, parseHistory, parseSearch, withEsbirkaRoute } from "@/src/sources/esbirka";
import { resetMirrorBreaker } from "@/src/sources/mirror";
import { createMirrorTestDb } from "./helpers/mirror-db";

/**
 * e-Sbírka from the open-data dumps, end to end on the real schema
 * (migration 0030): the dumps in tests/fixtures/esbirka-dump (vyhláška
 * 503/2020 Sb. with its amendment 286/2025 Sb., and the Listina 2/1993 Sb.,
 * cut out of the real files with their own formatting) → `mirror esbirka
 * sync` → the mirror API → the esbirka_* tools, whose requests go to the
 * same API instead of e-Sbírka.
 */

const FIXTURES = path.join(__dirname, "fixtures", "esbirka-dump");
const TOKEN = "t".repeat(40);
/** A day the fixture's versions are judged on: 503/2020 has been in its 2026-01-01 wording since. */
const TODAY = "2026-12-17";
let pg: PGlite;
let db: Db;
let close: () => Promise<void>;
let app: ReturnType<typeof createMirrorApi>;
let synced: Awaited<ReturnType<typeof syncEsbirka>>;

beforeAll(async () => {
  ({ pg, db, close } = await createMirrorTestDb());
  synced = await syncEsbirka(db, { dir: FIXTURES, offline: true });
  app = createMirrorApi({ db, token: TOKEN });
}, 60_000);
afterAll(async () => {
  await close();
});

describe("the dumps", () => {
  it("cuts the items out of the one pretty-printed object, and skips what `keep` refuses unparsed", async () => {
    const json = '{\n\n"položky":[\n{\n  "id" : 1,\n  "x" : {\n    "a" : "}"\n  }\n},\n{\n  "id" : 2\n}\n]\n}\n';
    const all: unknown[] = [];
    for await (const item of readDumpItems(Readable.from([json]))) all.push(item);
    expect(all).toEqual([{ id: 1, x: { a: "}" } }, { id: 2 }]);
    const kept: unknown[] = [];
    for await (const item of readDumpItems(Readable.from([json]), { keep: (lines) => lineValue(lines, "id") === "2" })) kept.push(item);
    expect(kept).toEqual([{ id: 2 }]);
  });
});

describe("pure rules", () => {
  it("takes the published record of a version, not the withdrawn or working ones beside it", () => {
    const record = (state: string | undefined) => ({
      iri: "esel-esb:eli/cz/sb/1994/109/2025-01-01",
      "znění-dokument-id": 9654,
      ...(state ? { "cis-esb-stav-vyhlášení-aktu-položka": state } : {}),
    });
    expect(versionRow(record("PUBLIKOV"))).toMatchObject({ id: 9654, actId: "sb/1994/109", key: "2025-01-01" });
    for (const state of ["DEPUBLIK", "STORNO", "DALSINOV"]) expect(versionRow(record(state))).toBeNull();
  });

  it("names the version's type as e-Sbírka does, on the day asked", () => {
    expect(versionType({ key: "0000-00-00", from: "2020-12-07", to: null }, "2021-01-01", TODAY)).toBe("VYHLASENE");
    expect(versionType({ key: "2020-12-07", from: "2020-12-07", to: "2020-12-31" }, "2021-01-01", TODAY)).toBe("MINULE_NEUCINNE");
    expect(versionType({ key: "2021-01-01", from: "2021-01-01", to: "2025-12-31" }, "2021-01-01", TODAY)).toBe("MINULE");
    expect(versionType({ key: "2026-01-01", from: "2026-01-01", to: null }, "2021-01-01", TODAY)).toBe("AKTUALNI");
    expect(versionType({ key: "2027-01-01", from: "2027-01-01", to: null }, "2021-01-01", TODAY)).toBe("BUDOUCI");
  });

  it("picks a version by its key, by the date it was in force, else the one in force today", () => {
    const versions = [
      { key: "0000-00-00", from: "2020-12-07", to: null },
      { key: "2021-01-01", from: "2021-01-01", to: "2025-12-31" },
      { key: "2026-01-01", from: "2026-01-01", to: null },
      { key: "2027-01-01", from: "2027-01-01", to: null },
    ];
    expect(pickVersion(versions, "0000-00-00", TODAY)?.key).toBe("0000-00-00");
    expect(pickVersion(versions, "2023-05-05", TODAY)?.key).toBe("2021-01-01");
    expect(pickVersion(versions, null, TODAY)?.key).toBe("2026-01-01");
    expect(pickVersion(versions.slice(3), null, TODAY)?.key).toBe("2027-01-01");
  });

  it("ranks an act the query names first, then those in force, then the cited", () => {
    const c = (id: string, over: Partial<Parameters<typeof rankCandidates>[0][number]> = {}) => ({
      id,
      citation: id,
      title: id,
      year: Number(id.split("/")[1]),
      number: id.split("/")[2],
      named: false,
      inForce: true,
      repealed: false,
      announcedOnly: false,
      ...over,
    });
    const ranked = rankCandidates(
      [c("sb/2020/1"), c("sb/1964/40", { inForce: false, repealed: true }), c("sb/2012/89", { named: true }), c("sb/2006/262")],
      new Map([["zak:262/2006", 5000]]),
    );
    expect(ranked.map((r) => r.id)).toEqual(["sb/2012/89", "sb/2006/262", "sb/2020/1", "sb/1964/40"]);
  });

  it("builds a query for each mode, and none of no words", () => {
    expect(esbirkaQuery("znalecké činnosti", "all_words")).toContain("&");
    expect(esbirkaQuery("znalecké činnosti", "any_word")).toContain("|");
    expect(esbirkaQuery("znalecké činnosti", "phrase")).toContain("<->");
    expect(esbirkaQuery("„“", "all_words")).toBeNull();
  });

  it("maps each REST request onto the mirror's path, and leaves a search by date to the API", () => {
    expect(mirrorPathOf({ path: `/dokumenty-sbirky/${encodeURIComponent("/sb/2012/89")}` })).toBe("/acts/sb/2012/89");
    expect(mirrorPathOf({ path: `/dokumenty-sbirky/${encodeURIComponent("/sb/2012/89/0000-00-00")}` })).toBe("/acts/sb/2012/89?date=0000-00-00");
    expect(mirrorPathOf({ path: `/dokumenty-sbirky/${encodeURIComponent("/sb/2012/89/2024-01-01")}/historie` })).toBe("/acts/sb/2012/89/history");
    expect(mirrorPathOf({ path: `/dokumenty-sbirky/${encodeURIComponent("/sb/2012/89/2024-01-01")}/fragmenty?cisloStranky=3` })).toBe(
      "/acts/sb/2012/89/fragments?page=3&date=2024-01-01",
    );
    expect(mirrorPathOf({ path: "/rozsirena-vyhledavani", method: "POST", body: { start: 2, pocet: 10, fulltextUvedenaFraze: "výkon znalecké činnosti", fulltextNeobsahujeSlova: "tlumočník" } })).toBe(
      "/search?q=v%C3%BDkon+znaleck%C3%A9+%C4%8Dinnosti&match=phrase&limit=10&offset=20&exclude=tlumo%C4%8Dn%C3%ADk",
    );
    expect(mirrorPathOf({ path: "/rozsirena-vyhledavani", method: "POST", body: { start: 0, pocet: 10, fulltextVsechnaSlova: "znalec", predmetneDatumOd: "2024-01-01" } })).toBeNull();
  });
});

describe("mirror esbirka sync", () => {
  it("stores the acts and versions, and the text of every version the nodes dump has", async () => {
    expect(synced.versions).toBe(11);
    const status = await esbirkaStatus(db);
    expect(status.acts).toBe(3);
    expect(status.versions).toBe(11);
    expect(status.nodes).toBe(349 + 219);
    expect(status.lastRun?.complete).toBe(true);
  });

  it("loads nothing again when nothing changed", async () => {
    const again = await syncEsbirka(db, { dir: FIXTURES, offline: true });
    expect(again.loaded).toBe(0);
    expect(again.removed).toBe(0);
  });

  it("refuses to delete more than a twentieth of the versions unless told to", async () => {
    await pg.exec(`INSERT INTO mirror.esb_act (id, collection, year, number, citation, title, meta) VALUES ('sb/1999/9', 'sb', 1999, '9', '9/1999 Sb.', 'Zákon', '{}')`);
    await pg.exec(
      `INSERT INTO mirror.esb_version (id, act_id, key, effective_from, nodes_expected, nodes, meta)
       SELECT 9000000 + g, 'sb/1999/9', '2000-01-' || lpad(g::text, 2, '0'), '2000-01-01', 0, 0, '{}' FROM generate_series(1, 2) g`,
    );
    await expect(syncEsbirka(db, { dir: FIXTURES, offline: true })).rejects.toThrow(/--accept-gone/);
    const gone = await syncEsbirka(db, { dir: FIXTURES, offline: true, acceptGone: true });
    expect(gone.removed).toBe(2);
    expect((await pg.query("SELECT 1 FROM mirror.esb_act WHERE id = 'sb/1999/9'")).rows).toHaveLength(0);
  });
});

describe("a version two of whose nodes claim one place", () => {
  // As 003 gave three versions of 259/2017 Sb. (12/2026): Čl. 9 of část 5 and Čl. 10 of část 6 both at /2/5/2/.
  let dir: string;
  let own: Awaited<ReturnType<typeof createMirrorTestDb>>;
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "esb-clash-"));
    for (const name of ["001PravniAktZneni.json.gz", "004PravniAktFragment.json.gz", "006PravniAktMetadata.json.gz"]) copyFileSync(path.join(FIXTURES, name), path.join(dir, name));
    const text = gunzipSync(readFileSync(path.join(FIXTURES, "003PravniAktZneniFragment.json.gz"))).toString("utf8");
    // The Listina's second node again, under another path but at the same place of the order.
    const start = text.indexOf("\n},\n{\n") + 3;
    const end = text.indexOf("\n},\n{\n", start) + 2;
    const second = text.slice(start, end);
    expect(second).toContain('"znění-dokument-id" : 93323');
    const twin = second.replaceAll("/dokument/prefix", "/dokument/prefix_dvojce");
    writeFileSync(path.join(dir, "003PravniAktZneniFragment.json.gz"), gzipSync(text.slice(0, end) + ",\n" + twin + text.slice(end)));
    own = await createMirrorTestDb();
  }, 60_000);
  afterAll(async () => {
    await own.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps no node of that version — the API answers it live — and loads it once only", async () => {
    const log: string[] = [];
    const first = await syncEsbirka(own.db, { dir, offline: true, log: (line) => log.push(line) });
    expect(first.loaded).toBe(11);
    expect(log.some((line) => line.includes("1 versions left to the live API") && line.includes("93323"))).toBe(true);
    const version = await own.pg.query<{ nodes: number; loaded_as: string | null }>("SELECT nodes, loaded_as FROM mirror.esb_version WHERE id = 93323");
    expect(version.rows[0].nodes).toBe(0);
    expect(version.rows[0].loaded_as).not.toBeNull();
    const others = await own.pg.query<{ n: number }>("SELECT count(*)::int AS n FROM mirror.esb_version WHERE id <> 93323 AND nodes > 0");
    expect(others.rows[0].n).toBeGreaterThan(0);
    expect((await syncEsbirka(own.db, { dir, offline: true })).loaded).toBe(0);
  });
});

describe("the API's shapes", () => {
  it("answers the detail as e-Sbírka does: the version in force, without the citations it cannot know", async () => {
    const detail = parseActDetail(await esbirkaDetail(db, "sb/2020/503", null, TODAY));
    expect(detail.staleUrl).toBe("/sb/2020/503/2026-01-01");
    expect(detail.typZneni).toBe("AKTUALNI");
    expect(detail.datumUcinnostiZneniOd).toBe("2026-01-01");
    expect(detail.datumUcinnostiZneniDo).toBeUndefined();
    expect(detail.uplnaCitace).toBeUndefined();
    expect(detail.uplnaCitaceSNovelami).toBeUndefined();
    const before = parseActDetail(await esbirkaDetail(db, "sb/2020/503", "2023-05-05", TODAY));
    expect(before.staleUrl).toBe("/sb/2020/503/2021-01-01");
    expect(before.typZneni).toBe("MINULE");
    expect(await esbirkaDetail(db, "sb/2020/999", null, TODAY)).toBeNull();
  });

  it("lists the versions newest first, each with its type", async () => {
    const history = parseHistory(await esbirkaHistory(db, "sb/2020/503", TODAY));
    expect(history.map((v) => [v.staleUrl, v.typZneni])).toEqual([
      ["/sb/2020/503/2026-01-01", "AKTUALNI"],
      ["/sb/2020/503/2021-01-01", "MINULE"],
      ["/sb/2020/503/2020-12-07", "MINULE_NEUCINNE"],
      ["/sb/2020/503/0000-00-00", "VYHLASENE"],
    ]);
  });

  it("serves the text in the API's order, each node with its citation", async () => {
    const page = parseFragments(await esbirkaFragments(db, "sb/2020/503", null, 0, TODAY));
    expect(page.totalPages).toBe(1);
    expect(page.fragments).toHaveLength(349);
    const section = page.fragments.find((f) => f.kodTypuFragmentu === "Paragraf" && f.zkracenaCitace?.startsWith("§ 44 "));
    expect(section?.zkracenaCitace).toBe("§ 44 503/2020 Sb.");
    expect(section?.eli).toBe("/eli/cz/sb/2020/503/2026-01-01/dokument/norma/cast_2/hlava_4/par_44");
    // A version whose text the nodes dump did not carry is not served: the API answers it.
    expect(await esbirkaFragments(db, "sb/2025/286", null, 0, TODAY)).toBeNull();
    expect(await esbirkaFragments(db, "sb/2020/503", null, 1, TODAY)).toEqual({ seznam: [], pocetStranek: 1 });
  });

  it("finds the act by its words, by a phrase, and not by an excluded word", async () => {
    const found = parseSearch(await searchEsbirka(db, { q: "znalecké činnosti", match: "all_words", limit: 10, offset: 0 }, undefined, TODAY));
    expect(found.items[0]).toMatchObject({ staleUrl: "/sb/2020/503/2026-01-01", stav: "AKTUALNE_PLATNY" });
    const phrase = parseSearch(await searchEsbirka(db, { q: "výkonu znalecké činnosti", match: "phrase", limit: 10, offset: 0 }, undefined, TODAY));
    expect(phrase.items.map((i) => i.staleUrl)).toContain("/sb/2020/503/2026-01-01");
    const reversed = parseSearch(await searchEsbirka(db, { q: "činnosti znalecké výkonu", match: "phrase", limit: 10, offset: 0 }, undefined, TODAY));
    expect(reversed.items.map((i) => i.staleUrl)).not.toContain("/sb/2020/503/2026-01-01");
    const excluded = parseSearch(await searchEsbirka(db, { q: "znalecké činnosti", match: "all_words", exclude: "znalec", limit: 10, offset: 0 }, undefined, TODAY));
    expect(excluded.items.map((i) => i.staleUrl)).not.toContain("/sb/2020/503/2026-01-01");
    const listina = parseSearch(await searchEsbirka(db, { q: "Listina základních práv a svobod", match: "all_words", limit: 10, offset: 0 }, undefined, TODAY));
    expect(listina.items[0]?.staleUrl).toBe("/sb/1993/2/2021-10-01");
  });

  it("refuses a malformed act or mode with 400 over HTTP", async () => {
    const get = (url: string) => app.request(url, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect((await get("/v1/esbirka/acts/sb/2020/503")).status).toBe(200);
    expect((await get("/v1/esbirka/acts/sb/20x0/503")).status).toBe(400);
    expect((await get("/v1/esbirka/acts/sb/2020/999")).status).toBe(404);
    expect((await get("/v1/esbirka/search?q=znalec&match=near")).status).toBe(400);
    expect((await get("/v1/esbirka/acts/sb/2020/503/fragments?page=-1")).status).toBe(400);
  });
});

describe("the esbirka_* tools over the mirror", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  async function tools(): Promise<Record<string, Handler>> {
    const { registerEsbirka } = await import("@/src/mcp/tools/esbirka");
    const handlers: Record<string, Handler> = {};
    registerEsbirka({
      registerTool(name: string, _config: unknown, callback: Handler) {
        handlers[name] = callback;
      },
    } as never);
    return handlers;
  }
  let asked: string[];
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${TODAY}T10:00:00Z`) });
  });
  afterAll(() => {
    vi.useRealTimers();
  });
  const serve = () => {
    asked = [];
    vi.stubEnv("MIRROR_API_URL", "http://mirror.test");
    vi.stubEnv("MIRROR_API_TOKEN", TOKEN);
    vi.stubEnv("ESBIRKA_API_KEY", "");
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      asked.push(url);
      if (!url.startsWith("http://mirror.test")) throw new Error(`asked ${url}`);
      return app.request(url.replace("http://mirror.test", ""), init);
    });
    resetMirrorBreaker();
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("reads a § of the version in force with no API key, asking only the mirror", async () => {
    serve();
    const { esbirka_get_text } = await tools();
    const { result, route } = await withEsbirkaRoute(() => esbirka_get_text({ collection: "sb", year: 2020, number: 503, section: "§ 44", page: 1 }));
    const text = result.content.map((c) => c.text).join("\n");
    expect(result.isError).toBeFalsy();
    expect(text).toContain("/sb/2020/503/2026-01-01 § 44 — in force 2026-01-01 – (open) (AKTUALNI)");
    expect(route.fallbacks).toEqual([]);
    expect(asked.every((url) => url.startsWith("http://mirror.test/v1/esbirka/"))).toBe(true);
  });

  it("gives every version from the mirror and the citations from the API, which alone knows the issuer", async () => {
    serve();
    vi.stubEnv("ESBIRKA_API_KEY", "key");
    const live = {
      staleUrl: "/sb/2020/503/2026-01-01",
      nazev: "Vyhláška o výkonu znalecké činnosti",
      uplnaCitace: "Vyhláška Ministerstva spravedlnosti č. 503/2020 Sb., o výkonu znalecké činnosti",
      uplnaCitaceSNovelami: "Vyhláška Ministerstva spravedlnosti č. 503/2020 Sb., o výkonu znalecké činnosti ve znění vyhlášky č. 286/2025 Sb.",
    };
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      asked.push(url);
      if (url.startsWith("http://mirror.test")) return app.request(url.replace("http://mirror.test", ""), init);
      if (url === "https://api.e-sbirka.gov.cz/dokumenty-sbirky/%2Fsb%2F2020%2F503") return new Response(JSON.stringify(live));
      throw new Error(`asked ${url}`);
    });
    const { esbirka_get_act } = await tools();
    const text = (await esbirka_get_act({ collection: "sb", year: 2020, number: 503 })).content.map((c) => c.text).join("\n");
    expect(text).toContain(`Citace: ${live.uplnaCitace}`);
    expect(text).toContain(`Citace se změnami: ${live.uplnaCitaceSNovelami}`);
    for (const type of ["AKTUALNI", "MINULE", "MINULE_NEUCINNE", "VYHLASENE"]) expect(text).toContain(type);
    expect(asked.filter((url) => !url.startsWith("http://mirror.test"))).toHaveLength(1);
  });

  it("gives the act without citations, not a guessed one, when the API is not there", async () => {
    serve();
    const { esbirka_get_act } = await tools();
    const result = await esbirka_get_act({ collection: "sb", year: 2020, number: 503, date: "2023-05-05" });
    const text = result.content.map((c) => c.text).join("\n");
    expect(result.isError).toBeFalsy();
    expect(text).not.toContain("Citace");
    expect(text).toContain("/sb/2020/503/2021-01-01");
  });

  it("notes why the API was asked when the mirror does not hold the text", async () => {
    serve();
    const { esbirka_get_text } = await tools();
    const { result, route } = await withEsbirkaRoute(() => esbirka_get_text({ collection: "sb", year: 2025, number: 286, page: 1 }));
    expect(route.fallbacks[0]).toMatchObject({ why: "missing" });
    expect(route.fallbacks[0].reason).toContain("sb/2025/286");
    // Without a key the API is not there either: the tool says so.
    expect(result.isError).toBe(true);
  });
});
