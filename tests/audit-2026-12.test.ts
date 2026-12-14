import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { footnoteRefs, letteredAfter, parseSectionLabel, type EsbirkaFragment } from "@/src/sources/esbirka";
import { consolidationTarget, parseConsolidations } from "@/src/sources/eurlex";
import { refusedByNalus } from "@/src/sources/nalus";
import { htmlToText } from "@/src/sources/shared/html";
import { SourceError } from "@/src/sources/shared/errors";
import { consolidationNote } from "@/src/mcp/tools/eurlex";
import { footnoteBlock, notInForceNote, withLetteredBetween } from "@/src/mcp/tools/esbirka";
import { courtLabel, isNsGrandChamber } from "@/src/mcp/tools/mirror-route";

/** The findings of the tool audit of 2026-12-14, each as the case that showed it. */

describe("e-Sbírka: what a range and a section must not leave out", () => {
  it("§ 76-78 takes § 77a and § 77b with it; a list naming them is left as written", () => {
    const lettered = (label: string) => (label === "§ 77" ? ["77a", "77b"] : []);
    expect(withLetteredBetween(["§ 76", "§ 77", "§ 78"], lettered)).toEqual({
      ordered: ["§ 76", "§ 77", "§ 77a", "§ 77b", "§ 78"],
      between: ["§ 77a", "§ 77b"],
    });
    // § 77 alone, or without § 78 beside it, asks for § 77 only.
    expect(withLetteredBetween(["§ 77", "§ 80"], lettered).between).toEqual([]);
    expect(withLetteredBetween(["§ 77", "77a", "§ 78"], lettered).between).toEqual(["§ 77b"]);
  });

  it("letteredAfter reads the lettered §§ up to the next number", () => {
    const par = (label: string): EsbirkaFragment => ({ text: `§ ${label}`, kodTypuFragmentu: "Paragraf", zkracenaCitace: `§ ${label} zákona č. 262/2006 Sb.` });
    const odst = (label: string): EsbirkaFragment => ({ text: "(1) …", kodTypuFragmentu: "Odstavec_Dc", zkracenaCitace: `§ ${label} odst. 1 zákona č. 262/2006 Sb.` });
    const list = [par("77"), odst("77"), par("77a"), odst("77a"), par("77b"), par("78"), par("78a")];
    expect(letteredAfter(list, 1, 77)).toEqual(["77a", "77b"]);
    expect(letteredAfter(list, 5, 78)).toEqual(["78a"]);
    expect(letteredAfter(list, 0, 76)).toEqual([]);
  });

  it("footnote references are read from the markup, a footnote's own number is not one", () => {
    expect(footnoteRefs('zapracovává předpisy Evropské unie<a class="int_odkaz"><sup>1</sup>)</a>, a dále<sup>99b</sup>)')).toEqual(["1", "99b"]);
    expect(footnoteRefs("plocha 5 m<sup>2</sup> a více")).toEqual([]);
    expect(footnoteBlock(["1) Směrnice Rady 91/533/EHS."])).toBe("\n\nPoznámky pod čarou:\n1) Směrnice Rady 91/533/EHS.");
    expect(footnoteBlock([])).toBe("");
    expect(footnoteBlock(null)).toContain("could not be read");
  });

  it("'§ 77 odst. 4 písm. a)' reads § 77", () => {
    expect(parseSectionLabel("§ 77 odst. 4 písm. a)")).toEqual({ kind: "paragraph", value: "77" });
    expect(parseSectionLabel("114b odst. 1")).toEqual({ kind: "paragraph", value: "114b" });
    expect(parseSectionLabel("§ odst. 4")).toBeNull();
  });

  it("a repealed act says so, whatever version is read", () => {
    const repealed = { staleUrl: "/sb/1991/513/2013-07-01", type: "MINULE", to: "2013-12-31", repealed: "2014-01-01", repealedBy: "89/2012 Sb." };
    expect(notInForceNote(repealed, undefined)).toContain("REPEALED (by 89/2012 Sb.) — no longer law since 2014-01-01.");
    expect(notInForceNote(repealed, "2010-01-01")).toContain("its wording on 2010-01-01");
    expect(notInForceNote({ staleUrl: "/sb/2012/89/2026-01-01", type: "AKTUALNI" }, undefined)).toBeNull();
    // A past version asked for by date is what was asked for.
    expect(notInForceNote({ staleUrl: "/sb/2006/262/2023-01-01", type: "MINULE", to: "2023-09-30" }, "2023-06-01")).toBeNull();
    expect(notInForceNote(null, undefined)).toBeNull();
  });

  it("table cells stay apart: a band and its fee are two numbers", () => {
    const row = "<table><tbody><tr><td>5.</td><td>přes 10 000 Kč do 200 000 Kč</td><td>1 500 Kč a 40 Kč za každých započatých 1 000 Kč</td></tr></tbody></table>";
    expect(htmlToText(row, { cells: " | " })).toBe("5. | přes 10 000 Kč do 200 000 Kč | 1 500 Kč a 40 Kč za každých započatých 1 000 Kč");
    // The default is what the mirror hashes: unchanged.
    expect(htmlToText(row)).toBe("5.přes 10 000 Kč do 200 000 Kč1 500 Kč a 40 Kč za každých započatých 1 000 Kč");
  });
});

