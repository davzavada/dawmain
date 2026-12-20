import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notInForceNote, versionLabel } from "@/src/mcp/tools/esbirka";
import { footnoteLines, mirrorFailureNote } from "@/src/sources/esbirka";
import { MirrorRefusal } from "@/src/sources/mirror";

/**
 * Statute fixes of the pre-launch audit (12/2026), items 2 and 5 and the
 * small ones beside them: an act held only as promulgated is not told "not
 * in force yet", a wording read at a date before the act's effectiveness is
 * not "in force", two footnotes of one number come both, and the answer
 * carries no words of how it was loaded. The search (items 3 and 4) is
 * pinned on the real schema in tests/mirror-esbirka.test.ts.
 */

const TODAY = "2026-12-20";

describe("effectiveness labels of a read", () => {
  // The Convention, 209/1992 Sb.: e-Sbírka holds it only as promulgated; its span starts on the day of promulgation.
  const convention = { staleUrl: "/sb/1992/209/0000-00-00", date: "0000-00-00", from: "1992-05-15", type: "VYHLASENE", actEffectiveFrom: "1992-03-18" };
  // The Civil Code between its promulgation and its effectiveness.
  const beforeEffect = { staleUrl: "/sb/2012/89/2012-03-22", date: "2012-03-22", from: "2012-03-22", to: "2013-12-31", type: "MINULE_NEUCINNE", actEffectiveFrom: "2014-01-01" };

  it("an act held only as promulgated and long effective is not told 'not in force yet'", () => {
    const note = notInForceNote(convention, undefined, TODAY);
    expect(note).not.toContain("not in force yet");
    expect(note).toContain("AS PROMULGATED (the act has been effective since 1992-03-18)");
    expect(note).toContain("later changes, if any, are not worked into the text below");
    // The same wording read by a date it was effective on.
    expect(notInForceNote(convention, "2020-01-01", TODAY)).toContain("AS PROMULGATED");
    expect(versionLabel(convention)).toBe("promulgated 1992-05-15, effective from 1992-03-18 (VYHLASENE)");
  });

  it("only an act whose effectiveness is still to come keeps the warning — with that date, not the day of promulgation", () => {
    const future = { staleUrl: "/sb/2026/221/0000-00-00", from: "2026-11-19", type: "VYHLASENE", actEffectiveFrom: "2027-01-01" };
    expect(notInForceNote(future, undefined, TODAY)).toBe("⚠ This act is not in force yet (effective 2027-01-01). The text below is its published wording.");
    // A consolidated wording whose span runs from the promulgation is "AKTUALNI" before the act takes effect.
    const current = { staleUrl: "/sb/2026/222/2026-11-19", from: "2026-11-19", to: "2026-12-30", type: "AKTUALNI", actEffectiveFrom: "2026-12-31" };
    expect(notInForceNote(current, undefined, TODAY)).toContain("not in force yet (effective 2026-12-31)");
    expect(versionLabel(current)).toBe("promulgated, not yet effective 2026-11-19 – 2026-12-30; effective from 2026-12-31 (AKTUALNI)");
  });

  it("where e-Sbírka gives no effectiveness, none is made up", () => {
    const note = notInForceNote({ staleUrl: "/sm/2010/10/0000-00-00", from: "2010-02-01", type: "VYHLASENE" }, undefined, TODAY);
    expect(note).not.toContain("not in force yet");
    expect(note).toContain("e-Sbírka gives no effectiveness date with it");
    expect(versionLabel({ staleUrl: "/sm/2010/10/0000-00-00", from: "2010-02-01", type: "VYHLASENE" })).toBe("promulgated 2010-02-01 (VYHLASENE)");
  });

  it("a wording read at a date before the act's effectiveness is promulgated, not in force", () => {
    const note = notInForceNote(beforeEffect, "2013-06-30", TODAY);
    expect(note).toContain("⚠ On 2013-06-30 this act was promulgated but NOT yet effective: it took effect on 2014-01-01.");
    const label = versionLabel(beforeEffect);
    expect(label).not.toContain("in force");
    expect(label).toBe("promulgated, not yet effective 2012-03-22 – 2013-12-31; effective from 2014-01-01 (MINULE_NEUCINNE)");
    // The type alone says it, when the detail carries no effectiveness.
    expect(versionLabel({ ...beforeEffect, actEffectiveFrom: undefined })).toBe("promulgated, not yet effective 2012-03-22 – 2013-12-31 (MINULE_NEUCINNE)");
  });

  it("'promulgated' is said of the day of promulgation, and only of a day the act was out on", () => {
    // 246/2024 Sb.: the as-announced span starts 2024-08-01, the act came out 2024-08-16.
    const late = { staleUrl: "/sb/2024/246/0000-00-00", from: "2024-08-01", type: "VYHLASENE", actEffectiveFrom: "2024-08-01", announced: "2024-08-16" };
    expect(versionLabel(late)).toBe("promulgated 2024-08-16, effective from 2024-08-01 (VYHLASENE)");
    // The Convention asked by a date before both its effectiveness and its promulgation.
    const early = notInForceNote({ ...convention, announced: "1992-05-15" }, "1992-01-01", TODAY);
    expect(early).toContain("⚠ On 1992-01-01 this act was NOT yet effective: it took effect on 1992-03-18.");
    expect(early).not.toContain("was promulgated");
  });

  it("the labels that were right stay", () => {
    const current = { staleUrl: "/sb/2012/89/2026-01-01", from: "2026-01-01", type: "AKTUALNI", actEffectiveFrom: "2014-01-01" };
    expect(notInForceNote(current, undefined, TODAY)).toBeNull();
    expect(versionLabel(current)).toBe("in force 2026-01-01 – (open) (AKTUALNI)");
    const past = { staleUrl: "/sb/2006/262/2023-01-01", from: "2023-01-01", to: "2023-09-30", type: "MINULE", actEffectiveFrom: "2007-01-01" };
    expect(notInForceNote(past, "2023-06-01", TODAY)).toBeNull();
    expect(versionLabel(past)).toBe("in force 2023-01-01 – 2023-09-30 (MINULE)");
    expect(notInForceNote({ ...past, to: "2013-12-31" }, undefined, TODAY)).toContain("NOT in force today: its last version ended 2013-12-31");
    expect(notInForceNote({ staleUrl: "/sb/2012/89/2027-01-01", from: "2027-01-01", type: "BUDOUCI", actEffectiveFrom: "2014-01-01" }, undefined, TODAY)).toContain("not in force yet (effective 2027-01-01)");
    const repealed = { staleUrl: "/sb/1964/40/2013-01-01", type: "MINULE", to: "2013-12-31", repealed: "2014-01-01", repealedBy: "89/2012 Sb.", actEffectiveFrom: "1964-04-01" };
    expect(notInForceNote(repealed, "1960-01-01", TODAY)).toContain("REPEALED (by 89/2012 Sb.)");
  });
});

