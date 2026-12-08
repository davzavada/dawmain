import { readFileSync } from "node:fs";
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/src/mirror/db/client";
import { fillUsRows, storeUsRows } from "@/src/mirror/crawl/us";
import { Pacer } from "@/src/mirror/http";
import { judgesSource, refreshJudgeNames } from "@/src/mirror/judges-db";
import { enqueue } from "@/src/mirror/db/store";
import { retrySource } from "@/src/mirror/sync";
import { parseUsPublishedDates, type UsHit } from "@/src/mirror/map/us";
import { parseNalusResults } from "@/src/sources/nalus";
import { createMirrorTestDb } from "./helpers/mirror-db";

/** `mirror us-rows` over the real schema: the results row of stored ÚS decisions, and what it does to their judges. */

const fixture = (name: string) => readFileSync(path.join(__dirname, "fixtures", "nalus", name), "utf8");
const RESULTS = fixture("results-page-1.html");

/** The rows of the live results page, as the crawler lists them. */
function fixtureHits(): UsHit[] {
  const published = parseUsPublishedDates(RESULTS);
  return parseNalusResults(RESULTS).hits.flatMap((hit) => (hit.sz ? [{ ...hit, sz: hit.sz, publishedOn: published.get(hit.sz) }] : []));
}

let pg: PGlite;
let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ pg, db, close } = await createMirrorTestDb());
});
afterAll(async () => {
  await close();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function decision(sz: string, body: string, meta: unknown = null): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO mirror.decision (source, source_id, url, parser_version, text_sha256, source_meta)
     VALUES ('us', $1, 'https://example.test/' || $1, 2, repeat('a', 64), $2) RETURNING id`,
    [sz, meta ? JSON.stringify(meta) : null],
  );
  const id = Number(rows[0].id);
  await db.query("INSERT INTO mirror.decision_text (decision_id, body, char_count, text_source) VALUES ($1, $2, $3, 'test')", [id, body, body.length]);
  return id;
}

const metaOf = async (id: number) =>
  (await db.query<{ source_meta: Record<string, unknown> | null }>("SELECT source_meta FROM mirror.decision WHERE id = $1", [id])).rows[0].source_meta;
const versionOf = async (id: number) =>
  (await db.query<{ version: number }>("SELECT version FROM mirror.judge_state WHERE decision_id = $1", [id])).rows[0]?.version ?? null;
const judgesOfDecision = async (id: number) =>
  (await db.query<{ name: string; role: string; rapporteur: boolean; via: string; resolved: boolean }>(
    "SELECT name, role, rapporteur, via, resolved FROM mirror.decision_judge WHERE decision_id = $1 ORDER BY ord",
    [id],
  )).rows.map((j) => `${j.name}/${j.role}${j.rapporteur ? "+z" : ""}/${j.via}${j.resolved ? "" : "?"}`);
const readJudges = async () => {
  const { dictionary } = await refreshJudgeNames(db);
  const counts = { fetched: 0, changed: 0, failed: 0 };
  await judgesSource({ db, log: () => undefined }, "us", dictionary, counts);
  return counts;
};

/** A 1994 usnesení: the předseda senátu signs, nobody is named as zpravodaj (I. ÚS 25/94). */
const SIGNED_BY_THE_CHAIR =
  "Ústavní soud České republiky rozhodl ve věci navrhovatele P. G., o navrácení českého občanství, takto:\nŘízení se zastavuje.\nOdůvodnění:\nNavrhovatel vzal svůj návrh zpět.\nPoučení: Proti tomuto usnesení není odvolání přípustné.\nV Brně dne 22. března 1994.\nJUDr. Vladimír Klokočka, DrSc.\npředseda senátu Ústavního soudu ČR";
/** A bench in the genitive and no word on who reports. */
const BENCH =
  "Ústavní soud rozhodl v senátu složeném z předsedy Vladimíra Kůrky a soudců Jana Musila a Jiřího Muchy o ústavní stížnosti stěžovatele A. B., takto:\nÚstavní stížnost se odmítá.\nOdůvodnění:\nStížnost je zjevně neopodstatněná.\nV Brně dne 5. února 2009\nVladimír Kůrka\npředseda senátu";
/** A text that names no judge at all. */
const NO_NAME = "Ústavní soud rozhodl o ústavní stížnosti stěžovatele C. D., takto:\nÚstavní stížnost se odmítá.\nOdůvodnění:\nStížnost byla podána opožděně.";

describe("storeUsRows", () => {
  it("writes the row to decisions stored without one, keeps what only the stored record has, and lists rows not stored", async () => {
    const hits = fixtureHits();
    expect(hits).toHaveLength(10);
    const [first, second, third] = hits;
    const bare = await decision(first.sz, NO_NAME);
    // Stored by the sync with its row and the registry sign of its own page.
    const whole = await decision(second.sz, NO_NAME, { ...second, registrySign: "III.ÚS 1623/26 ze dne 7. 7. 2026" });
    // Stored with a thinner row: the judge is there, the date of publication is not.
    const { publishedOn: _published, ...thin } = third;
    const thinner = await decision(third.sz, NO_NAME, thin);
    expect(await readJudges()).toMatchObject({ fetched: 3 });
    expect(third.publishedOn).toBeTruthy();

    const stored = await storeUsRows(db, hits);
    expect(stored).toMatchObject({ changed: 2, judges: 1 });
    expect(stored.missing).toEqual(hits.slice(3).map((h) => h.sz).sort());

    expect(await metaOf(bare)).toEqual(JSON.parse(JSON.stringify(first)));
    expect((await metaOf(bare))?.judge).toBe(first.judge);
    expect(await metaOf(whole)).toEqual({ ...JSON.parse(JSON.stringify(second)), registrySign: "III.ÚS 1623/26 ze dne 7. 7. 2026" });
    expect(await metaOf(thinner)).toEqual(JSON.parse(JSON.stringify(third)));
    // Only the decision whose zpravodaj is new is read for its judges again.
    expect([await versionOf(bare), await versionOf(whole), await versionOf(thinner)]).toEqual([0, 1, 1]);

    expect(await storeUsRows(db, hits)).toMatchObject({ changed: 0, judges: 0 });
  });

  it("keeps a stored value a later, thinner row does not carry", async () => {
    const [hit] = fixtureHits();
    const { judge: _judge, citation: _citation, ...thin } = hit;
    const { rows } = await db.query<{ id: number }>("SELECT id FROM mirror.decision WHERE source = 'us' AND source_id = $1", [hit.sz]);
    expect(await storeUsRows(db, [thin as UsHit])).toMatchObject({ changed: 0, judges: 0, missing: [] });
    expect(await metaOf(Number(rows[0].id))).toMatchObject({ judge: hit.judge, citation: hit.citation });
  });

  it("gives the judges their zpravodaj: a member of the bench, one the text does not name, the only name of a text without any", async () => {
    const chair = await decision("1-25-94", SIGNED_BY_THE_CHAIR);
    const bench = await decision("3-52-08_1", BENCH);
    const none = await decision("2-10-93", NO_NAME);
    await readJudges();
    expect(await judgesOfDecision(chair)).toEqual(["Vladimír Klokočka/predseda/podpis"]);
    expect(await judgesOfDecision(bench)).toEqual(["Vladimír Kůrka/predseda/podpis", "Jana Musila/clen/zahlavi?", "Jiřího Muchy/clen/zahlavi?"]);
    expect(await judgesOfDecision(none)).toEqual([]);

    const row = (sz: string, caseNumber: string, judge: string): UsHit => ({ sz, caseNumber, judge, url: `https://nalus.usoud.cz/Search/GetText.aspx?sz=${sz}` });
    const stored = await storeUsRows(db, [
      row("1-25-94", "I.ÚS 25/94", "Güttler Vojen"),
      row("3-52-08_1", "III.ÚS 52/08 #1", "Musil Jan"),
      row("2-10-93", "II.ÚS 10/93", "Brožová Iva"),
    ]);
    expect(stored).toEqual({ changed: 3, judges: 3, missing: [] });
    // Only the three whose row brought a zpravodaj are read again.
    expect(await readJudges()).toMatchObject({ fetched: 3 });

    expect(await judgesOfDecision(chair)).toEqual(["Vladimír Klokočka/predseda/podpis", "Vojen Güttler/clen+z/metadata"]);
    // The row's nominative is also the name the záhlaví declines.
    expect(await judgesOfDecision(bench)).toEqual(["Vladimír Kůrka/predseda/podpis", "Jan Musil/clen+z/metadata", "Jiřího Muchy/clen/zahlavi?"]);
    expect(await judgesOfDecision(none)).toEqual(["Iva Brožová/clen+z/metadata"]);
  });
});

