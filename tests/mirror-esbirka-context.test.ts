import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import {
  amendsOnly,
  changedParts,
  chooseSubtrees,
  confirmedLink,
  designationOf,
  esbirkaContext,
  esbirkaOverview,
  sectionHistory,
  type ContextPart,
  type SectionContext,
  type Wording,
} from "@/src/mirror/api/esbirka-context";
import { createMirrorApi } from "@/src/mirror/api/server";
import { contextLines } from "@/src/mcp/tools/esbirka-context";
import type { Db } from "@/src/mirror/db/client";
import { syncEsbirka } from "@/src/mirror/esbirka/sync";
import { createMirrorTestDb } from "./helpers/mirror-db";

/**
 * What stands around a § in time (src/mirror/api/esbirka-context.ts), on the
 * real schema: the fixture dumps of tests/mirror-esbirka.test.ts synced, and
 * around the one loaded wording of vyhláška č. 503/2020 Sb. (2026-01-01) the
 * rows a history needs, written into the same tables:
 *
 *   2020-12-07   the first wording — with a § 43a, another § 44 odst. 2 and another § 2
 *   2021-01-01   § 2 as today (no amending act linked)
 *   2023-07-01   § 43a gone, § 44 odst. 2 reworded — zákon č. 100/2023 Sb. and vyhláška č. 150/2023 Sb.
 *   2026-01-01   the fixture's own wording — vyhláška č. 286/2025 Sb. (the fixture's own link)
 *   2027-07-01   not in force yet: § 44 odst. 1 reworded, § 42 rewritten at length, § 45 gone, § 44a new —
 *                zákon č. 400/2026 Sb., and a link from zákon č. 7/2019 Sb. that its dates contradict
 *
 * Then the two routes, and the answers of esbirka_get_text and
 * esbirka_get_act over them — each new line where it must stand, and where
 * it must not.
 */

const FIXTURES = path.join(__dirname, "fixtures", "esbirka-dump");
const TOKEN = "t".repeat(40);
const TODAY = "2026-12-17";
/** The fixture's loaded wording of 503/2020 Sb. */
const BASE = 2055669;
const HLAVA_4 = "dokument/norma/cast_2/hlava_4";
const LONG = `Znalecký posudek zachycuje postup znalce. ${"Další věta nového znění. ".repeat(30)}`.trim();

let pg: PGlite;
let db: Db;
let close: () => Promise<void>;
let app: ReturnType<typeof createMirrorApi>;