describe("two footnotes of one number", () => {
  const A = "34a) § 3 odst. 1 zákona č. 365/2000 Sb., o informačních systémech veřejné správy.";
  const B = "34a) § 37 zákona č. 56/2001 Sb.";

  it("come both, with a line that says so; one alone comes as before", () => {
    const found = new Map([["34a", [A, B]], ["2", ["2) Zákon č. 56/2001 Sb."]]]);
    expect(footnoteLines(["34a", "2", "99"], found)).toEqual([
      "(This act has 2 footnotes numbered 34a. The reference in the text does not say which of them a provision means: all 2 follow, none is to be taken alone.)",
      A,
      B,
      "2) Zákon č. 56/2001 Sb.",
    ]);
    // Three notes of one number (the notes of three annexes numbered from 1) come all three.
    const three = footnoteLines(["1"], new Map([["1", ["1) ČSN 73 0802.", "1) § 2 zákona č. 22/1997 Sb.", "1) Příloha č. 3."]]]));
    expect(three).toHaveLength(4);
    expect(three[0]).toContain("This act has 3 footnotes numbered 1.");
    expect(three[0]).toContain("all 3 follow");
    // The same text twice is one footnote.
    expect(footnoteLines(["34a"], new Map([["34a", [A, A]]]))).toEqual([A]);
  });
});

