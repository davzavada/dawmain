import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { ACT_ABBREVIATIONS, actAskedFor } from "@/src/files/index/acts";
import { buildTsQuery } from "@/src/files/text/analyze";
import { esbirkaDetail, esbirkaFragments, esbirkaHistory, esbirkaQuery, namedInQuery, rankCandidates, searchEsbirka } from "@/src/mirror/api/esbirka";
import { createMirrorApi } from "@/src/mirror/api/server";
import type { Db } from "@/src/mirror/db/client";
import { lineValue, readDumpItems } from "@/src/mirror/esbirka/dump";
import { pickVersion, versionRow, versionType } from "@/src/mirror/esbirka/model";
import { fragmentTsv, reindexActs } from "@/src/mirror/esbirka/search-index";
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

describe("a version published again under another number", () => {
  // As 001 gave 343/2014 Sb. as of 2026-01-01 (12/2026): the same act and date, a new document id.
  it("replaces the record that held its place, also when two listed versions change places", async () => {
    const own = await createMirrorTestDb();
    try {
      await syncEsbirka(own.db, { dir: FIXTURES, offline: true });
      const all = async () => (await own.pg.query("SELECT id::text, act_id, key, nodes, loaded_as FROM mirror.esb_version ORDER BY id")).rows;
      const before = await all();
      const { rows } = await own.pg.query<{ id: string; key: string }>("SELECT id::text, key FROM mirror.esb_version WHERE act_id = 'sb/2020/503' ORDER BY id LIMIT 3");
      const [a, b, c] = rows;
      // What the mirror held the night before: a under an older number, b and c at each other's dates.
      await own.pg.exec(`DELETE FROM mirror.esb_node WHERE version_id = ${a.id}; DELETE FROM mirror.esb_link WHERE version_id = ${a.id};
        UPDATE mirror.esb_version SET id = 9000001 WHERE id = ${a.id};
        UPDATE mirror.esb_version SET key = '1900-01-01' WHERE id = ${b.id};
        UPDATE mirror.esb_version SET key = '${b.key}' WHERE id = ${c.id};
        UPDATE mirror.esb_version SET key = '${c.key}' WHERE id = ${b.id};`);
      const log: string[] = [];
      const run = await syncEsbirka(own.db, { dir: FIXTURES, offline: true, log: (line) => log.push(line) });
      expect(run).toMatchObject({ loaded: 3, removed: 0 });
      expect(log.some((line) => line.includes("3 versions published again under another number"))).toBe(true);
      expect(await all()).toEqual(before);
      expect((await syncEsbirka(own.db, { dir: FIXTURES, offline: true })).loaded).toBe(0);
    } finally {
      await own.close();
    }
  }, 60_000);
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

/**
 * The search fixes of the pre-launch audit (12/2026), on acts made for them:
 * a phrase that the wording in force has lost, an act the query names inside
 * a longer query, an amending act and an act of the Úřední list that the
 * case law "cites" more than the acts looked for.
 */
describe("esbirka search after the audit of 12/2026", () => {
  const IDS = ["sb/2024/901", "sb/2024/902", "sb/2024/903", "ul1/2024/904"];
  let nextFragment = 9_900_100;

  async function seedAct(id: string, title: string, versions: Array<{ id: number; key: string; to: string | null; texts: string[] }>): Promise<void> {
    const [collection, year, number] = id.split("/");
    await db.query(`INSERT INTO mirror.esb_act (id, collection, year, number, citation, title) VALUES ($1, $2, $3, $4, $5, $6)`, [id, collection, Number(year), number, `${number}/${year}`, title]);
    for (const version of versions) {
      await db.query(
        `INSERT INTO mirror.esb_version (id, act_id, key, effective_from, effective_to, nodes, loaded_as) VALUES ($1, $2, $3::text, $3::date, $4::date, $5, 'test')`,
        [version.id, id, version.key, version.to, version.texts.length],
      );
      for (const [i, text] of version.texts.entries()) {
        const fragment = nextFragment++;
        await db.query(`INSERT INTO mirror.esb_fragment (id, act_id, kind, xhtml, tsv) VALUES ($1, $2, 'Odstavec_Dc', $3, $4::tsvector)`, [fragment, id, text, fragmentTsv(text)]);
        await db.query(
          `INSERT INTO mirror.esb_node (version_id, ord, fragment_id, path, cite, depth) VALUES ($1, decode(lpad(to_hex($2::int), 8, '0'), 'hex'), $3, $4, '§ 1', 1)`,
          [version.id, i, fragment, `dokument/norma/par_1/odst_${i + 1}`],
        );
      }
    }
  }

  beforeAll(async () => {
    // The phrase stood in the wording of 2024 and is gone from the one in force.
    await seedAct("sb/2024/901", "Zákon o zkušebních lhůtách", [
      { id: 9_900_001, key: "2024-01-01", to: "2025-12-31", texts: ["Zkušební doba trvá tři měsíce."] },
      { id: 9_900_002, key: "2026-01-01", to: null, texts: ["Lhůta trvá čtyři měsíce."] },
    ]);
    await seedAct("sb/2024/902", "Zákon o zkušební době", [{ id: 9_900_003, key: "2025-01-01", to: null, texts: ["Zkušební doba trvá šest měsíců.", "Zkušební doba se neprodlužuje."] }]);
    await seedAct("sb/2024/903", "Zákon, kterým se mění zákon o zkušební době a další zákony", [{ id: 9_900_004, key: "2025-01-01", to: null, texts: ["V § 1 se slova „zkušební doba trvá“ zrušují."] }]);
    await seedAct("ul1/2024/904", "Nařízení o zkušební době", [{ id: 9_900_005, key: "2025-01-01", to: null, texts: ["Zkušební doba trvá rok."] }]);
    await reindexActs(db, IDS);
  });

  afterAll(async () => {
    await db.query(`DELETE FROM mirror.esb_act WHERE id = ANY($1::text[])`, [IDS]);
    await db.query(`DELETE FROM mirror.esb_fragment WHERE act_id = ANY($1::text[])`, [IDS]);
  });

  it("a phrase is taken from the index over the fragments, and the page's versions in one join", async () => {
    const asked: string[] = [];
    const spy = { query: (text: string, params?: unknown[]) => (asked.push(text), (db.query as (text: string, params?: unknown[]) => unknown)(text, params)) } as unknown as Db;
    const found = parseSearch(await searchEsbirka(spy, { q: "zkušební doba trvá", match: "phrase", limit: 10, offset: 0 }, undefined, TODAY));
    const urls = found.items.map((i) => i.staleUrl);
    // The wording in force when it has the phrase; else the newest wording that has it.
    expect(urls).toContain("/sb/2024/902/2025-01-01");
    expect(urls).toContain("/sb/2024/901/2024-01-01");
    expect(found.total).toBe(4);
    // The acts come from the fragments' index (materialised), never from a sub-select through each act's fragments —
    // that one read every fragment of every act with the words (17 s in production, the search has 12).
    expect(asked[0]).toContain("MATERIALIZED");
    expect(asked.join("\n")).not.toMatch(/IN \(SELECT f\.act_id/);
    // One question for the acts, one for the page's versions, one join for the wordings in force, one for the others:
    // not a question (and a walk through every version's nodes) per act.
    expect(asked.length).toBeLessThanOrEqual(4);
    expect(asked.filter((text) => text.includes("esb_fragment"))).toHaveLength(1);
  });

  it("an act whose name stands inside a longer query is the one named", async () => {
    // Counts that used to decide alone: the amending act and the other code "cited" most.
    const cited = new Map([["zak:903/2024", 5_000_000], ["zak:901/2024", 1_000_000]]);
    const found = parseSearch(await searchEsbirka(db, { q: "zkušební doba trvá", match: "all_words", limit: 10, offset: 0 }, cited, TODAY));
    // (The fixture's vyhláška 503/2020 has the words too; only the acts made for this are compared.)
    expect(found.items.map((i) => i.staleUrl).filter((url) => IDS.some((id) => url.startsWith(`/${id}/`)))).toEqual([
      "/sb/2024/902/2025-01-01", // named: "o zkušební době" stands in the query
      "/sb/2024/901/2026-01-01", // a name of its own, the Sbírka
      "/sb/2024/903/2025-01-01", // an amending act, however cited
      "/ul1/2024/904/2025-01-01", // the Úřední list last
    ]);
  });

  it("names an act by a name wholly in the query — whole stems, never a name of other words", () => {
    const terms = (q: string) => buildTsQuery(q).terms;
    expect(namedInQuery(["zákoník práce"], terms("zákoník práce výpovědní doba"))).toBe(true);
    expect(namedInQuery(["o zpracování osobních údajů"], terms("souhlas dítěte se zpracováním osobních údajů"))).toBe(true);
    expect(namedInQuery(["občanský zákoník", "OZ"], terms("zákoník práce výpovědní doba"))).toBe(false);
    // „právo“ is not „pravidla“: a stem is compared whole, not as the prefix the search itself uses.
    expect(namedInQuery(["pravidla"], terms("předkupní právo spoluvlastníků"))).toBe(false);
    // A name of stopwords alone names nothing.
    expect(namedInQuery(["o", ""], terms("o zkušební době"))).toBe(false);
  });

  it("an act's abbreviation finds the act first, and still finds the acts that use the letters", async () => {
    const ids = ["sb/2012/90", "sb/2001/246", "sb/2022/907"];
    await seedAct(ids[0], "Zákon o obchodních společnostech a družstvech (zákon o obchodních korporacích)", [{ id: 9_900_011, key: "2014-01-01", to: null, texts: ["Jednatel svolává valnou hromadu."] }]);
    await seedAct(ids[1], "Vyhláška o požární prevenci", [{ id: 9_900_012, key: "2001-01-01", to: null, texts: ["Zkratka ZOK."] }]);
    await seedAct(ids[2], "Vyhláška k provedení zákona o obchodních korporacích", [{ id: 9_900_013, key: "2022-01-01", to: null, texts: ["Jednatel podá návrh."] }]);
    await reindexActs(db, ids);
    try {
      // The other acts "cited" more: the abbreviation decides, not the counts.
      const cited = new Map([["zak:246/2001", 9_000], ["zak:907/2022", 9_000]]);
      const search = async (q: string, match: "all_words" | "any_word" | "phrase" = "all_words") =>
        parseSearch(await searchEsbirka(db, { q, match, limit: 10, offset: 0 }, cited, TODAY)).items.map((i) => i.staleUrl.split("/").slice(1, 4).join("/"));
      const zok = await search("ZOK");
      expect(zok[0]).toBe("sb/2012/90");
      expect(zok).toContain("sb/2001/246");
      for (const q of ["zok", "z. o. k.", "ZOK jednatel", "zákon o obchodních korporacích"]) expect((await search(q))[0], q).toBe("sb/2012/90");
      expect((await search("ZOK jednatel", "any_word"))[0]).toBe("sb/2012/90");
      // With dots it is single letters, found in nearly every act: only the written-out name is searched.
      expect(await search("z. o. k.")).not.toContain("sb/2001/246");
      // A phrase is what was written.
      expect(await search("ZOK", "phrase")).toEqual(["sb/2001/246"]);
    } finally {
      await db.query(`DELETE FROM mirror.esb_act WHERE id = ANY($1::text[])`, [ids]);
      await db.query(`DELETE FROM mirror.esb_fragment WHERE act_id = ANY($1::text[])`, [ids]);
    }
  });

  it("reads the act asked for from an abbreviation, or from a name that is the whole query", () => {
    expect(actAskedFor("ZOK")).toEqual({ act: "zak:90/2012", expanded: "zákon o obchodních korporacích" });
    expect(actAskedFor("výpověď ZP")).toEqual({ act: "zak:262/2006", expanded: "výpověď zákoník práce" });
    expect(actAskedFor("insolvenční zákon")).toEqual({ act: "zak:182/2006", expanded: null });
    // Inside a longer query only in its own letters, and a name there is left to namedInQuery.
    expect(actAskedFor("od rána až do az")).toBeNull();
    expect(actAskedFor("vyhláška k insolvenčnímu zákonu")).toBeNull();
    // EU acts are not in the Sbírka.
    expect(actAskedFor("GDPR")).toBeNull();
    // Every written-out name is read as the same act.
    for (const entry of ACT_ABBREVIATIONS.filter((e) => e.abbreviation && e.act.startsWith("zak:"))) {
      expect(actAskedFor(entry.name)?.act ?? entry.act, entry.name).toBe(entry.act);
    }
  });

  it("ranks: named, in force, the Sbírka, a name of its own, then the citations", () => {
    const c = (id: string, title: string, over: Partial<Parameters<typeof rankCandidates>[0][number]> = {}) => ({
      id,
      citation: id,
      title,
      year: Number(id.split("/")[1]),
      number: id.split("/")[2],
      named: false,
      inForce: true,
      repealed: false,
      announcedOnly: false,
      ...over,
    });
    const ranked = rankCandidates(
      [
        c("ul1/2016/679", "Nařízení Evropského parlamentu a Rady (EU) 2016/679"),
        c("sb/2023/281", "Zákon, kterým se mění zákon č. 262/2006 Sb., zákoník práce"),
        c("sb/2016/257", "Zákon o spotřebitelském úvěru"),
        c("sb/1965/65", "Zákoník práce", { inForce: false, repealed: true }),
        c("sb/2012/89", "Zákon občanský zákoník"),
        c("sb/2006/262", "Zákon zákoník práce", { named: true }),
      ],
      new Map([["zak:257/2016", 89_071], ["zak:89/2012", 300_000], ["zak:262/2006", 8_633], ["zak:281/2023", 999_999], ["zak:65/1965", 999_999]]),
    );
    expect(ranked.map((r) => r.id)).toEqual(["sb/2006/262", "sb/2012/89", "sb/2016/257", "sb/2023/281", "ul1/2016/679", "sb/1965/65"]);
  });
});