describe("esbirka_get_text through its handler", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  const CITE = "zákona č. 262/2006 Sb.";
  const par = (label: string, body: string) => [
    { kodTypuFragmentu: "Paragraf", zkracenaCitace: `§ ${label} ${CITE}`, xhtml: `<var>§ ${label}</var>`, eli: `/eli/cz/sb/2006/262/2026-01-01/dokument/norma/par_${label}` },
    { kodTypuFragmentu: "Odstavec_Dc", zkracenaCitace: `§ ${label} ${CITE}`, xhtml: body, eli: `/eli/cz/sb/2006/262/2026-01-01/dokument/norma/par_${label}/frag_1` },
  ];
  const BODY = [
    ...par("76", "Dohoda o pracovní činnosti."),
    ...par("77", 'Dohody podle zvláštního předpisu<a class="int_odkaz"><sup>7</sup>)</a>.'),
    ...par("77a", "Informování."),
    ...par("77b", "Přechod."),
    ...par("78", "Vymezení pojmů."),
  ];
  const NOTES = [
    { kodTypuFragmentu: "PPC", zkracenaCitace: `pozn. 6 ${CITE}`, xhtml: "<var><sup>6</sup>)</var> Jiný předpis.", eli: "x/poznamkypodcarou/ppc_6" },
    { kodTypuFragmentu: "PPC", zkracenaCitace: `pozn. 7 ${CITE}`, xhtml: "<var><sup>7</sup>)</var> Zákon č. 187/2006 Sb.", eli: "x/poznamkypodcarou/ppc_7" },
  ];

  async function tool(): Promise<{ handler: Handler; schema: { safeParse(value: unknown): { success: boolean } } }> {
    const { registerEsbirka } = await import("@/src/mcp/tools/esbirka");
    let handler: Handler | undefined;
    let schema: { safeParse(value: unknown): { success: boolean } } | undefined;
    registerEsbirka({
      registerTool(name: string, config: { inputSchema: typeof schema }, callback: Handler) {
        if (name === "esbirka_get_text") {
          handler = callback;
          schema = config.inputSchema;
        }
      },
    } as never);
    return { handler: handler!, schema: schema! };
  }

  /** Three fragment pages: the body, filler, the footnotes — a long act. */
  function serve(detail: Record<string, unknown> = {}): void {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = decodeURIComponent(String(input));
      if (url.includes("/sparql?")) return new Response("blocked", { status: 403 });
      if (url.includes("/historie")) return new Response(JSON.stringify({ historie: [{ datumUcinnostiZneniOd: "2026-01-01", typZneni: "AKTUALNI" }] }));
      if (url.includes("/fragmenty")) {
        const page = Number(/cisloStranky=(\d+)/.exec(url)?.[1] ?? 0);
        return new Response(JSON.stringify({ pocetStranek: 3, seznam: page === 0 ? BODY : page === 1 ? par("300", "Dále.") : NOTES }));
      }
      return new Response(JSON.stringify({ nazev: "Zákoník práce", staleUrl: "/sb/2006/262/2026-01-01", datumUcinnostiZneniOd: "2026-01-01", typZneni: "AKTUALNI", ...detail }));
    });
  }
  const base = { year: 2006, number: 262, collection: "sb", page: 1 };

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("ESBIRKA_API_KEY", "test-key");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("a range reads the lettered §§ between its ends and says so", async () => {
    serve();
    const { handler } = await tool();
    const text = (await handler({ ...base, section: "§ 76-78" })).content[0].text;
    expect(text).toContain("§ 76, § 77, § 77a, § 77b, § 78");
    expect(text).toContain("§ 77a, § 77b lie between the sections asked for — included.");
    expect(text.indexOf("Informování.")).toBeGreaterThan(text.indexOf("Dohody podle"));
    expect(text.indexOf("Informování.")).toBeLessThan(text.indexOf("Vymezení pojmů."));
  });

  it("a section brings the footnote it refers to, from the act's end", async () => {
    serve();
    const { handler } = await tool();
    const text = (await handler({ ...base, section: "§ 77" })).content[0].text;
    expect(text).toContain("Poznámky pod čarou:\n7) Zákon č. 187/2006 Sb.");
    expect(text).not.toContain("Jiný předpis.");
  });

  it("a repealed act is flagged in the answer", async () => {
    serve({ typZneni: "MINULE", datumUcinnostiZneniDo: "2013-12-31", datumZruseni: "2014-01-01", rusiciDokumentSbirky: { kodDokumentuSbirky: "89/2012 Sb." } });
    const { handler } = await tool();
    const text = (await handler({ ...base, section: "§ 76" })).content[0].text;
    expect(text).toContain("⚠ This act is REPEALED (by 89/2012 Sb.) — no longer law since 2014-01-01. The text below is");
  });

  it("date '0000-00-00' (the as-announced version) passes the schema, a wrong date does not", async () => {
    const { schema } = await tool();
    expect(schema.safeParse({ year: 2012, number: 89, date: "0000-00-00" }).success).toBe(true);
    expect(schema.safeParse({ year: 2012, number: 89, date: "2026-02-30" }).success).toBe(false);
  });
});