async function act(id: string, title: string, subtype: string, meta: Record<string, unknown> = {}, repealedBy: string | null = null): Promise<void> {
  const [collection, year, number] = id.split("/");
  await pg.query(
    `INSERT INTO mirror.esb_act (id, collection, year, number, citation, title, meta, repealed_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, collection, Number(year), number, `${number}/${year} Sb.`, title, JSON.stringify({ subtype, ...meta }), repealedBy],
  );
}

async function version(id: number, actId: string, key: string, from: string, to: string | null, subtype: string, announced: string, effective: string): Promise<void> {
  await pg.query(
    `INSERT INTO mirror.esb_version (id, act_id, key, effective_from, effective_to, subtype, kind, state, announced_at, act_effective_from, loaded_as)
     VALUES ($1, $2, $3, $4, $5, $6, 'KONSOL', 'PUBLIKOV', $7, $8, 'test')`,
    [id, actId, key, from, to, subtype, `${announced}T00:00:00Z`, effective],
  );
}

async function fragment(id: number, kind: string, xhtml: string | null): Promise<number> {
  await pg.query(`INSERT INTO mirror.esb_fragment (id, act_id, kind, xhtml) VALUES ($1, 'sb/2020/503', $2, $3)`, [id, kind, xhtml]);
  return id;
}

async function node(versionId: number, ord: string, nodePath: string, cite: string | null, fragmentId: number): Promise<void> {
  await pg.query(`INSERT INTO mirror.esb_node (version_id, ord, fragment_id, path, cite, depth) VALUES ($1, decode($2, 'hex'), $3, $4, $5, $6)`, [
    versionId,
    ord,
    fragmentId,
    nodePath,
    cite,
    nodePath.split("/").length - 1,
  ]);
}

/** The wording `to` gets the nodes of `from`: the same fragments, as e-Sbírka shares them between wordings. */
async function copyWording(from: number, to: number): Promise<void> {
  await pg.query(`INSERT INTO mirror.esb_node (version_id, ord, fragment_id, path, cite, depth) SELECT $2, ord, fragment_id, path, cite, depth FROM mirror.esb_node WHERE version_id = $1`, [from, to]);
}

async function reword(versionId: number, nodePath: string, fragmentId: number): Promise<void> {
  await pg.query(`UPDATE mirror.esb_node SET fragment_id = $3 WHERE version_id = $1 AND path = $2`, [versionId, nodePath, fragmentId]);
}

async function drop(versionId: number, nodePath: string): Promise<void> {
  await pg.query(`DELETE FROM mirror.esb_node WHERE version_id = $1 AND (path = $2 OR path LIKE $2 || '/%')`, [versionId, nodePath]);
}

/** A § with one paragraph, at `ord` (between its neighbours' keys). */
async function section(versionId: number, ord: string, label: string, fragmentBase: number, text: string): Promise<void> {
  await pg.query(`INSERT INTO mirror.esb_fragment (id, act_id, kind, xhtml) VALUES ($1, 'sb/2020/503', 'Paragraf', $2), ($3, 'sb/2020/503', 'Odstavec_Dc', $4) ON CONFLICT (id) DO NOTHING`, [
    fragmentBase,
    `<var>§ ${label}</var>`,
    fragmentBase + 1,
    text,
  ]);
  await node(versionId, ord, `${HLAVA_4}/par_${label}`, `§ ${label}`, fragmentBase);
  await node(versionId, `${ord}60`, `${HLAVA_4}/par_${label}/frag_${fragmentBase + 1}`, null, fragmentBase + 1);
}

/** The stored text of every version is whole: as many nodes as e-Sbírka lists. */
async function settle(actId: string): Promise<void> {
  await pg.query(
    `UPDATE mirror.esb_version v SET nodes = c.n, nodes_expected = c.n
     FROM (SELECT v2.id, (SELECT count(*)::int FROM mirror.esb_node n WHERE n.version_id = v2.id) AS n FROM mirror.esb_version v2 WHERE v2.act_id = $1) c
     WHERE v.id = c.id AND v.key <> '0000-00-00'`,
    [actId],
  );
}

async function link(versionId: number, type: string, toAct: string, toKey = "0000-00-00"): Promise<void> {
  await pg.query(`INSERT INTO mirror.esb_link (version_id, type, to_act, to_key) VALUES ($1, $2, $3, $4)`, [versionId, type, toAct, toKey]);
}

/** An amending act in articles; `transitional` are those e-Sbírka marks as holding its transitional provisions. */
async function articles(versionId: number, fragmentBase: number, labels: string[], transitional: string[]): Promise<void> {
  let ord = 0x6a;
  let id = fragmentBase;
  await node(versionId, "68", "dokument/novela", null, await fragment(id++, "Virtual_Norma", null));
  for (const label of labels) {
    const at = `dokument/novela/cl_${labels.indexOf(label) + 1}`;
    const key = `68${(ord++).toString(16)}`;
    await node(versionId, key, at, `Čl. ${label}`, await fragment(id++, "Clanek", `<var>Čl. ${label}</var>`));
    if (transitional.includes(label)) await node(versionId, `${key}40`, `${at}/frag_${id}`, null, await fragment(id++, "Block_Prechodne_Ustanoveni_Nov", "Přechodné ustanovení"));
    await node(versionId, `${key}60`, `${at}/odst_1`, `Čl. ${label} odst. 1`, await fragment(id++, "Odstavec_Dc", `<var>1.</var> Text článku ${label}.`));
  }
}

beforeAll(async () => {
  ({ pg, db, close } = await createMirrorTestDb());
  await syncEsbirka(db, { dir: FIXTURES, offline: true });

  // ── 503/2020 Sb.: the wordings around the loaded one ──
  await pg.query(`UPDATE mirror.esb_version SET effective_to = '2023-06-30' WHERE id = 2055671`);
  await pg.query(`UPDATE mirror.esb_version SET effective_to = '2027-06-30' WHERE id = $1`, [BASE]);
  await version(9000001, "sb/2020/503", "2023-07-01", "2023-07-01", "2025-12-31", "VYHLASKA", "2020-12-07", "2021-01-01");
  await version(9000002, "sb/2020/503", "2027-07-01", "2027-07-01", null, "VYHLASKA", "2020-12-07", "2021-01-01");
  for (const id of [152379, 2055671, 9000001, 9000002]) await copyWording(BASE, id);
  const odst2A = await fragment(9500001, "Odstavec_Dc", "<var>(2)</var> Konzultanta znalec označí v úvodu posudku.");
  const odst2B = await fragment(9500002, "Odstavec_Dc", "<var>(2)</var> Konzultanta znalec označí v závěru posudku.");
  const lead2 = await fragment(9500003, "Odstavec_Dc", "Formulář žádosti obsahuje");
  for (const id of [152379, 2055671]) {
    await reword(id, `${HLAVA_4}/par_44/odst_2`, odst2A);
    await section(id, "6b6398", "43a", 9500010, "Znalecký posudek se podává v listinné podobě.");
  }
  await reword(152379, "dokument/norma/cast_2/hlava_1/par_2/frag_9411391", lead2);
  await reword(9000001, `${HLAVA_4}/par_44/odst_2`, odst2B);
  await reword(9000002, `${HLAVA_4}/par_44/odst_1`, await fragment(9500004, "Odstavec_Dc", "<var>(1)</var> Ve znaleckém posudku se uvede každá osoba, která se na něm podílela."));
  await reword(9000002, `${HLAVA_4}/par_42/frag_9411843`, await fragment(9500005, "Odstavec_Dc", LONG));
  await drop(9000002, `${HLAVA_4}/par_45`);
  await section(9000002, "6b639e", "44a", 9500020, "Konzultant podepisuje tu část posudku, kterou zpracoval.");
  await settle("sb/2020/503");

  // ── the acts that made those wordings ──
  await act("sb/2023/100", "Zákon, kterým se mění některé zákony v oblasti znalecké činnosti", "ZAKON");
  await version(9100000, "sb/2023/100", "0000-00-00", "2023-03-01", null, "ZAKON", "2023-03-01", "2023-07-01");
  await version(9100001, "sb/2023/100", "2023-07-01", "2023-07-01", null, "ZAKON", "2023-03-01", "2023-07-01");
  await articles(9100000, 9600000, ["I", "II", "III", "IV", "V"], ["II", "V"]);
  await copyWording(9100000, 9100001);
  await settle("sb/2023/100");
  await link(9100000, "NOVELA_ZNENI", "sb/2020/503", "2023-07-01");
  await link(9100000, "PRECHODNA", "sb/2020/503");
  await link(9100000, "PRECHODNA", "sb/2019/254");
  // Only as promulgated: borne out by its effectiveness, not by a wording of its own. No mark of where its transitional provisions are.
  await act("sb/2023/150", "Vyhláška, kterou se mění vyhláška č. 503/2020 Sb., o výkonu znalecké činnosti", "VYHLASKA");
  await version(9100010, "sb/2023/150", "0000-00-00", "2023-06-01", null, "VYHLASKA", "2023-06-01", "2023-07-01");
  await articles(9100010, 9600100, ["I", "II"], []);
  await pg.query(`UPDATE mirror.esb_version SET nodes = 5, nodes_expected = 5 WHERE id = 9100010`);
  await link(9100010, "NOVELA_ZNENI", "sb/2020/503", "2023-07-01");
  await link(9100010, "PRECHODNA", "sb/2020/503");
  // One article of transitional provisions, to one act: the article can be named.
  await act("sb/2026/400", "Zákon, kterým se mění zákon o znalcích", "ZAKON");
  await version(9100020, "sb/2026/400", "0000-00-00", "2026-11-02", null, "ZAKON", "2026-11-02", "2027-07-01");
  await version(9100021, "sb/2026/400", "2027-07-01", "2027-07-01", null, "ZAKON", "2026-11-02", "2027-07-01");
  await articles(9100020, 9600200, ["I", "II", "III"], ["II"]);
  await link(9100020, "NOVELA_ZNENI", "sb/2020/503", "2027-07-01");
  await link(9100020, "PRECHODNA", "sb/2020/503");
  // e-Sbírka's noise (audit A-1): an act of 2019 linked to the wording of 2027, with no wording of its own that day.
  await act("sb/2019/7", "Zákon, kterým se mění některé zákony", "ZAKON");
  await version(9100030, "sb/2019/7", "0000-00-00", "2019-01-10", null, "ZAKON", "2019-01-10", "2019-02-01");
  await link(9100030, "NOVELA_ZNENI", "sb/2020/503", "2027-07-01");

  // ── regulations that carry 503/2020 Sb. out (it is a decree itself; the links are what is tested) ──
  await act("sb/2021/11", "Vyhláška o znalečném", "VYHLASKA");
  await version(9100040, "sb/2021/11", "0000-00-00", "2021-01-15", null, "VYHLASKA", "2021-01-15", "2021-02-01");
  await act("sb/2022/22", "Vyhláška, kterou se mění vyhláška č. 11/2021 Sb., o znalečném", "VYHLASKA", { repealedOn: "2027-01-01" }, "400/2026 Sb.");
  await version(9100050, "sb/2022/22", "0000-00-00", "2022-01-15", null, "VYHLASKA", "2022-01-15", "2022-02-01");
  // Repealed — the day stands with its version only, as for a few acts of the Sbírka.
  await act("sb/2021/5", "Nařízení vlády o odměnách znalců", "NARIZENI", {}, "100/2023 Sb.");
  await version(9100060, "sb/2021/5", "0000-00-00", "2021-01-05", null, "NARIZENI", "2021-01-05", "2021-02-01");
  await pg.query(`UPDATE mirror.esb_version SET act_repealed_on = '2024-01-01' WHERE id = 9100060`);
  for (const id of [9100040, 9100050, 9100060]) await link(id, "PROVADEC", "sb/2020/503");

  // ── an act with more wordings than esbirka_get_act lists: one a year since 1990, the first made by 50/1989 Sb. ──
  await act("sb/1989/40", "Zákon o lesích", "ZAKON");
  await version(9200000, "sb/1989/40", "0000-00-00", "1989-06-01", null, "ZAKON", "1989-06-01", "1989-07-01");
  for (let i = 0; i < 34; i++) await version(9200001 + i, "sb/1989/40", `${1990 + i}-01-01`, `${1990 + i}-01-01`, i === 33 ? null : `${1990 + i}-12-31`, "ZAKON", "1989-06-01", "1989-07-01");
  await act("sb/1989/50", "Zákon, kterým se mění zákon o lesích", "ZAKON");
  await version(9200100, "sb/1989/50", "0000-00-00", "1989-12-01", null, "ZAKON", "1989-12-01", "1990-01-01");
  await link(9200100, "NOVELA_ZNENI", "sb/1989/40", "1990-01-01");

  app = createMirrorApi({ db, token: TOKEN });
}, 120_000);
afterAll(async () => {
  await close();
});

const context = (sections: string[], date: string | null = null, actId = "sb/2020/503") => esbirkaContext(db, actId, date, sections, TODAY);
const sectionOf = async (segment: string, date: string | null = null): Promise<SectionContext> => {
  const found = (await context([segment], date))?.sections.find((s) => s.segment === segment);
  if (!found) throw new Error(`no context of ${segment}`);
  return found;
};

describe("pure rules", () => {
  it("bears a link out by the amending act's own wording of that day, or its effectiveness — never before the act existed", () => {
    // 120/2025 Sb. → the Labour Code's wording of 2025-06-01: a wording of its own that day.
    expect(confirmedLink({ wordingFrom: "2025-06-01", promulgated: "2025-04-25", effective: "2025-06-01", ownWording: true })).toBe(true);
    // 144/2024 Sb.: held only as promulgated, effective the day the wording starts.
    expect(confirmedLink({ wordingFrom: "2024-07-01", promulgated: "2024-06-05", effective: "2024-07-01", ownWording: false })).toBe(true);
    // 317/2025 Sb. → 2030: five years on, and real — the gap alone decides nothing.
    expect(confirmedLink({ wordingFrom: "2030-01-10", promulgated: "2025-08-29", effective: "2026-07-10", ownWording: true })).toBe(true);
    // 585/2006 Sb. → the Labour Code's wording of 2027-01-01: no wording of its own that day.
    expect(confirmedLink({ wordingFrom: "2027-01-01", promulgated: "2006-12-27", effective: "2007-01-01", ownWording: false })).toBe(false);
    // 88/2023 Sb. → a wording of 2001: before the act existed.
    expect(confirmedLink({ wordingFrom: "2001-01-01", promulgated: "2023-04-06", effective: "2023-07-01", ownWording: true })).toBe(false);
    // Retroactive effectiveness (183/2022 Sb.): the earlier of promulgation and effectiveness counts.
    expect(confirmedLink({ wordingFrom: "2022-06-01", promulgated: "2022-06-30", effective: "2022-06-01", ownWording: true })).toBe(true);
    expect(confirmedLink({ wordingFrom: null, promulgated: "2022-06-30", effective: "2022-06-01", ownWording: true })).toBe(false);
    expect(confirmedLink({ wordingFrom: "2022-06-01", promulgated: null, effective: null, ownWording: true })).toBe(false);
  });

  it("reads a designation only where it is one esbirka_get_text takes", () => {
    expect(designationOf("<var>Čl. II</var>")).toBe("čl. II");
    expect(designationOf("ČL. XIV")).toBe("čl. XIV");
    expect(designationOf("<var>§ 12a</var>")).toBe("§ 12a");
    expect(designationOf("<var>ČÁST PRVNÍ</var>")).toBeNull();
    expect(designationOf("Přechodná ustanovení")).toBeNull();
    expect(designationOf(null)).toBeNull();
  });

  it("follows a § through the wordings by its text", () => {
    const timeline: Wording[] = ["2020-01-01", "2021-01-01", "2022-01-01", "2023-01-01", "2024-01-01"].map((from, i, all) => ({
      key: from,
      from,
      to: all[i + 1] ? `${Number(all[i + 1].slice(0, 4)) - 1}-12-31` : null,
    }));
    // Read in the middle: the same since the second wording, changed once before and once after.
    const read = sectionHistory(timeline, ["a", "b", "b", "c", "c"], 2, 4);
    expect(read.since).toMatchObject({ key: "2021-01-01", first: false, inserted: false });
    expect(read.earlier).toEqual([]);
    expect(read.after).toEqual([{ from: "2023-01-01", key: "2023-01-01", kind: "changed" }]);
    expect(read.today).toBe("differs");
    // Never changed: since the first wording, and nothing is said against today when today's wording is the one read.
    const still = sectionHistory(timeline, ["a", "a", "a", "a", "a"], 4, 4);
    expect(still.since).toMatchObject({ key: "2020-01-01", first: true, inserted: false });
    expect(still.today).toBeUndefined();
    expect(still.after).toEqual([]);
    // Came later, left, came back: an insertion is not a change of text, and a § that is not read has only its runs.
    const back = sectionHistory(timeline, [null, "a", null, "a", "a"], 4, 4);
    expect(back.since).toMatchObject({ key: "2023-01-01", inserted: true });
    expect(back.earlier).toEqual([
      { from: "2021-01-01", key: "2021-01-01", kind: "inserted" },
      { from: "2022-01-01", key: "2022-01-01", kind: "removed" },
    ]);
    const gone = sectionHistory(timeline, [null, "a", null, "a", "a"], 2, 4);
    expect(gone.since).toBeUndefined();
    expect(gone.runs).toEqual([
      { from: "2021-01-01", to: "2021-12-31", lastKey: "2021-01-01" },
      { from: "2023-01-01", to: null, lastKey: "2024-01-01" },
    ]);
    expect(sectionHistory(timeline, [null, null, null, null, null], 2, 4).runs).toEqual([]);
    // No wording in force today (a repealed act): nothing is said against today.
    expect(sectionHistory(timeline, ["a", "a", "b", "b", "b"], 1, -1).today).toBeUndefined();
    expect(sectionHistory(timeline, ["a", "a", "b", "b", null], 1, 4).today).toBe("gone");
    expect(sectionHistory(timeline, ["a", "a", "b", "b", "a"], 1, 4).today).toBe("same");
  });

  it("shows of a change the fragments that read otherwise, and names what is no longer there", () => {
    const part = (cite: string, xhtml: string): ContextPart => ({ cite, kind: "Pismeno_Lb", xhtml });
    const before = [part("§ 1 písm. a)", "<var>a)</var> první,"), part("§ 1 písm. b)", "<var>b)</var> druhé,"), part("§ 1 písm. c)", "<var>c)</var> třetí.")];
    const after = [part("§ 1 písm. a)", "<var>a)</var>  první,"), part("§ 1 písm. b)", "<var>b)</var> druhé s výjimkou třetího.")];
    const change = changedParts(before, after);
    expect(change?.parts).toEqual([after[1]]);
    expect(change?.dropped).toEqual(["§ 1 písm. c)"]);
    expect(change?.chars).toBe("b) druhé s výjimkou třetího.".length);
    // The same fragments in another order: no part to show.
    expect(changedParts(before, [before[1], before[0], before[2]])).toBeNull();
    // Every fragment the later wording lacks is accounted for: under a dropped designation, or reworded under its own.
    expect(change?.whole).toBe(true);
  });

  it("does not call the shown parts the whole change when a fragment without a designation of its own is struck", () => {
    const part = (cite: string, xhtml: string): ContextPart => ({ cite, kind: "Odstavec_Dc", xhtml });
    // § 1 odst. 1 has a closing sentence under the paragraph's designation; the amendment strikes it and rewords odst. 2.
    const before = [part("§ 1 odst. 1", "<var>(1)</var> Úvod."), part("§ 1 odst. 1", "Závěrečná věta odstavce."), part("§ 1 odst. 2", "<var>(2)</var> Druhý.")];
    const after = [part("§ 1 odst. 1", "<var>(1)</var> Úvod."), part("§ 1 odst. 2", "<var>(2)</var> Druhý, nově.")];
    const struck = changedParts(before, after);
    // "The rest stays as below" would be false: the closing sentence is gone, and nothing shown says so.
    expect(struck).toMatchObject({ parts: [after[1]], dropped: [], whole: false });
    // Reworded under the same designation, one for one: the shown part is the whole change.
    expect(changedParts(before, [before[0], part("§ 1 odst. 1", "Jiná závěrečná věta."), before[2]])?.whole).toBe(true);
    // Two fragments of a designation gone and one new under it: one of them is struck without a word.
    expect(changedParts(before, [part("§ 1 odst. 1", "<var>(1)</var> Vše jinak."), before[2]])?.whole).toBe(false);
  });

  it("does not follow a § that a wording has twice in one part of the act", () => {
    const timeline: Wording[] = [
      { key: "2020-01-01", from: "2020-01-01", to: "2020-12-31" },
      { key: "2021-01-01", from: "2021-01-01", to: null },
    ];
    const tree = (root: string, part: string) => ({ root, part, nodes: [] });
    // The act's § 5 and § 5 of a text an annex quotes: the one in the part where the wording read has it first.
    const annex = new Map([
      ["2020-01-01", [tree("6a", "norma"), tree("85", "prilohy")]],
      ["2021-01-01", [tree("6b", "norma"), tree("86", "prilohy")]],
    ]);
    expect(chooseSubtrees(timeline, annex, "2021-01-01")?.get("2020-01-01")?.root).toBe("6a");
    const twice = new Map([
      ["2020-01-01", [tree("6a", "norma"), tree("6c", "norma")]],
      ["2021-01-01", [tree("6b", "norma")]],
    ]);
    expect(chooseSubtrees(timeline, twice, "2021-01-01")).toBeNull();
    expect(chooseSubtrees(timeline, new Map(), "2021-01-01")?.size).toBe(0);
  });

  it("follows the one § of a designation through the parts e-Sbírka files it under, and no § it cannot tell from another", () => {
    const timeline: Wording[] = [
      { key: "2020-01-01", from: "2020-01-01", to: "2020-12-31" },
      { key: "2021-01-01", from: "2021-01-01", to: null },
    ];
    const tree = (root: string, part: string) => ({ root, part, nodes: [] });
    // 372/2020 Sb. § 3, 64/2023 Sb. § 11: the same § under "novela" in one wording and under "norma" in the next.
    // Each wording has one § of that number — it is the same §, not one that left the act and another that came.
    const refiled = new Map([
      ["2020-01-01", [tree("70", "novela")]],
      ["2021-01-01", [tree("6a", "norma")]],
    ]);
    const chosen = chooseSubtrees(timeline, refiled, "2021-01-01");
    expect(chosen?.get("2020-01-01")?.root).toBe("70");
    expect(chosen?.get("2021-01-01")?.root).toBe("6a");
    // Two in the wording read, and the other wording has its only one in the other part: which of the two it is, is not known.
    const unclear = new Map([
      ["2020-01-01", [tree("86", "prilohy")]],
      ["2021-01-01", [tree("6a", "norma"), tree("87", "prilohy")]],
    ]);
    expect(chooseSubtrees(timeline, unclear, "2021-01-01")).toBeNull();
    // A wording without the § at all stays a wording without it.
    const absent = new Map([["2021-01-01", [tree("6a", "norma"), tree("87", "prilohy")]]]);
    expect(chooseSubtrees(timeline, absent, "2021-01-01")?.has("2020-01-01")).toBe(false);
  });

  it("tells a regulation that only amends another by the first clause of its title", () => {
    expect(amendsOnly("Nařízení vlády, kterým se mění nařízení vlády č. 351/2013 Sb.")).toBe(true);
    expect(amendsOnly("Vyhláška, kterou se zrušuje vyhláška č. 1/2000 Sb.")).toBe(true);
    expect(amendsOnly("Vyhláška o změně vyhlášky o znalečném")).toBe(true);
    expect(amendsOnly("Nařízení vlády, kterým se určuje výše úroků z prodlení a nákladů spojených s uplatněním pohledávky")).toBe(false);
    expect(amendsOnly("Vyhláška, kterou se provádí zákon o znalcích a kterou se mění vyhláška č. 1/2000 Sb.")).toBe(false);
    expect(amendsOnly("Vyhláška o výkonu znalecké činnosti")).toBe(false);
  });
});

describe("esbirkaContext on the stored wordings", () => {
  it("says since which wording a § reads as it does, the earlier changes and the act that made the wording", async () => {
    const all = await context(["par_44"]);
    expect(all).toMatchObject({
      act: { id: "sb/2020/503", citation: "503/2020 Sb." },
      today: TODAY,
      version: { key: "2026-01-01", from: "2026-01-01", to: "2027-06-30" },
      wordings: { count: 5, firstFrom: "2020-12-07", lastFrom: "2027-07-01" },
    });
    const section = all!.sections[0];
    expect(section.since).toMatchObject({ key: "2026-01-01", from: "2026-01-01", first: false, inserted: false });
    expect(section.earlier).toEqual([{ from: "2023-07-01", key: "2023-07-01", kind: "changed" }]);
    // One act alone, by the fixture's own link — and it carries no transitional provisions to this act.
    expect(section.origin).toEqual({ acts: [{ id: "sb/2025/286", citation: "286/2025 Sb.", subtype: "VYHLASKA" }], doubtful: 0 });
    expect(section.parts?.map((part) => part.cite)).toEqual(["§ 44", "§ 44 odst. 1", "§ 44 odst. 2"]);
    expect(section.today).toBeUndefined();
  });

  it("sends a short change of a wording to come, with the act that made it and the link its dates contradict counted", async () => {
    const section = await sectionOf("par_44");
    expect(section.after).toEqual([{ from: "2027-07-01", key: "2027-07-01", kind: "changed" }]);
    expect(section.nextParts).toEqual([{ cite: "§ 44 odst. 1", kind: "Odstavec_Dc", xhtml: "<var>(1)</var> Ve znaleckém posudku se uvede každá osoba, která se na něm podílela." }]);
    expect(section.nextDropped).toEqual([]);
    expect(section.nextOrigin).toEqual({
      acts: [{ id: "sb/2026/400", citation: "400/2026 Sb.", subtype: "ZAKON", transitional: { articles: ["čl. II"], exact: true } }],
      doubtful: 1,
    });
  });

  it("leaves a long change to a second read, and says of a § that goes that it goes", async () => {
    const long = await sectionOf("par_42");
    expect(long.after).toEqual([{ from: "2027-07-01", key: "2027-07-01", kind: "changed" }]);
    expect(long.nextParts).toBeUndefined();
    const going = await sectionOf("par_45");
    expect(going.after).toEqual([{ from: "2027-07-01", key: "2027-07-01", kind: "removed" }]);
    expect(going.nextParts).toBeUndefined();
  });

  it("knows a § no wording changed, and one changed by a wording no act is linked to", async () => {
    const never = await sectionOf("par_1");
    expect(never.since).toMatchObject({ key: "2020-12-07", first: true });
    expect(never.origin).toBeUndefined();
    expect(never.earlier).toEqual([]);
    expect(never.after).toEqual([]);
    const unlinked = await sectionOf("par_2");
    expect(unlinked.since).toMatchObject({ key: "2021-01-01", first: false });
    expect(unlinked.origin).toBeUndefined();
  });

  it("names every act of a wording several made, and where each keeps its transitional provisions as far as e-Sbírka marks it", async () => {
    const section = await sectionOf("par_44", "2024-05-05");
    expect(section.since).toMatchObject({ key: "2023-07-01" });
    expect(section.origin).toEqual({
      acts: [
        { id: "sb/2023/100", citation: "100/2023 Sb.", subtype: "ZAKON", transitional: { articles: ["čl. II", "čl. V"], exact: false } },
        { id: "sb/2023/150", citation: "150/2023 Sb.", subtype: "VYHLASKA", transitional: { articles: [], exact: false } },
      ],
      doubtful: 0,
    });
    expect(section.today).toBe("differs");
    expect(section.after?.map((change) => change.from)).toEqual(["2026-01-01", "2027-07-01"]);
    // The text of a change is sent only for a wording not in force yet.
    expect(section.nextParts).toBeUndefined();
    expect((await sectionOf("par_1", "2024-05-05")).today).toBe("same");
  });

  it("finds a § the wording read does not have: where it was, where it comes, or nowhere", async () => {
    const was = await sectionOf("par_43a");
    expect(was.parts).toBeNull();
    expect(was.since).toBeUndefined();
    expect(was.runs).toEqual([{ from: "2020-12-07", to: "2023-06-30", lastKey: "2021-01-01" }]);
    expect((await sectionOf("par_44a")).runs).toEqual([{ from: "2027-07-01", to: null, lastKey: "2027-07-01" }]);
    expect((await sectionOf("par_99")).runs).toEqual([]);
    // Read while it was there: gone today, with the day it left.
    const then = await sectionOf("par_43a", "2021-05-05");
    expect(then.today).toBe("gone");
    expect(then.after).toEqual([{ from: "2023-07-01", key: "2023-07-01", kind: "removed" }]);
  });

  it("answers nothing where the stored text cannot carry an answer", async () => {
    // The wording as promulgated stands outside the row of consolidated wordings.
    expect(await context(["par_44"], "0000-00-00")).toBeNull();
    // An act that is not here, and a date no wording covers.
    expect(await context(["par_1"], null, "sb/2020/999")).toBeNull();
    expect(await context(["par_44"], "2019-01-01")).toBeNull();
    // The Listina: two of its wordings are not loaded (the fixture has the text of one) — nothing is said about the act.
    expect(await context(["cl_10"], null, "sb/1993/2")).toBeNull();
    // An act held only as promulgated.
    expect(await context(["cl_1"], null, "sb/2023/150")).toBeNull();
  });

  it("answers nothing about an act one of whose wordings lacks nodes e-Sbírka lists (audit A-2)", async () => {
    await pg.query(`UPDATE mirror.esb_version SET nodes_expected = nodes + 1 WHERE id = 2055671`);
    try {
      expect(await context(["par_44"])).toBeNull();
    } finally {
      await pg.query(`UPDATE mirror.esb_version SET nodes_expected = nodes WHERE id = 2055671`);
    }
    expect(await context(["par_44"])).not.toBeNull();
  });

  it("compares with the wording in force today only for an act that is law today", async () => {
    const meta = async (patch: Record<string, unknown>) => pg.query(`UPDATE mirror.esb_act SET meta = meta || $1::jsonb WHERE id = 'sb/2020/503'`, [JSON.stringify(patch)]);
    expect((await sectionOf("par_44", "2024-05-05")).today).toBe("differs");
    try {
      // Not effective until 2027: the wording that spans today is promulgated text, not law in force.
      await meta({ effectiveFrom: "2027-07-01" });
      const ahead = await sectionOf("par_44", "2024-05-05");
      expect(ahead.today).toBeUndefined();
      expect(ahead.after?.map((change) => change.from)).toEqual(["2026-01-01", "2027-07-01"]);
      // Repealed, with a wording e-Sbírka left open over today.
      await meta({ effectiveFrom: "2021-01-01", repealedOn: "2026-06-30" });
      expect((await sectionOf("par_44", "2024-05-05")).today).toBeUndefined();
      // A repeal still to come: law today.
      await meta({ repealedOn: "2027-06-30" });
      expect((await sectionOf("par_44", "2024-05-05")).today).toBe("differs");
    } finally {
      await pg.query(`UPDATE mirror.esb_act SET meta = (meta - 'repealedOn') || '{"effectiveFrom":"2021-01-01"}'::jsonb WHERE id = 'sb/2020/503'`);
    }
  });

  it("follows an article of an act with one consolidated wording", async () => {
    const one = await context(["cl_2"], null, "sb/2023/100");
    expect(one?.wordings).toEqual({ count: 1, firstFrom: "2023-07-01", lastFrom: "2023-07-01" });
    expect(one?.sections[0].since).toMatchObject({ key: "2023-07-01", first: true });
    expect(one?.sections[0].after).toEqual([]);
  });
});

describe("esbirkaOverview", () => {
  it("gives each wording its acts, and counts the links left out", async () => {
    const overview = await esbirkaOverview(db, "sb/2020/503", TODAY);
    expect(Object.keys(overview!.origins).sort()).toEqual(["2023-07-01", "2026-01-01", "2027-07-01"]);
    expect(overview!.origins["2023-07-01"].acts.map((a) => a.citation)).toEqual(["100/2023 Sb.", "150/2023 Sb."]);
    expect(overview!.origins["2027-07-01"]).toMatchObject({ acts: [{ citation: "400/2026 Sb." }], doubtful: 1 });
  });

  it("counts the implementing regulations, those not repealed today, and lists the ones that are regulations of their own", async () => {
    const overview = await esbirkaOverview(db, "sb/2020/503", TODAY);
    // 5/2021 Sb. is repealed; 22/2022 Sb. is repealed only from 2027 — law today — and its title says it only amends.
    expect(overview!.implementing).toEqual({ total: 3, notRepealed: 2, own: 1, newest: [{ citation: "11/2021 Sb.", title: "Vyhláška o znalečném" }] });
    expect((await esbirkaOverview(db, "sb/2020/503", "2027-01-01"))!.implementing).toMatchObject({ total: 3, notRepealed: 1 });
  });

  it("has no implementing regulations for an act none is linked to, and nothing for an act that is not here", async () => {
    expect(await esbirkaOverview(db, "sb/1993/2", TODAY)).toEqual({ origins: {}, implementing: null });
    expect(await esbirkaOverview(db, "sb/2020/999", TODAY)).toBeNull();
  });
});

describe("the routes", () => {
  const get = (url: string) => app.request(url, { headers: { authorization: `Bearer ${TOKEN}` } });
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${TODAY}T10:00:00Z`) });
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  it("answers the context of the sections asked, and 404 where there is none", async () => {
    const ok = await get("/v1/esbirka/acts/sb/2020/503/context?date=2026-01-01&sections=par_44,par_43a");
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { sections: SectionContext[] };
    expect(body.sections.map((s) => s.segment)).toEqual(["par_44", "par_43a"]);
    expect((await get("/v1/esbirka/acts/sb/2020/503/context?date=0000-00-00&sections=par_44")).status).toBe(404);
    expect((await get("/v1/esbirka/acts/sb/1993/2/context?sections=cl_10")).status).toBe(404);
    expect((await get("/v1/esbirka/acts/sb/2020/999/context?sections=par_1")).status).toBe(404);
  });

  it("refuses sections it cannot read", async () => {
    expect((await get("/v1/esbirka/acts/sb/2020/503/context")).status).toBe(400);
    expect((await get("/v1/esbirka/acts/sb/2020/503/context?sections=par_44%27--")).status).toBe(400);
    expect((await get("/v1/esbirka/acts/sb/2020/503/context?sections=hlava_4")).status).toBe(400);
    expect((await get(`/v1/esbirka/acts/sb/2020/503/context?sections=${Array.from({ length: 31 }, (_, i) => `par_${i + 1}`).join(",")}`)).status).toBe(400);
    expect((await app.request("/v1/esbirka/acts/sb/2020/503/context?sections=par_44")).status).toBe(401);
  });

  it("answers the overview", async () => {
    const ok = await get("/v1/esbirka/acts/sb/2020/503/overview");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ implementing: { total: 3 } });
    expect((await get("/v1/esbirka/acts/sb/2020/999/overview")).status).toBe(404);
  });
});