describe("the note of a copy that did not answer", () => {
  it("does not speak of case law over a search of legislation", () => {
    const note = mirrorFailureNote(new MirrorRefusal(504, "timeout"), "the search");
    expect(note).toBe("the Dawmain database ran out of time on the search");
    expect(mirrorFailureNote(new MirrorRefusal(500, "HTTP 500"), "sb/2012/89")).toBe("the Dawmain database failed on sb/2012/89 (HTTP 500)");
    expect(mirrorFailureNote(new MirrorRefusal(500, "HTTP 500"), "sb/2012/89")).not.toMatch(/case-law/i);
    expect(mirrorFailureNote(new Error("fetch failed"), "the search")).toBe("the Dawmain database failed (fetch failed)");
  });
});

describe("esbirka_get_text through its handler", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  const CITE = "zákona č. 361/2000 Sb.";
  const par = (label: string, body: string) => [
    { kodTypuFragmentu: "Paragraf", zkracenaCitace: `§ ${label} ${CITE}`, xhtml: `<var>§ ${label}</var>`, eli: `/eli/cz/sb/2000/361/2026-01-01/dokument/norma/par_${label}` },
    { kodTypuFragmentu: "Odstavec_Dc", zkracenaCitace: `§ ${label} ${CITE}`, xhtml: body, eli: `/eli/cz/sb/2000/361/2026-01-01/dokument/norma/par_${label}/frag_1` },
  ];
  const note = (label: string, body: string, suffix = "") => ({
    kodTypuFragmentu: "PPC",
    zkracenaCitace: `pozn. ${label} ${CITE}`,
    xhtml: `<var><sup>${label}</sup>)</var> ${body}`,
    eli: `x/poznamkypodcarou/ppc_${label}${suffix}`,
  });
  const BODY = [
    ...par("118a", 'Vozidlo je technicky nezpůsobilé k provozu<a class="int_odkaz"><sup>34a</sup>)</a>.'),
    ...par("119", "Registr řidičů."),
  ];
  const FIRST = note("34a", "§ 3 odst. 1 zákona č. 365/2000 Sb.");
  const SECOND = note("34a", "§ 37 zákona č. 56/2001 Sb.", ":2");

  async function tool(): Promise<Handler> {
    const { registerEsbirka } = await import("@/src/mcp/tools/esbirka");
    let handler: Handler | undefined;
    registerEsbirka({
      registerTool(name: string, _config: unknown, callback: Handler) {
        if (name === "esbirka_get_text") handler = callback;
      },
    } as never);
    return handler!;
  }

  /** Three fragment pages — a long act: the body, a middle page, the act's end. */
  function serve(middle: unknown[], end: unknown[], detail: Record<string, unknown> = {}): void {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = decodeURIComponent(String(input));
      if (url.includes("/sparql?")) return new Response("blocked", { status: 403 });
      if (url.includes("/historie")) return new Response(JSON.stringify({ historie: [{ datumUcinnostiZneniOd: "2026-01-01", typZneni: "AKTUALNI" }] }));
      if (url.includes("/fragmenty")) {
        const page = Number(/cisloStranky=(\d+)/.exec(url)?.[1] ?? 0);
        return new Response(JSON.stringify({ pocetStranek: 3, seznam: page === 0 ? BODY : page === 1 ? middle : end }));
      }
      return new Response(
        JSON.stringify({ nazev: "Zákon o silničním provozu", staleUrl: "/sb/2000/361/2026-01-01", datumUcinnostiZneniOd: "2026-01-01", datumUcinnostiOd: "2001-01-01", typZneni: "AKTUALNI", ...detail }),
      );
    });
  }
  const base = { year: 2000, number: 361, collection: "sb", page: 1 };

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("ESBIRKA_API_KEY", "test-key");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("a § referring to a number two footnotes carry gets both, not the first alone", async () => {
    serve(par("300", "Dále."), [note("34", "Jiný předpis."), FIRST, SECOND, note("35", "§ 12 odst. 2.")]);
    const text = (await (await tool())({ ...base, section: "§ 118a" })).content[0].text;
    expect(text).toContain("This act has 2 footnotes numbered 34a.");
    expect(text).toContain("34a) § 3 odst. 1 zákona č. 365/2000 Sb.");
    expect(text).toContain("34a) § 37 zákona č. 56/2001 Sb.");
    expect(text).not.toContain("Jiný předpis.");
    expect(text).not.toContain("§ 12 odst. 2.");
  });

  it("finds the twin that closes the fragment page before, and keeps the act's order", async () => {
    serve([...par("300", "Dále."), FIRST], [SECOND, note("35", "§ 12 odst. 2.")]);
    const text = (await (await tool())({ ...base, section: "§ 118a" })).content[0].text;
    expect(text).toContain("This act has 2 footnotes numbered 34a.");
    expect(text.indexOf("365/2000 Sb.")).toBeGreaterThan(-1);
    expect(text.indexOf("365/2000 Sb.")).toBeLessThan(text.indexOf("56/2001 Sb."));
  });

  it("finds a note of the same number on the page before even when other notes stand between them", async () => {
    // 618/2006 Sb. numbers the notes of each annex from 1: the notes of one number are not neighbours.
    serve([...par("300", "Dále."), FIRST, note("34b", "Jiný předpis.")], [note("35", "§ 12 odst. 2."), SECOND, note("36", "§ 13.")]);
    const text = (await (await tool())({ ...base, section: "§ 118a" })).content[0].text;
    expect(text).toContain("This act has 2 footnotes numbered 34a.");
    expect(text.indexOf("365/2000 Sb.")).toBeGreaterThan(-1);
    expect(text.indexOf("365/2000 Sb.")).toBeLessThan(text.indexOf("56/2001 Sb."));
    expect(text).not.toContain("Jiný předpis.");
  });

  it("the answer does not name how it was loaded: no '(via scan)', no fragment pages", async () => {
    serve(par("300", "Dále."), [FIRST]);
    const text = (await (await tool())({ ...base, section: "§ 119" })).content[0].text;
    expect(text.startsWith("/sb/2000/361/2026-01-01 § 119 — in force 2026-01-01 – (open) (AKTUALNI):")).toBe(true);
    expect(text).not.toMatch(/\(via \w+\)/);
    expect(text).not.toContain("fragment pages");
    expect(text).toContain("Only § 119 is quoted, of a long act.");
  });

  it("an act held only as promulgated reads without 'not in force yet' — the detail's own effectiveness decides", async () => {
    serve(par("300", "Dále."), [FIRST], { staleUrl: "/sb/2000/361/0000-00-00", typZneni: "VYHLASENE", datumUcinnostiZneniOd: "2000-10-19", datumUcinnostiOd: "2001-01-01" });
    const text = (await (await tool())({ ...base, section: "§ 119" })).content[0].text;
    expect(text).toContain("promulgated 2000-10-19, effective from 2001-01-01 (VYHLASENE)");
    expect(text).not.toContain("not in force yet");
    expect(text).toContain("AS PROMULGATED (the act has been effective since 2001-01-01)");
  });

  it("a read by a date before the act's effectiveness says so", async () => {
    serve(par("300", "Dále."), [FIRST], { staleUrl: "/sb/2000/361/2000-10-19", typZneni: "MINULE_NEUCINNE", datumUcinnostiZneniOd: "2000-10-19", datumUcinnostiZneniDo: "2000-12-31", datumUcinnostiOd: "2001-01-01" });
    const text = (await (await tool())({ ...base, section: "§ 119", date: "2000-11-15" })).content[0].text;
    expect(text).toContain("promulgated, not yet effective 2000-10-19 – 2000-12-31; effective from 2001-01-01 (MINULE_NEUCINNE)");
    expect(text).toContain("⚠ On 2000-11-15 this act was promulgated but NOT yet effective: it took effect on 2001-01-01.");
  });
});