describe("fillUsRows", () => {
  it("lists a quarter's search rows and stores them, downloading no decision", async () => {
    const hits = fixtureHits();
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      asked.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "POST") return new Response(null, { status: 302, headers: { location: "Results.aspx" } });
      if (url.endsWith("/Search.aspx")) return new Response(fixture("search-form.html"), { status: 200 });
      // One page holds the whole quarter: its banner counts the ten rows it lists.
      return new Response(RESULTS.replaceAll("z celkem 63", "z celkem 10"), { status: 200 });
    });
    const fourth = await decision(hits[3].sz, NO_NAME);
    const log: string[] = [];
    const counts = { fetched: 0, changed: 0, failed: 0 };
    const result = await fillUsRows({ db, pacer: new Pacer(0), log: (line) => log.push(line) }, ["2026Q3"], counts);

    // Three stored by the first test, one now; six rows of the page are not in the mirror.
    expect(counts).toEqual({ fetched: 10, changed: 1, failed: 0 });
    expect(result).toEqual({ judges: 1, missing: 6 });
    expect((await metaOf(fourth))?.judge).toBe(hits[3].judge);
    expect(asked.filter((line) => line.includes("GetText") || line.includes("GetAbstract"))).toEqual([]);
    expect(asked).toHaveLength(3);
    expect(log.at(-1)).toMatch(/^us: řádky 2026Q3 — 10 ve výpisu, 1 doplněno, zpravodaj nově u 1, v zrcadle chybí 6 \(/);
  });
});