describe("the answers of esbirka_get_text and esbirka_get_act over the mirror", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> }>;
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
  /** `without`: the mirror answers 404 on the paths that match — an API deployed before these routes. */
  const serve = (without?: RegExp) => {
    asked = [];
    // The tools' own caches (the context is kept ten minutes) start empty for every test.
    vi.resetModules();
    vi.stubEnv("MIRROR_API_URL", "http://mirror.test");
    vi.stubEnv("MIRROR_API_TOKEN", TOKEN);
    vi.stubEnv("ESBIRKA_API_KEY", "");
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      asked.push(url);
      if (!url.startsWith("http://mirror.test")) throw new Error(`asked ${url}`);
      if (without?.test(url)) return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
      return app.request(url.replace("http://mirror.test", ""), init);
    });
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  const decree = { collection: "sb", year: 2020, number: 503, page: 1 };
  /** The lines above the text: what the answer says before it quotes. */
  const above = (text: string): string => text.split("\n\n")[0];
  const read = async (args: Record<string, unknown>): Promise<string> => {
    const { esbirka_get_text } = await tools();
    const result = await esbirka_get_text({ ...decree, ...args });
    return result.content.map((c) => c.text).join("\n");
  };

  it("§ 44 today: since when, by which act, the earlier change, and the short change to come in full", async () => {
    serve();
    const text = await read({ section: "§ 44" });
    expect(above(text).split("\n")).toEqual([
      "/sb/2020/503/2026-01-01 § 44 — in force 2026-01-01 – 2027-06-30 (AKTUALNI):",
      "§ 44 has read this way since 2026-01-01. That wording of the act was created by vyhláška č. 286/2025 Sb. (e-Sbírka links the act to the wording, not to § 44). Earlier changes: 2023-07-01.",
      "⚠ § 44 changes on 2027-07-01 (a wording already published). Among the acts that created that wording of the act: zákon č. 400/2026 Sb. — e-Sbírka links 1 more to it that its own dates do not confirm (left out), so which act changed § 44 is not certain. From 2027-07-01 its changed parts read (the rest stays as below):",
      "  § 44 odst. 1: (1) Ve znaleckém posudku se uvede každá osoba, která se na něm podílela.",
      'Zákon č. 400/2026 Sb. carries transitional provisions to this act, in its čl. II: esbirka_get_text {year: 2026, number: 400, section: "čl. II"}.',
    ]);
    // The wording read and the wording to come are both said by the copy: the old comparison is not run, and no second text is read.
    expect(text).not.toContain("A future version of this act is already published");
    expect(asked.some((url) => url.includes("date=2027-07-01"))).toBe(false);
    expect(asked.every((url) => url.startsWith("http://mirror.test/v1/esbirka/"))).toBe(true);
    // 286/2025 Sb. has transitional provisions to another decree only: none are promised for this one.
    expect(text).not.toContain("286/2025 Sb. carries transitional provisions");
    // 7/2019 Sb., the link the dates contradict, is not named.
    expect(text).not.toContain("7/2019");
  });

  it("a § no wording changed says so, and that the published future wording leaves it alone — with no act named", async () => {
    serve();
    const text = await read({ section: "§ 1" });
    expect(above(text).split("\n").slice(1)).toEqual([
      "§ 1 has read this way since the act's first wording in e-Sbírka (2020-12-07): no wording up to this one changed it.",
      "The future wordings already published (the last takes effect 2027-07-01) leave § 1 as it is.",
    ]);
    expect(above(text)).not.toMatch(/created by|Earlier changes|transitional|⚠/);
  });

  it("a wording no act is linked to names none", async () => {
    serve();
    const text = await read({ section: "§ 2" });
    expect(above(text)).toContain("§ 2 has read this way since 2021-01-01.\n");
    expect(above(text)).not.toMatch(/created by|Among the acts/);
  });

  it("a long change to come is a call, not a text; a § that goes is said to go", async () => {
    serve();
    const long = above(await read({ section: "§ 42" }));
    expect(long).toContain('⚠ § 42 changes on 2027-07-01 (a wording already published) — read the new wording with date: "2027-07-01".');
    expect(long).not.toContain("its changed parts read");
    expect(long).not.toContain("Další věta nového znění");
    const going = above(await read({ section: "§ 45" }));
    expect(going).toContain("⚠ The wording from 2027-07-01 (already published) no longer has § 45.");
    expect(going).not.toContain("changes on 2027-07-01");
  });

  it("a past date: the acts of that wording, their transitional provisions, and that the § reads differently today", async () => {
    serve();
    const text = await read({ section: "§ 44", date: "2024-05-05" });
    expect(above(text).split("\n")).toEqual([
      "/sb/2020/503/2023-07-01 § 44 — in force 2023-07-01 – 2025-12-31 (MINULE):",
      // A wording that has ended: where its text dates from — "has read this way since" would reach to today, and today § 44 reads otherwise.
      "This text of § 44 dates from the wording of 2023-07-01. That wording of the act was created by 2 amending acts — which of them changed § 44, if any, e-Sbírka does not say: zákon č. 100/2023 Sb., vyhláška č. 150/2023 Sb.",
      'Zákon č. 100/2023 Sb. carries transitional provisions to this act; its transitional articles are čl. II, čl. V (which of them concerns this act the data do not say): esbirka_get_text {year: 2023, number: 100, section: "čl. II, čl. V"}.',
      "Vyhláška č. 150/2023 Sb. carries transitional provisions to this act (e-Sbírka does not mark where in it): esbirka_get_text {year: 2023, number: 150}.",
      "§ 44 reads DIFFERENTLY today: after this wording it changed on 2026-01-01. Omit 'date' to read today's wording.",
      'A published wording not yet in force changes it on 2027-07-01 — read it with date: "2027-07-01".',
    ]);
    expect(text).not.toContain("That wording of the act was created by zákon");
    expect(above(text)).not.toContain("has read this way");
  });

  it("a past date at which the § read as today says that, and one that left the act since says when", async () => {
    serve();
    const same = above(await read({ section: "§ 1", date: "2024-05-05" }));
    expect(same).toContain("§ 1 reads here as in the act's first wording in e-Sbírka (2020-12-07): no wording up to this one changed it.\n§ 1 reads the same in the wording in force today.");
    expect(same).not.toContain("DIFFERENTLY");
    const gone = above(await read({ section: "§ 43a", date: "2021-05-05" }));
    expect(gone).toContain("§ 43a is NOT in the wording in force today: the wordings from 2023-07-01 on do not have it.");
    expect(gone).not.toMatch(/left the act|has read this way/);
    expect(gone).not.toContain("reads the same");
  });

  it("the wording to come, read by its date: against today's, and from when", async () => {
    serve();
    const text = above(await read({ section: "§ 44", date: "2027-07-01" }));
    expect(text).toContain("§ 44 reads this way from 2027-07-01. Among the acts that created that wording of the act: zákon č. 400/2026 Sb.");
    expect(text).toContain("§ 44 reads differently in the wording in force today (omit 'date' to read that one).");
    const added = above(await read({ section: "§ 44a", date: "2027-07-01" }));
    expect(added).toContain("§ 44a is in the act's wordings from 2027-07-01 — the wording before that day does not have it.");
    expect(added).toContain("§ 44a is not in the wording in force today.");
  });

  it("a § that is not there: where it was, where it comes, or that no wording has it — with the act named", async () => {
    serve();
    const was = await read({ section: "§ 43a" });
    expect(was).toBe(
      '§ 43a is not in /sb/2020/503/2026-01-01 („Vyhláška o výkonu znalecké činnosti“), the wording in force 2026-01-01 – 2027-06-30 (AKTUALNI). Of the act\'s wordings in e-Sbírka, the last before this one that has it is the wording in force until 2023-06-30; no later wording has it.\n\nRead it with date: "2023-06-30".',
    );
    const comes = await read({ section: "§ 44a" });
    expect(comes).toContain("It is first in the wording from 2027-07-01, published and not yet in force.");
    expect(comes).toContain('Read it with date: "2027-07-01".');
    expect(comes).not.toContain("last before this one");
    const never = await read({ section: "§ 99" });
    expect(never).toContain("§ 99 is not in /sb/2020/503/2026-01-01 („Vyhláška o výkonu znalecké činnosti“)");
    expect(never).toContain("No consolidated wording of this act in e-Sbírka has a § 99 (5 wordings, the first from 2020-12-07).");
    // Of the wordings, never of the act: a § whose effectiveness is put off is missing from them the same way.
    for (const message of [was, comes, never]) expect(message).not.toMatch(/fragment page|not in the act after|comes into the act|The act had it/);
    // The day the hint names does read it.
    expect(await read({ section: "§ 43a", date: "2023-06-30" })).toContain("Znalecký posudek se podává v listinné podobě.");
  });

  it("several §§: one line for those that share their history, and where the missing ones are", async () => {
    serve();
    const text = above(await read({ section: "§ 1, § 43a, § 44, § 45, § 61" }));
    expect(text.split("\n")).toEqual([
      "/sb/2020/503/2026-01-01 § 1, § 44, § 45, § 61 — in force 2026-01-01 – 2027-06-30 (AKTUALNI):",
      "§ 1, § 61: unchanged since the act's first wording in e-Sbírka (2020-12-07); left as it is by the future wordings already published.",
      '§ 44: this wording since 2026-01-01 (that wording of the act was created by vyhláška č. 286/2025 Sb. — a link to the wording, not to the provision); ⚠ changes on 2027-07-01 (a wording already published — read it with date: "2027-07-01").',
      "§ 45: unchanged since the act's first wording in e-Sbírka (2020-12-07); ⚠ not in the wording from 2027-07-01 (already published).",
      "Not in this act and time version: § 43a.",
      "§ 43a: Of the act's wordings in e-Sbírka, the last before this one that has it is the wording in force until 2023-06-30; no later wording has it. Read it with date: \"2023-06-30\".",
    ]);
    expect(text).not.toContain("A future version of this act is already published");
  });

  it("several §§ none of which is there: the act named, and where each is", async () => {
    serve();
    const text = await read({ section: "§ 43a, § 99" });
    expect(text).toBe(
      'None of § 43a, § 99 is in /sb/2020/503/2026-01-01 („Vyhláška o výkonu znalecké činnosti“), the wording in force 2026-01-01 – 2027-06-30 (AKTUALNI). § 43a: Of the act\'s wordings in e-Sbírka, the last before this one that has it is the wording in force until 2023-06-30; no later wording has it. Read it with date: "2023-06-30". § 99: No consolidated wording of this act in e-Sbírka has a § 99 (5 wordings, the first from 2020-12-07). Check the number of the provision, and the act\'s year and number against its title.\n\n' +
        "Check the act's year and number against its title; a provision repealed or added by an amendment stands in another time version (esbirka_get_act lists them — pass 'date'). To see what the act holds, read it page by page (omit 'section').",
    );
  });

  it("without the copy's routes the read is as it was: the comparison with the future version, no line of the context", async () => {
    serve(/\/(context|overview)(\?|$)/);
    const text = above(await read({ section: "§ 44" }));
    expect(text.split("\n")).toEqual([
      "/sb/2020/503/2026-01-01 § 44 — in force 2026-01-01 – 2027-06-30 (AKTUALNI):",
      '⚠ A future version of this act is already published (effective 2027-07-01): § 44 DIFFERS in it (changed or no longer there) — read the new wording with date: "2027-07-01".',
    ]);
    const missing = await read({ section: "§ 43a" });
    expect(missing).toContain("§ 43a is not in /sb/2020/503/2026-01-01 („Vyhláška o výkonu znalecké činnosti“)");
    expect(missing).not.toMatch(/last before this one|No consolidated wording/);
    const none = await read({ section: "§ 43a, § 99" });
    expect(none).toContain("None of § 43a, § 99 is in /sb/2020/503/2026-01-01 („Vyhláška o výkonu znalecké činnosti“), the wording in force 2026-01-01 – 2027-06-30 (AKTUALNI).\n");
    expect(none).not.toMatch(/last before this one|No consolidated wording/);
    const { esbirka_get_act } = await tools();
    const described = (await esbirka_get_act({ collection: "sb", year: 2020, number: 503 })).content[0].text;
    expect(described).not.toMatch(/←|Prováděcí předpisy/);
  });

  it("an act whose stored wordings are not whole, and one held only as promulgated, get no line of the context", async () => {
    serve();
    const { esbirka_get_text } = await tools();
    const listina = (await esbirka_get_text({ collection: "sb", year: 1993, number: 2, section: "čl. 10", page: 1 })).content[0].text;
    expect(above(listina)).toBe("/sb/1993/2/2021-10-01 čl. 10 — in force 2021-10-01 – (open) (AKTUALNI):");
    const announced = (await esbirka_get_text({ collection: "sb", year: 2023, number: 150, section: "čl. I", page: 1 })).content[0].text;
    expect(announced).toContain("AS PROMULGATED");
    expect(above(announced)).not.toMatch(/has read this way|created by/);
  });

  it("an act with one wording: since its first wording, and nothing about wordings to come", async () => {
    serve();
    const { esbirka_get_text } = await tools();
    const text = above((await esbirka_get_text({ collection: "sb", year: 2023, number: 100, section: "čl. II", page: 1 })).content[0].text);
    expect(text.split("\n")).toEqual([
      "/sb/2023/100/2023-07-01 čl. II — in force 2023-07-01 – (open) (AKTUALNI):",
      "čl. II has read this way since the act's first wording in e-Sbírka (2023-07-01): no wording up to this one changed it.",
    ]);
  });

  it("esbirka_get_act: the acts behind each wording, the implementing regulations, and the structured output as it was", async () => {
    serve();
    const { esbirka_get_act } = await tools();
    const result = await esbirka_get_act({ collection: "sb", year: 2020, number: 503 });
    const text = result.content[0].text;
    expect(text).toContain("  • od 2027-07-01 (BUDOUCI) ← 400/2026 Sb. (+1 link left out: not confirmed by e-Sbírka's dates)");
    expect(text).toContain("  • od 2026-01-01 do 2027-06-30 (AKTUALNI) ← 286/2025 Sb.");
    expect(text).toContain("  • od 2023-07-01 do 2025-12-31 (MINULE) ← 100/2023 Sb., 150/2023 Sb.");
    // A wording no act is linked to has no arrow.
    expect(text).toContain("  • od 2021-01-01 do 2023-06-30 (MINULE)\n");
    expect(text).toContain("  ← the amending acts that created the wording (e-Sbírka's links, per wording — which § each changed they do not say; to a wording without an arrow e-Sbírka links no amending act).");
    expect(text).toContain(
      "Prováděcí předpisy (e-Sbírka's links to this act): 3, of them 2 not repealed. Not repealed, leaving aside those whose title opens as an amendment or a repeal of another (all 1):\n  • 11/2021 Sb. — Vyhláška o znalečném",
    );
    expect(text).not.toContain("REPEAL");
    expect(text).not.toContain("7/2019");
    expect(Object.keys(result.structuredContent ?? {})).not.toContain("origins");
    expect(Object.keys((result.structuredContent as { versions: Array<Record<string, unknown>> }).versions[0]).sort()).toEqual(["cisloZneni", "datumUcinnostiDo", "datumUcinnostiOd", "typZneni"]);
  });

  it("esbirka_get_act: a wording asked for by date that is older than the thirty listed gets its own line", async () => {
    serve();
    const { esbirka_get_act } = await tools();
    const dated = (await esbirka_get_act({ collection: "sb", year: 1989, number: 40, date: "1990-06-01" })).content[0].text;
    expect(dated).toContain(
      '  … 5 older versions not listed — pass \'date\' for the one in force then\n  the wording asked for (date: "1990-06-01"):\n  • od 1990-01-01 do 1990-12-31 (MINULE) ← 50/1989 Sb.\n  ← the amending acts that created the wording',
    );
    // Without a date, and for a date among the thirty listed, the list is as it was.
    for (const args of [{}, { date: "2020-06-01" }]) {
      const text = (await esbirka_get_act({ collection: "sb", year: 1989, number: 40, ...args })).content[0].text;
      expect(text).toContain("5 older versions not listed");
      expect(text).not.toContain("the wording asked for");
      // None of the listed wordings has a link: no arrow, and no line explaining one.
      expect(text).not.toContain("←");
    }
  });

  it("esbirka_get_act: a repealed act says so, one to be repealed says when — and an act nothing is linked to gets no such lines", async () => {
    serve();
    const { esbirka_get_act } = await tools();
    const repealed = (await esbirka_get_act({ collection: "sb", year: 2021, number: 5 })).content[0].text;
    expect(repealed.split("\n")[1]).toBe("⚠ This act is REPEALED (by 100/2023 Sb.) — no longer law since 2024-01-01.");
    const coming = (await esbirka_get_act({ collection: "sb", year: 2022, number: 22 })).content[0].text;
    expect(coming.split("\n")[1]).toBe("⚠ This act WILL BE REPEALED on 2027-01-01 (by 400/2026 Sb.) — it is law until then.");
    expect(coming).not.toContain("is REPEALED");
    const listina = (await esbirka_get_act({ collection: "sb", year: 1993, number: 2 })).content[0].text;
    expect(listina).not.toMatch(/REPEAL|←|Prováděcí předpisy/);
  });
});

