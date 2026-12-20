import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { searchPspMirror } from "@/src/mirror/api/psp";
import type { Db } from "@/src/mirror/db/client";
import { publishedActs, readCatalogue, unzip } from "@/src/mirror/psp/opendata";
import { rewriteActs, upsertTisky } from "@/src/mirror/psp/store";
import { MAX_UNKNOWN_ACTS, confirmActs, recomputeActs, syncPsp } from "@/src/mirror/psp/sync";
import { createMirrorTestDb } from "./helpers/mirror-db";

/**
 * Audit 2026-12, item 6 (L5a-1): 105 tisky carried a false Sbírka number
 * "7/<year>" — a bill still in the Senate (10/300) read "7/2026 Sb." in
 * psp_search and in ODok's answers, a finished one (10/83) "7/2026 Sb." before
 * its own 222/2026. The 7 is the deadline for pozměňovací návrhy in days,
 * which the open data keep in the column of the Sbírka number.
 *
 * The rows below are the Chamber's own (tisky.zip of 2026-12-20), whole for
 * tisky 10/83 and 10/300; the code lists come from the fixture ZIP.
 */

const OPENDATA = path.join(__dirname, "fixtures", "psp-opendata");

// tisky.unl: 10/83 (published as 222/2026 Sb.), 10/300 (in the Senate), 9/775 (120/2025 Sb., one clean step),
// 1/837 (a treaty of the 1st period: "934" is the number of another tisk) and 3/1127 (published in the year "0202").
const TISKY = [
  "43193|1|21|83|0|1||174||ministr dopravy|Novela z. o silničním provozu|20.01.2026|20.01.2026|||Vládní návrh zákona, kterým se mění zákon č. 361/2000 Sb., o provozu na pozemních komunikacích a o změnách některých zákonů (zákon o silničním provozu), ve znění pozdějších předpisů, a další související zákony||30|||1|2026-01-20 11:19|||",
  "43422|1|16|300|0|1||174||min. práce a soc. věcí|Novela z. - zákoník práce|08.09.2026|08.09.2026|23:59||Vládní návrh zákona, kterým se mění zákon č. 262/2006 Sb., zákoník práce, ve znění pozdějších předpisů, a některé další zákony v souvislosti s přijetím zákona o platformové práci a v souvislosti s posílením uplatňování zásady stejné odměny mužů a žen za stejnou práci nebo práci stejné hodnoty||30|||1|2026-09-08 14:21|||",
  "42871|1|21|775|0|1||173||min. práce a soc. věcí|Novela z. - zákoník práce|27.08.2024|27.08.2024|||Vládní návrh zákona, kterým se mění zákon č. 262/2006 Sb., zákoník práce, ve znění pozdějších předpisů, a některé další zákony||40|||1|2024-08-27 12:20|||",
  "2901|4|157|837|0|||165|288|Dlouhý Vladimír|Mezinárodní dohoda s Republikou Slovinsko|11.04.1994|13.04.1994|||Vládní návrh, kterým se předkládá Poslanecké sněmovně Parlamentu ČR k vyslovení souhladu Dohoda mezi Českou republikou a Republikou Slovinsko o volném obchodu podepsaná v Lublani 4. prosince 1993|a|45||/eknih/1993ps/tisky/t0837_01.htm|||||",
  "5287|4|157|1127|0||149|167|4737|Rusnok Jiří|Sml. mezi ČR a Makedonii o zamezení dvojímu zdanění|24.10.2001|31.10.2001|||Vládní návrh, kterým se předkládá Parlamentu České republiky k vyslovení souhlasu Smlouva mezi Českou republikou a Republikou Makedonie o zamezení dvojímu zdanění a zabránění daňovému úniku v oboru daní z příjmu a z majetku, podepsaná v Praze dne 21. června 2001||60|||||||",
];