describe("EUR-Lex: which wording was read", () => {
  it("tells an act from a consolidated version of it", () => {
    expect(consolidationTarget("32011L0083")).toEqual({ base: "32011L0083" });
    expect(consolidationTarget("02011L0083-20220528")).toEqual({ base: "32011L0083", consolidatedOn: "2022-05-28" });
    expect(consolidationTarget("62018CJ0311")).toBeNull();
    expect(consolidationTarget("52012PC0011")).toBeNull();
  });

  it("keeps only this act's consolidations, newest first", () => {
    const rows = ["02011L0083-20180701", "02011L0083-20220528", "01999L0044-20111212", "02011L0083-20220528"].map((celex) => ({ celex: { value: celex } }));
    expect(parseConsolidations({ results: { bindings: rows } }, "32011L0083")).toEqual([
      { celex: "02011L0083-20220528", date: "2022-05-28" },
      { celex: "02011L0083-20180701", date: "2018-07-01" },
    ]);
  });

  it("the act as published points at the consolidated wording — the one applicable today", () => {
    const versions = [
      { celex: "02011L0083-20270101", date: "2027-01-01" },
      { celex: "02011L0083-20220528", date: "2022-05-28" },
    ];
    const { note, current } = consolidationNote("32011L0083", versions, "2026-12-14");
    expect(current).toBe("02011L0083-20220528");
    expect(note).toContain("FIRST PUBLISHED");
    expect(note).toContain('celex "02011L0083-20220528"');
    expect(consolidationNote("32011L0083", [], "2026-12-14").note).toContain("no consolidated version");
    expect(consolidationNote("32011L0083", null, "2026-12-14").note).toContain("could not be checked");
    expect(consolidationNote("62018CJ0311", [], "2026-12-14").note).toBe("");
  });

  it("an old consolidated version points at the newer one", () => {
    const versions = [
      { celex: "02011L0083-20220528", date: "2022-05-28" },
      { celex: "02011L0083-20180701", date: "2018-07-01" },
    ];
    expect(consolidationNote("02011L0083-20180701", versions, "2026-12-14").note).toContain('A newer consolidated version exists: celex "02011L0083-20220528"');
    expect(consolidationNote("02011L0083-20220528", versions, "2026-12-14").note).not.toContain("newer");
  });
});

describe("NALUS refusing the server", () => {
  it("a 403 is a refusal, with what still answers — not a changed form", () => {
    let thrown: unknown;
    try {
      refusedByNalus(new Response("<h1>Forbidden</h1>", { status: 403 }));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SourceError);
    expect((thrown as SourceError).kind).toBe("UPSTREAM_ERROR");
    expect((thrown as SourceError).message).toContain("HTTP 403");
    expect((thrown as SourceError).hint).toContain("contested_act_");
    const ok = new Response("ok", { status: 200 });
    expect(refusedByNalus(ok)).toBe(ok);
    expect(refusedByNalus(new Response(null, { status: 302 })).status).toBe(302);
  });
});

describe("Nejvyšší soud: the velký senát is named in a hit", () => {
  it("31 Cdo, 31 ICdo, 31 NSČR and 15 Tdo are the velký senát; 21 Cdo and 15 Cdo are not", () => {
    for (const značka of ["31 Cdo 2273/2022", "31 ICdo 36/2020", "31 NSČR 3/2021", "31 NSCR 3/2021", "15 Tdo 832/2016", "15 Tz 12/2018"]) expect(isNsGrandChamber(značka), značka).toBe(true);
    for (const značka of ["21 Cdo 4986/2010", "15 Cdo 100/2020", "3 Tdo 15/2020", "131 Cdo 1/2020", null, undefined]) expect(isNsGrandChamber(značka), String(značka)).toBe(false);
    expect(courtLabel({ source: "ns", court: "Nejvyšší soud", caseNumber: "31 Cdo 2955/2023" })).toBe("velký senát");
    expect(courtLabel({ source: "ns", court: "Nejvyšší soud", caseNumber: "21 Cdo 4986/2010" })).toBeNull();
    // A lower court's decision published in the Sbírka keeps its court.
    expect(courtLabel({ source: "ns", court: "Vrchní soud v Praze", caseNumber: "31 Cdo 1/2020" })).toBe("Vrchní soud v Praze");
  });
});