/**
 * What e-Sbírka's data do that a history must not be fooled by, each found
 * in the Sbírka (12/2026) and laid here into one small act, zákon
 * č. 77/2015 Sb., with wordings from 2015-01-01, 2016-01-01 and 2017-01-01:
 *
 *   § 1   reworded on 2017-01-01 — by zákon č. 200/2016 Sb.; a second link to that wording comes from zákon
 *         č. 9/2010 Sb., which has a wording of its own that day only because 200/2016 Sb. amended it too
 *         (265/2001 Sb. → the trestní řád's wording of 2026-01-01)
 *   § 3   the same text throughout, filed under "novela" in the first wording and under "norma" after (372/2020 Sb. § 3)
 *   § 5   effectiveness put off: in the first wording, left out of the second, back in the third with the same text
 *         (12/2020 Sb. § 5)
 *   § 7   twice under one unit in the last wording — e-Sbírka's path of the second is "par_7:2"
 */
describe("what e-Sbírka's data do to a history", () => {
  const ACT = "sb/2015/77";
  const [W2015, W2016, W2017] = [9300001, 9300002, 9300003];
  let nextFragment = 9700000;
  const put = async (versionIds: number[], ord: string, nodePath: string, cite: string | null, kind: string, xhtml: string | null): Promise<void> => {
    const id = nextFragment++;
    await pg.query(`INSERT INTO mirror.esb_fragment (id, act_id, kind, xhtml) VALUES ($1, $2, $3, $4)`, [id, ACT, kind, xhtml]);
    for (const versionId of versionIds) await node(versionId, ord, nodePath, cite, id);
  };
  const par = async (versionIds: number[], ord: string, at: string, label: string, text: string, segment = `par_${label}`): Promise<void> => {
    await put(versionIds, ord, `${at}/${segment}`, `§ ${label}`, "Paragraf", `<var>§ ${label}</var>`);
    await put(versionIds, `${ord}60`, `${at}/${segment}/frag_${nextFragment}`, null, "Odstavec_Dc", text);
  };
  const of = async (segment: string, date: string | null = null): Promise<SectionContext | undefined> =>
    (await esbirkaContext(db, ACT, date, [segment], TODAY))?.sections.find((section) => section.segment === segment);

  beforeAll(async () => {
    await act(ACT, "Zákon o zkušebním provozu", "ZAKON");
    await version(9300000, ACT, "0000-00-00", "2014-12-01", null, "ZAKON", "2014-12-01", "2015-01-01");
    await version(W2015, ACT, "2015-01-01", "2015-01-01", "2015-12-31", "ZAKON", "2014-12-01", "2015-01-01");
    await version(W2016, ACT, "2016-01-01", "2016-01-01", "2016-12-31", "ZAKON", "2014-12-01", "2015-01-01");
    await version(W2017, ACT, "2017-01-01", "2017-01-01", null, "ZAKON", "2014-12-01", "2015-01-01");
    const all = [W2015, W2016, W2017];
    await put(all, "68", "dokument/norma", null, "Virtual_Norma", null);
    await par([W2015, W2016], "6810", "dokument/norma", "1", "Tento zákon upravuje zkušební provoz.");
    await par([W2017], "6810", "dokument/norma", "1", "Tento zákon upravuje zkušební provoz a jeho ukončení.");
    await par([W2016, W2017], "6830", "dokument/norma", "3", "Zkušební provoz povoluje úřad.");
    await par([W2015, W2017], "6850", "dokument/norma", "5", "Provoz lze prodloužit nejvýše o rok.");
    await par(all, "6870", "dokument/norma", "7", "Úřad vede evidenci.");
    await par([W2017], "6878", "dokument/norma", "7", "Úřad evidenci zveřejňuje.", "par_7:2");
    await put([W2015], "70", "dokument/novela", null, "Virtual_Norma", null);
    await par([W2015], "7010", "dokument/novela", "3", "Zkušební provoz povoluje úřad.");
    await settle(ACT);

    await act("sb/2016/200", "Zákon, kterým se mění zákon o zkušebním provozu a některé další zákony", "ZAKON");
    await version(9300100, "sb/2016/200", "0000-00-00", "2016-06-01", null, "ZAKON", "2016-06-01", "2017-01-01");
    await link(9300100, "NOVELA_ZNENI", ACT, "2017-01-01");
    // An older amending act: its wording of 2017-01-01 is the work of 200/2016 Sb., which amended it as well.
    await act("sb/2010/9", "Zákon, kterým se mění některé zákony v oblasti provozu", "ZAKON");
    await version(9300200, "sb/2010/9", "0000-00-00", "2010-01-10", null, "ZAKON", "2010-01-10", "2010-02-01");
    await version(9300201, "sb/2010/9", "2017-01-01", "2017-01-01", null, "ZAKON", "2010-01-10", "2010-02-01");
    await link(9300100, "NOVELA_ZNENI", "sb/2010/9", "2017-01-01");
    await link(9300200, "NOVELA_ZNENI", ACT, "2017-01-01");
  });

  it("does not name as a maker of a wording an amending act whose own wording of that day another act's amendment made", async () => {
    const section = await of("par_1");
    expect(section?.since).toMatchObject({ from: "2017-01-01", first: false, inserted: false });
    // 9/2010 Sb. is left out and counted: the link is there, and nothing in e-Sbírka's dates bears it out.
    expect(section?.origin).toEqual({ acts: [{ id: "sb/2016/200", citation: "200/2016 Sb.", subtype: "ZAKON" }], doubtful: 1 });
    expect((await esbirkaOverview(db, ACT, TODAY))?.origins).toEqual({ "2017-01-01": { acts: [{ id: "sb/2016/200", citation: "200/2016 Sb.", subtype: "ZAKON" }], doubtful: 1 } });
    // 200/2016 Sb. itself made the other act's wording: that link stands.
    expect((await esbirkaOverview(db, "sb/2010/9", TODAY))?.origins["2017-01-01"]).toEqual({ acts: [{ id: "sb/2016/200", citation: "200/2016 Sb.", subtype: "ZAKON" }], doubtful: 0 });
    const lines = contextLines(section!, "§ 1", { today: TODAY, version: { from: "2017-01-01" }, lastFrom: "2017-01-01" }).lines.join("\n");
    expect(lines).toContain("Among the acts that created that wording of the act: zákon č. 200/2016 Sb. — e-Sbírka links 1 more to it that its own dates do not confirm (left out), so which act changed § 1 is not certain.");
    expect(lines).not.toContain("9/2010");
  });

  it("follows a § e-Sbírka files under another part of the act from one wording to the next", async () => {
    const section = await of("par_3");
    // The same text in all three wordings: never "came into the act on 2016-01-01".
    expect(section?.since).toMatchObject({ from: "2015-01-01", first: true, inserted: false });
    expect(section?.earlier).toEqual([]);
    expect(section?.after).toEqual([]);
    expect(contextLines(section!, "§ 3", { today: TODAY, version: { from: "2017-01-01" }, lastFrom: "2017-01-01" }).lines).toEqual([
      "§ 3 has read this way since the act's first wording in e-Sbírka (2015-01-01): no wording up to this one changed it.",
    ]);
  });

  it("says of a § whose effectiveness was put off that the wordings leave it out and take it back — not that it left the act", async () => {
    const section = await of("par_5");
    expect(section?.since).toMatchObject({ from: "2017-01-01", first: false, inserted: true });
    expect(section?.earlier).toEqual([{ from: "2016-01-01", key: "2016-01-01", kind: "removed" }]);
    const lines = contextLines(section!, "§ 5", { today: TODAY, version: { from: "2017-01-01" }, lastFrom: "2017-01-01" }).lines.join("\n");
    expect(lines).toContain("§ 5 is in the act's wordings from 2017-01-01 — the wording before that day does not have it — and has read this way since.");
    expect(lines).toContain("Earlier changes: 2016-01-01 (leaves the wordings).");
    // Nothing about the act itself: the § was part of the promulgated act all along.
    expect(lines).not.toMatch(/came into the act|left the act|not in the act|removed|inserted/);
  });

  it("does not follow a § that a wording has twice under one unit (e-Sbírka's \"par_7:2\")", async () => {
    const context = await esbirkaContext(db, ACT, null, ["par_7", "par_1"], TODAY);
    // Which of the two § 7 the earlier wordings' one is cannot be told: nothing is said of § 7, and § 1 is not affected.
    expect(context?.sections.map((section) => section.segment)).toEqual(["par_1"]);
    // Read in a wording that has it once, it is still not followed: the last wording's two stand in the way.
    expect(await of("par_7", "2015-06-01")).toBeUndefined();
  });
});
