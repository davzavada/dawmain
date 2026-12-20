import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { groupHeading, sectionPlace, type EsbirkaFragment } from "@/src/sources/esbirka";

/**
 * What esbirka_get_text puts around a section. The case behind it: asked
 * whether § 44 of vyhláška č. 503/2020 Sb. binds a znalecká kancelář, a model
 * read §§ 44–46 and never saw § 61, which closes the same hlava and answers
 * it in one sentence.
 */

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> }>;

async function getTextTool(): Promise<Handler> {
  const { registerEsbirka } = await import("@/src/mcp/tools/esbirka");
  let handler: Handler | undefined;
  registerEsbirka({
    registerTool(name: string, _config: unknown, callback: Handler) {
      if (name === "esbirka_get_text") handler = callback;
    },
  } as never);
  if (!handler) throw new Error("esbirka_get_text did not register");
  return handler;
}

const ACT = "/eli/cz/sb/2020/503/2026-01-01/dokument/norma";
const CITE = "vyhlášky č. 503/2020 Sb.";
const SECTION_61 = "Pokud není v této hlavě stanoveno jinak, platí její ustanovení o znalci též pro znaleckou kancelář a znalecký ústav.";

interface Raw {
  kodTypuFragmentu: string;
  zkracenaCitace: string;
  xhtml: string;
  eli: string;
}

function unit(kind: string, path: string, cite: string, label: string, heading: string): Raw[] {
  return [
    { kodTypuFragmentu: kind, zkracenaCitace: `${cite} ${CITE}`, xhtml: label, eli: `${ACT}/${path}` },
    { kodTypuFragmentu: "Nadpis_pod", zkracenaCitace: `${cite} ${CITE}`, xhtml: heading, eli: `${ACT}/${path}/frag_1` },
  ];
}

function par(path: string, label: string, text: string): Raw[] {
  return [
    { kodTypuFragmentu: "Paragraf", zkracenaCitace: `§ ${label} ${CITE}`, xhtml: `<var>§ ${label}</var>`, eli: `${ACT}/${path}/par_${label}` },
    { kodTypuFragmentu: "Odstavec_Dc", zkracenaCitace: `§ ${label} ${CITE}`, xhtml: text, eli: `${ACT}/${path}/par_${label}/frag_2` },
  ];
}

/**
 * The decree in small: hlava III before, hlava IV (§ 39 – § 61) with § 44
 * inside, část 3 after. `filler` pads § 50; `pad` adds that many §§ of that
 * many characters to hlava III, to make the act longer.
 */
function decree(filler = "", pad: [count: number, size: number] = [0, 0]): Raw[] {
  return [
    ...unit("Cast", "cast_2", "Část 2", "ČÁST DRUHÁ", "VÝKON ZNALECKÉ ČINNOSTI"),
    ...unit("Hlava", "cast_2/hlava_3", "Část 2 Hlava 3", "HLAVA III", "PRŮKAZ, ZNALECKÁ PEČEŤ A POJIŠTĚNÍ"),
    ...Array.from({ length: pad[0] }, (_, i) => par("cast_2/hlava_3", String(i + 1), "y".repeat(pad[1]))).flat(),
    ...par("cast_2/hlava_3", "38", "Minimální limit pojistného plnění."),
    ...unit("Hlava", "cast_2/hlava_4", "Část 2 Hlava 4", "HLAVA IV", "ZNALECKÝ POSUDEK"),
    ...par("cast_2/hlava_4", "39", "Náležitosti znaleckého posudku."),
    ...par("cast_2/hlava_4", "44", "(1) Pokud se na zpracování znaleckého posudku podílelo více osob, uvede se, kdo se podílel."),
    ...par("cast_2/hlava_4", "50", `Postup.${filler}`),
    ...par("cast_2/hlava_4", "61", SECTION_61),
    ...unit("Cast", "cast_3", "Část 3", "ČÁST TŘETÍ", "ÚČINNOST"),
    ...par("cast_3", "62", "Tato vyhláška nabývá účinnosti dnem 1. ledna 2021."),
  ];
}

const DETAIL = { nazev: "Vyhláška o výkonu znalecké činnosti", staleUrl: "/sb/2020/503/2026-01-01", datumUcinnostiZneniOd: "2026-01-01", typZneni: "AKTUALNI" };