// hist.unl: id_hist | id_tisk | datum | id_hlas | id_prechod | id_bod | schuze | usnes_ps | … | zaver_publik | zaver_sb_castka | zaver_sb_cislo | poznamka
const HIST_83 = [
  "210709|43193|2026-01-20 00:00||2116|||||||||||",
  "210715|43193|2026-01-20 00:00||2117|||||||||||",
  "210737|43193|2026-01-28 00:00||2011|||25|2135|||||||",
  "210990|43193|||2126|||||||||||",
  "210991|43193|2026-03-12 00:00||2013|58271|10|120||||||||",
  "211693|43193|2026-06-24 00:00||2127||24|||||||||",
  "211694|43193|2026-06-24 00:00||22|59143|24|||||||||",
  "211696|43193|2026-06-24 00:00||2029|59143|24|||||||||",
  // přechod 2031 = "změna lhůty pozmň. návrhu": the 7 is days, not a Sbírka number.
  "211697|43193|2026-06-24 00:00||2031|||219||||||7||",
  "211736|43193|2026-06-25 10:17||2030|||||||||||",
  "212092|43193|2026-09-04 00:00||2034|||||||||||",
  "212184|43193|2026-09-23 00:00||2128||31|||||||||",
  "212185|43193|2026-09-23 00:00|88548|33|59947|31|284||||||||",
  "212240|43193|2026-09-29 00:00||38|||||||||||",
  "212433|43193|2026-10-22 00:00||39|||555||||||||",
  "212457|43193|2026-10-27 00:00||49|||||||||||",
  "212506|43193|2026-11-04 00:00||2079|||||||||||",
  "212507|43193|2026-11-04 00:00||2080|||||||||||",
  // přechod 57 = "odeslán" (→ KONEC): the publication, with the day the Sbírka came out.
  "212539|43193|2026-11-09 00:00||57|||||||19.11.2026|222|222||",
];
const HIST_300 = [
  "212101|43422|2026-09-08 00:00||2116|||||||||||",
  "212102|43422|2026-09-08 00:00||2117|||||||||||",
  "212261|43422|2026-10-01 00:00||2011|||98|2145|||||||",
  "212390|43422|2026-10-16 00:00||2126||34|||||||||",
  "212411|43422|2026-10-20 00:00||2013|60036|34|343||||||||",
  "212702|43422|2026-11-26 00:00||2127||37|||||||||",
  "212703|43422|2026-11-26 00:00||22||37|||||||||",
  "212704|43422|2026-11-26 00:00||2029||37|||||||||",
  "212705|43422|2026-11-26 00:00||2031|||365||||||7||",
  "212713|43422|2026-11-27 13:03||2030|||||||||||",
  "212732|43422|2026-12-01 00:00||2034|||||||||||",
  "212839|43422|2026-12-09 00:00||2128||39|||||||||",
  "212840|43422|2026-12-09 00:00||33||39|395||||||||",
  "212845|43422|2026-12-10 00:00||38|||||||||||",
];
const HIST_OTHER = [
  "209571|42871|2025-04-25 00:00||57|||||||29.04.2025|120|120||",
  // "Zkrácená 60-ti denní lhůta" of the 1st period: 934 is a tisk, 45 the days.
  "139909|2901|1994-04-14 00:00||18320||||||328|||934|45|",
  // The year of publication mistyped in the open data.
  "147187|5287|2002-05-21 00:00||324|||348||||28.08.0202|39|88||",
];

/** Rows as a UNL table: Windows-1250, as the Chamber writes them. */
const CP1250 = new Map(Array.from({ length: 128 }, (_, i) => [new TextDecoder("windows-1250").decode(new Uint8Array([128 + i])), 128 + i]));
function unl(rows: string[]): Uint8Array {
  return new Uint8Array([...`${rows.join("\n")}\n`].map((ch) => (ch.charCodeAt(0) < 128 ? ch.charCodeAt(0) : CP1250.get(ch)!)));
}

function catalogue() {
  const files = unzip(new Uint8Array(readFileSync(path.join(OPENDATA, "tisky.zip"))));
  files.set("tisky.unl", unl(TISKY));
  files.set("hist.unl", unl([...HIST_83, ...HIST_300, ...HIST_OTHER]));
  files.set("tisky_za.unl", new Uint8Array());
  files.delete("tisk_eklep.unl");
  return readCatalogue(files);
}
const tisk = (key: string) => catalogue().tisky.find((t) => `${t.period}/${t.number}` === key)!;