describe("a retry from fetch_queue", () => {
  it("keeps the stored results row: its hit is built from stored columns and carries no zpravodaj or citation", async () => {
    const [hit] = fixtureHits();
    expect(hit.sz).toBe("1-1169-26_1");
    const { rows } = await db.query<{ id: number }>("SELECT id FROM mirror.decision WHERE source = 'us' AND source_id = $1", [hit.sz]);
    const id = Number(rows[0].id);
    const before = await metaOf(id);
    expect(before).toMatchObject({ judge: hit.judge, citation: hit.citation });

    // Every stored ÚS decision has its case number and date, and the retry's hit is built from them.
    await db.query("UPDATE mirror.decision SET case_number = 'I. ÚS 1169/26', decided_on = '2026-07-07' WHERE id = $1", [id]);
    await enqueue(db, "us", hit.sz, "decision", "HTTP 503");
    await pg.query("UPDATE mirror.fetch_queue SET next_try_at = now() - interval '1 minute' WHERE source = 'us'");
    vi.stubGlobal("fetch", async (url: string) => {
      const name = url.includes("GetAbstract") ? "us-getabstract-1-1169-26_1.html" : "us-gettext-1-1169-26_1.html";
      return new Response(readFileSync(path.join(__dirname, "fixtures", "mirror", name), "utf8"), { status: 200, headers: { "content-type": "text/html" } });
    });
    const counts = { fetched: 0, changed: 0, failed: 0 };
    expect(await retrySource({ db, pacer: new Pacer(0), log: () => undefined }, "us", 1, counts)).toBe(1);
    expect(counts).toMatchObject({ fetched: 1, changed: 1, failed: 0 });

    const body = (await db.query<{ body: string }>("SELECT body FROM mirror.decision_text WHERE decision_id = $1", [id])).rows[0].body;
    expect(body).not.toBe(NO_NAME);
    expect(await metaOf(id)).toEqual(before);
  });
});