function serve(seznam: Raw[], pages = 1): { fragmentRequests: () => number } {
  let fragmentRequests = 0;
  vi.stubGlobal("fetch", async (input: string) => {
    const url = decodeURIComponent(String(input));
    if (url.includes("/sparql?")) return new Response("blocked", { status: 403, headers: { "content-type": "text/html" } });
    if (url.includes("/historie")) return new Response(JSON.stringify({ historie: [{ datumUcinnostiZneniOd: "2026-01-01", typZneni: "AKTUALNI" }] }));
    if (url.includes("/fragmenty")) {
      fragmentRequests += 1;
      // Later fragment pages of a long act hold other sections.
      const later = /cisloStranky=[1-9]/.test(url);
      return new Response(JSON.stringify({ pocetStranek: pages, seznam: later ? par("cast_9", "900", "Jiné ustanovení.") : seznam }));
    }
    return new Response(JSON.stringify(DETAIL));
  });
  return { fragmentRequests: () => fragmentRequests };
}

const base = { year: 2020, number: 503, collection: "sb", page: 1 };

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("ESBIRKA_API_KEY", "test-key");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("esbirka_get_text: a section of a short act comes with the whole act", () => {
  it("§ 44 of the decree brings § 61, which says who the hlava applies to", async () => {
    const served = serve(decree());
    const handler = await getTextTool();
    const result = await handler({ ...base, section: "§ 44" });
    const text = result.content[0].text;
    expect(result.isError).toBeFalsy();
    expect(text).toContain(SECTION_61);
    expect(text).toContain("WHOLE ACT");
    expect(text).toContain("Do not call again for another provision of this act");
    // The section asked for stands first, the act under it.
    expect(text.indexOf("podílelo více osob")).toBeLessThan(text.indexOf("WHOLE ACT"));
    expect(result.structuredContent?.whole_act).toBe(true);
    // The act's text is the fragment page the section scan already read.
    expect(served.fragmentRequests()).toBe(1);
  });

  it("several sections bring it once", async () => {
    serve(decree());
    const handler = await getTextTool();
    const text = (await handler({ ...base, section: "§ 39, § 44" })).content[0].text;
    expect(text.split(SECTION_61).length - 1).toBe(1);
    expect(text.split("WHOLE ACT").length - 1).toBe(1);
  });

  it("a section that is a large part of the act is not printed twice", async () => {
    const long = "x".repeat(20_000);
    serve(decree(long));
    const handler = await getTextTool();
    const text = (await handler({ ...base, section: "§ 50" })).content[0].text;
    expect(text).toContain("WHOLE ACT, § 50 within it");
    expect(text.split(long).length - 1).toBe(1);
    expect(text).toContain(SECTION_61);
  });
});

describe("esbirka_get_text: a section of a longer act says where it sits", () => {
  it("an act of two text pages: its length, the advice to read it whole, the hlava and its span", async () => {
    serve(decree("", [25, 2_200]));
    const handler = await getTextTool();
    const result = await handler({ ...base, section: "§ 44" });
    const text = result.content[0].text;
    expect(text).not.toContain(SECTION_61);
    expect(text).toContain("Only § 44 is quoted.");
    expect(text).toContain("It sits in část 2, hlava 4 „ZNALECKÝ POSUDEK“ (§ 39 – § 61).");
    expect(text).toMatch(/The whole act has [\d,]+ characters \(2 text pages; omit 'section' to read it\): when the question is who or what § 44 applies to, read it whole\./);
    expect(result.structuredContent?.whole_act).toBeUndefined();
    expect(result.structuredContent?.act_chars).toBeGreaterThan(50_000);
  });

  it("an act of many text pages names the ends of the hlava instead", async () => {
    serve(decree("", [35, 4_000]));
    const handler = await getTextTool();
    const text = (await handler({ ...base, section: "§ 44" })).content[0].text;
    expect(text).toContain("read at least where that hlava opens and closes (§ 39, § 61)");
    expect(text).not.toContain("read it whole");
  });

  it("an act e-Sbírka serves in several fragment pages is not counted, only placed", async () => {
    serve(decree(), 3);
    const handler = await getTextTool();
    const text = (await handler({ ...base, section: "§ 44" })).content[0].text;
    expect(text).toContain("Only § 44 is quoted, of a long act.");
    expect(text).toContain("It sits in část 2, hlava 4 „ZNALECKÝ POSUDEK“ (§ 39 – § 61).");
    expect(text).not.toContain(SECTION_61);
  });
});