describe("the Sbírka number of a tisk (audit 2026-12, L5a-1)", () => {
  it("is read only from the step that records the publication", () => {
    // Before: ["7/2026", "222/2026"].
    expect(tisk("10/83")).toMatchObject({ acts: ["222/2026"], done: true, state: "KONEC" });
    expect(tisk("9/775").acts).toEqual(["120/2025"]);
  });

  it("is none for a bill that is not finished: the 7 days of a deadline are not 7/2026 Sb.", () => {
    // Before: ["7/2026"].
    expect(tisk("10/300")).toMatchObject({ acts: [], done: false, state: "Senát" });
  });

  it("is none where the column holds another tisk's number or the year of publication is a slip", () => {
    // Before: ["934/1994"] and ["88/0202"].
    expect(tisk("1/837").acts).toEqual([]);
    expect(tisk("3/1127").acts).toEqual([]);
  });

  it("takes the year from the day the Sbírka came out, each number once", () => {
    const row = (publik: string, cislo: string, datum = "1900-01-01 00:00") => ["1", "1", datum, "", "57", "", "", "", "", "", "", publik, "1", cislo, "", ""];
    // A treaty voted in 1998 and published in 2000; the 1st period's steps are all dated 1900-01-01.
    expect(publishedActs([row("11.04.2000", "30", "1998-03-25 00:00"), row("29.06.1994", "136"), row("29.06.1994", "136")])).toEqual(["30/2000", "136/1994"]);
    expect(publishedActs([row("", "7", "2026-06-24 00:00"), row("19.11.2026", "NULL"), row("19.11.2026", "0")])).toEqual([]);
  });
});

describe("the stored numbers", () => {
  let db: Db;
  let close: () => Promise<void>;
  const acts = async (period: number, number: number) =>
    (await db.query<{ acts: string[] }>("SELECT acts FROM mirror.psp_tisk WHERE period = $1 AND number = $2", [period, number])).rows[0]?.acts;
  const due = async () => Number((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM mirror.psp_tisk WHERE crawled_as IS DISTINCT FROM mark")).rows[0].n);
  const never = async (url: string): Promise<never> => {
    throw new Error(`asked ${url}`);
  };

  beforeAll(async () => {
    ({ db, close } = await createMirrorTestDb());
  }, 60_000);
  afterAll(async () => {
    await close();
  });

  it("psp_search names no Sbírka number at an unfinished bill, and act: 7/2026 finds no tisk", async () => {
    await upsertTisky(db, catalogue().tisky);
    expect((await searchPspMirror(db, { act: "7/2026", period: 10, needed: 20 })).total).toBe(0);
    const senate = await searchPspMirror(db, { period: 10, number: 300, needed: 5 });
    expect(senate.hits[0].cells).toEqual(["Vládní návrh zákona", "Senát"]);
    const published = await searchPspMirror(db, { period: 10, number: 83, needed: 5 });
    expect(published.hits[0].cells).toEqual(["Vládní návrh zákona", "222/2026 Sb."]);
    expect((await searchPspMirror(db, { act: "222/2026", period: 10, needed: 20 })).hits.map((h) => h.number)).toEqual([83]);
  });

  it("rewriteActs corrects the numbers stored under the old reading, the rest of the row untouched", async () => {
    // As the mirror holds them today (mirror.psp_tisk, 2026-12-20), their pages fetched.
    await db.query("UPDATE mirror.psp_tisk SET crawled_as = mark, crawled_at = now()");
    await db.query("UPDATE mirror.psp_tisk SET acts = '{7/2026,222/2026}' WHERE period = 10 AND number = 83");
    await db.query("UPDATE mirror.psp_tisk SET acts = '{7/2026}' WHERE period = 10 AND number = 300");
    const tisky = catalogue().tisky;

    const listed = await rewriteActs(db, tisky, true);
    expect(listed.map((c) => [`${c.period}/${c.number}`, c.before, c.after])).toEqual([
      ["10/83", ["7/2026", "222/2026"], ["222/2026"]],
      ["10/300", ["7/2026"], []],
    ]);
    // A dry run writes nothing.
    expect(await acts(10, 300)).toEqual(["7/2026"]);

    expect(await rewriteActs(db, tisky)).toHaveLength(2);
    expect(await acts(10, 83)).toEqual(["222/2026"]);
    expect(await acts(10, 300)).toEqual([]);
    expect(await acts(9, 775)).toEqual(["120/2025"]);
    // No tisk is made due: its pages are not fetched again.
    expect(await due()).toBe(0);
    // Idempotent.
    expect(await rewriteActs(db, tisky)).toEqual([]);
  });

  it("mirror psp acts and the nightly sync rewrite them from the stored tisky.zip, psp.cz unasked", async () => {
    await db.query("DELETE FROM mirror.psp_tisk");
    await syncPsp(db, { dir: OPENDATA, offlineCatalogue: true, fetch: never, limit: 0 });
    await db.query("UPDATE mirror.psp_tisk SET crawled_as = mark, crawled_at = now()");
    const spoil = async () => {
      await db.query("UPDATE mirror.psp_tisk SET acts = '{7/2026}' WHERE period = 10 AND number = 50");
      await db.query("UPDATE mirror.psp_tisk SET acts = '{7/2012,89/2012}' WHERE period = 6 AND number = 362");
    };

    await spoil();
    expect(await recomputeActs(db, { dir: OPENDATA, dryRun: true })).toHaveLength(2);
    expect(await acts(10, 50)).toEqual(["7/2026"]);
    expect((await recomputeActs(db, { dir: OPENDATA })).map((c) => `${c.period}/${c.number}`)).toEqual(["10/50", "6/362"]);
    expect(await acts(10, 50)).toEqual([]);
    expect(await acts(6, 362)).toEqual(["89/2012"]);
    expect(await recomputeActs(db, { dir: OPENDATA })).toEqual([]);

    // The same through sync: the rows of the open data did not change (the marks stand), the numbers are still put right.
    await spoil();
    const lines: string[] = [];
    await syncPsp(db, { dir: OPENDATA, offlineCatalogue: true, fetch: never, limit: 0, log: (line) => lines.push(line) });
    expect(await acts(10, 50)).toEqual([]);
    expect(await acts(6, 362)).toEqual(["89/2012"]);
    expect(lines.join("\n")).toContain("čísla Sbírky přepsána u 2 tisků");
    expect(await due()).toBe(0);
  });

  // Last: from here on e-Sbírka's copy holds acts, and the numbers are checked against it.
  it("a number is kept only when e-Sbírka's copy has an act under it — when there is a copy", async () => {
    const tisky = catalogue().tisky.map((t) => (t.number === 775 ? { ...t, acts: ["120/2025", "999/2025"] } : t));
    const of = (rows: typeof tisky, number: number) => rows.find((t) => t.number === number)!.acts;
    // No copy of e-Sbírka in this mirror: the numbers stand as read.
    expect(of(await confirmActs(db, tisky), 775)).toEqual(["120/2025", "999/2025"]);

    const insert = (id: string, title: string) => {
      const [collection, year, number] = id.split("/");
      return db.query("INSERT INTO mirror.esb_act (id, collection, year, number, citation, title) VALUES ($1, $2, $3, $4, $5, $6)", [id, collection, Number(year), number, `${number}/${year} Sb.`, title]);
    };
    await insert("sb/2026/222", "Zákon, kterým se mění zákon č. 361/2000 Sb.");
    // A treaty's number is one of the Sbírka mezinárodních smluv: either Sbírka confirms it.
    await insert("sm/2025/120", "Sdělení Ministerstva zahraničních věcí");
    const lines: string[] = [];
    const checked = await confirmActs(db, tisky, (line) => lines.push(line));
    expect(of(checked, 83)).toEqual(["222/2026"]);
    expect(of(checked, 775)).toEqual(["120/2025"]);
    expect(lines).toEqual(["psp: tisk 775 (9. období): 999/2025 není v e-Sbírce, číslo se neuvádí"]);

    // A copy that knows hardly any of the numbers is not whole: nothing is left out on its word.
    const many = tisky.map((t) => (t.number === 300 ? { ...t, acts: Array.from({ length: MAX_UNKNOWN_ACTS + 1 }, (_, i) => `${900 + i}/2026`) } : t));
    const unchecked = await confirmActs(db, many, (line) => lines.push(line));
    expect(of(unchecked, 300)).toHaveLength(MAX_UNKNOWN_ACTS + 1);
    expect(of(unchecked, 775)).toEqual(["120/2025", "999/2025"]);
    expect(lines.at(-1)).toContain("kopie není úplná");
  });
});