/** The decree with a heading over a group of §§ of hlava IV, standing right above § 44 (e-Sbírka's Nadpis_nad: a fragment of the hlava, of no §). */
function withGroupHeading(raw: Raw[]): Raw[] {
  const at = raw.findIndex((f) => f.kodTypuFragmentu === "Paragraf" && f.eli.endsWith("/par_44"));
  const heading: Raw = { kodTypuFragmentu: "Nadpis_nad", zkracenaCitace: `Část 2 Hlava 4 ${CITE}`, xhtml: "Osoby podílející se na posudku", eli: `${ACT}/cast_2/hlava_4/frag_9` };
  return [...raw.slice(0, at), heading, ...raw.slice(at)];
}

describe("esbirka_get_text: the heading over a group of §§ (audit 12/2026)", () => {
  it("names the group heading nearest above the § and the § it stands over, for the § under it and for a later one of the group", async () => {
    serve(withGroupHeading(decree("", [25, 2_200])));
    const handler = await getTextTool();
    const first = (await handler({ ...base, section: "§ 44" })).content[0].text;
    expect(first).toContain("It sits in část 2, hlava 4 „ZNALECKÝ POSUDEK“ (§ 39 – § 61). The group heading nearest above it: „Osoby podílející se na posudku“ (it stands over § 44).");
    const later = (await handler({ ...base, section: "§ 50" })).content[0].text;
    expect(later).toContain("The group heading nearest above it: „Osoby podílející se na posudku“ (it stands over § 44).");
  });

  it("says nothing of a group for a § above the heading, in another unit, or in an act that has none", async () => {
    serve(withGroupHeading(decree("", [25, 2_200])));
    const handler = await getTextTool();
    for (const section of ["§ 39", "§ 38", "§ 62"]) {
      const text = (await handler({ ...base, section })).content[0].text;
      expect(text).toContain(`Only ${section} is quoted.`);
      expect(text).not.toContain("group heading");
    }
    vi.resetModules();
    serve(decree("", [25, 2_200]));
    const plain = (await (await getTextTool())({ ...base, section: "§ 44" })).content[0].text;
    expect(plain).toContain("It sits in část 2, hlava 4 „ZNALECKÝ POSUDEK“ (§ 39 – § 61). Provisions elsewhere");
    expect(plain).not.toContain("group heading");
  });

  it("is in the text itself when the short act follows whole — no sentence about it then", async () => {
    serve(withGroupHeading(decree()));
    const text = (await (await getTextTool())({ ...base, section: "§ 44" })).content[0].text;
    expect(text).toContain("WHOLE ACT");
    expect(text).toContain("Osoby podílející se na posudku");
    expect(text).not.toContain("group heading");
  });
});

describe("groupHeading", () => {
  const fragments = (raw: Raw[]): EsbirkaFragment[] => raw.map((f) => ({ text: f.xhtml.replace(/<[^>]+>/g, ""), zkracenaCitace: f.zkracenaCitace, kodTypuFragmentu: f.kodTypuFragmentu, eli: f.eli }));
  const hitOf = (list: EsbirkaFragment[], label: string) => list.findIndex((f) => f.kodTypuFragmentu === "Paragraf" && f.eli?.endsWith(`/par_${label}`));

  it("finds the heading in the §'s own unit, with the § it stands over", () => {
    const list = fragments(withGroupHeading(decree()));
    expect(groupHeading(list, hitOf(list, "44"))).toEqual({ heading: "Osoby podílející se na posudku", over: "§ 44" });
    expect(groupHeading(list, hitOf(list, "61"))).toEqual({ heading: "Osoby podílející se na posudku", over: "§ 44" });
    expect(groupHeading(list, hitOf(list, "39"))).toBeNull();
    expect(groupHeading(list, hitOf(list, "62"))).toBeNull();
  });

  it("does not take a heading across a unit nested between it and the §, nor one the fragments read do not reach", () => {
    const list = fragments(withGroupHeading(decree()));
    // A díl opens between the heading and § 50: the heading stands over the §§ before the díl, not over those in or after it.
    const at = hitOf(list, "50");
    const nested: EsbirkaFragment = { text: "Díl 1", kodTypuFragmentu: "Dil", zkracenaCitace: `Část 2 Hlava 4 Díl 1 ${CITE}`, eli: `${ACT}/cast_2/hlava_4/dil_1` };
    const split = [...list.slice(0, at), nested, ...list.slice(at)];
    expect(groupHeading(split, hitOf(split, "50"))).toBeNull();
    expect(groupHeading(split, hitOf(split, "44"))).toEqual({ heading: "Osoby podílející se na posudku", over: "§ 44" });
    // Read from § 50 on: what stands above it was not read.
    const tail = list.slice(at);
    expect(groupHeading(tail, 0)).toBeNull();
    // Not a §.
    expect(groupHeading(list, 0)).toBeNull();
  });

  it("names no group heading for a § with a heading of its own, nor for the §§ after it", () => {
    const list = fragments(withGroupHeading(decree()));
    // § 50 gets a heading of its own (e-Sbírka's Nadpis_pod, a fragment of the §): the group over § 44 ends before it,
    // as „Základní ustanovení“ over § 2235 of the Civil Code is not the heading of § 2239 „Zakázaná ujednání“.
    const at = hitOf(list, "50");
    const own: EsbirkaFragment = { text: "Zvláštní náležitosti", kodTypuFragmentu: "Nadpis_pod", zkracenaCitace: `§ 50 ${CITE}`, eli: `${ACT}/cast_2/hlava_4/par_50/frag_8` };
    const headed = [...list.slice(0, at + 1), own, ...list.slice(at + 1)];
    expect(groupHeading(headed, hitOf(headed, "50"))).toBeNull();
    expect(groupHeading(headed, hitOf(headed, "61"))).toBeNull();
    // The § right under the group heading keeps it — and so does § 50 as long as it has no heading of its own.
    expect(groupHeading(headed, hitOf(headed, "44"))).toEqual({ heading: "Osoby podílející se na posudku", over: "§ 44" });
    expect(groupHeading(list, hitOf(list, "50"))).toEqual({ heading: "Osoby podílející se na posudku", over: "§ 44" });
    // The § under the group heading with a heading of its own: the group heading is not said to be its.
    const first = hitOf(list, "44");
    const under: EsbirkaFragment = { ...own, zkracenaCitace: `§ 44 ${CITE}`, eli: `${ACT}/cast_2/hlava_4/par_44/frag_8` };
    expect(groupHeading([...list.slice(0, first + 1), under, ...list.slice(first + 1)], first)).toBeNull();
  });
});

describe("sectionPlace", () => {
  const fragments = (raw: Raw[]): EsbirkaFragment[] => raw.map((f) => ({ text: f.xhtml.replace(/<[^>]+>/g, ""), zkracenaCitace: f.zkracenaCitace, kodTypuFragmentu: f.kodTypuFragmentu, eli: f.eli }));
  const hitOf = (list: EsbirkaFragment[], label: string) => list.findIndex((f) => f.kodTypuFragmentu === "Paragraf" && f.eli?.endsWith(`/par_${label}`));

  it("names the units, the innermost one's heading and its first and last §", () => {
    const list = fragments(decree());
    expect(sectionPlace(list, hitOf(list, "44"), true, true)).toEqual({ path: "část 2, hlava 4", unit: "hlava 4", heading: "ZNALECKÝ POSUDEK", first: "§ 39", last: "§ 61" });
  });

  it("leaves a bound unnamed when the unit touches the edge of what was read", () => {
    // Read from the middle of hlava IV to its end: where it began is not known.
    const all = fragments(decree());
    const tail = all.slice(hitOf(all, "44"));
    expect(sectionPlace(tail, 0, false, true)).toEqual({ path: "část 2, hlava 4", unit: "hlava 4", last: "§ 61" });
    // Read up to § 50 only: where it ends is not known either.
    const head = all.slice(0, hitOf(all, "61"));
    expect(sectionPlace(head, hitOf(head, "44"), true, false)).toEqual({ path: "část 2, hlava 4", unit: "hlava 4", heading: "ZNALECKÝ POSUDEK", first: "§ 39" });
  });

  it("is null for a § outside any unit and for a § of an annex", () => {
    const flat: EsbirkaFragment[] = [{ text: "§ 1", kodTypuFragmentu: "Paragraf", zkracenaCitace: "§ 1 zákona č. 1/2000 Sb.", eli: "/eli/cz/sb/2000/1/2026-01-01/dokument/norma/par_1" }];
    expect(sectionPlace(flat, 0, true, true)).toBeNull();
    const annex: EsbirkaFragment[] = [{ text: "§ 1", kodTypuFragmentu: "Paragraf", zkracenaCitace: "§ 1", eli: "/eli/cz/sb/2000/1/2026-01-01/dokument/prilohy/priloha_1/par_1" }];
    expect(sectionPlace(annex, 0, true, true)).toBeNull();
  });
});
