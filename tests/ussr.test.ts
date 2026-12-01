import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  buildUssrSearchRequest,
  isUssrCaseNumber,
  isUssrCourt,
  isUssrEcli,
  parseUssrId,
  parseUssrSearch,
  ussrContentText,
  ussrDate,
  wantsUssr,
} from "@/src/sources/ussr";
import { assertSearchInput, getSkDecision, parseDecisionId, searchSkDecisions } from "@/src/sources/slovlex-judikatura";
import { SourceError } from "@/src/sources/shared/errors";
import { registerSkJudikatura, skJudikaturaSearchText } from "@/src/mcp/tools/sk-judikatura";

/**
 * Fixtures in tests/fixtures/ussr/ are LIVE captures of 2026-12-01: every
 * request one call sent — to Slov-Lex and to ustavnysud.sk — with the answer.
 * The case is the one that could not be found before: the Ústavný súd SR's
 * order of 1 July 2026, II. ÚS 378/2024, referring a question to the CJEU.
 */

interface Recording {
  requests: Array<{ url: string; body: unknown; status: number; response: unknown }>;
}
const recording = (name: string) => JSON.parse(readFileSync(path.join(__dirname, "fixtures", "ussr", `${name}.json`), "utf8")) as Recording;

const ID = "2183204c-c57a-4601-bc61-b9a9ed5c54f9";
let sent: Array<{ url: string; body: unknown }> = [];

function replay(name: string): void {
  const { requests } = recording(name);
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : null;
      sent.push({ url: String(url), body });
      const hit = requests.find((item) => item.url === String(url) && JSON.stringify(item.body) === JSON.stringify(body));
      if (!hit) return new Response(`not recorded: ${String(url)} ${JSON.stringify(body)}`, { status: 500 });
      const text = typeof hit.response === "string" ? hit.response : JSON.stringify(hit.response);
      // 204 carries no body.
      return new Response(hit.status === 204 ? null : text, { status: hit.status, headers: { "content-type": "application/json" } });
    }),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("which search belongs to the Ústavný súd SR", () => {
  it("knows the court's marks, ECLIs and names", () => {
    for (const mark of ["II. ÚS 378/2024", "PL. ÚS 21/2014", "I.ÚS 132/93", "ii.us 378/2024", "ÚS 378/2024", "IV. US 12/2020"]) expect(isUssrCaseNumber(mark), mark).toBe(true);
    for (const mark of ["6 Cdo 138/2016", "30Ek/2848/2026", "3Obdo/27/2018", "1Sžk/15/2019", undefined]) expect(isUssrCaseNumber(mark), String(mark)).toBe(false);
    expect(isUssrEcli("ECLI:SK:USSR:2026:2.US.378.2024.1")).toBe(true);
    expect(isUssrEcli("ECLI:SK:OSBB:2026:6126457003.1")).toBe(false);
    for (const court of ["us", "ÚS", "USSR", "Ústavný súd", "Ústavný súd SR", "Ústavný súd Slovenskej republiky"]) expect(isUssrCourt(court), court).toBe(true);
    for (const court of ["ns", "nss", "Krajský súd v Bratislave", "sud_100"]) expect(isUssrCourt(court), court).toBe(false);
    expect(wantsUssr({ caseNumber: "II. ÚS 378/2024" })).toBe(true);
    expect(wantsUssr({ court: "ns", caseNumber: "6 Cdo 138/2016" })).toBe(false);
  });

  it("reads its ids and its month-first dates", () => {
    expect(parseUssrId(`us:${ID}`)).toBe(ID);
    expect(parseUssrId(`https://www.ustavnysud.sk/docDownload/${ID}`)).toBe(ID);
    expect(parseUssrId(ID)).toBeNull();
    expect(parseDecisionId(`us:${ID.toUpperCase()}`)).toEqual({ kind: "ustavny", id: ID });
    // A bare uuid stays a judikát, as before.
    expect(parseDecisionId(ID)).toEqual({ kind: "judikat", id: ID });
    expect(ussrDate("07/01/2026 00:00:00")).toBe("2026-07-01");
    expect(ussrDate("11/18/2026 00:00:00")).toBe("2026-11-18");
    expect(ussrDate(null)).toBeUndefined();
  });
});

describe("the search request", () => {
  it("is the one the court's page sends: filters ANDed, an offset, no sort", () => {
    const { url, body } = buildUssrSearchRequest({ caseNumber: " II. ÚS 378/2024 ", query: '"štátne občianstvo"', ecli: "ECLI:SK:USSR:2026:2.US.378.2024.1", dateFrom: "2026-01-01" }, 3, 20);
    expect(url).toBe("https://www.ustavnysud.sk/o/v1/dms/search");
    expect(body).toMatchObject({ docType: "USSR_DECISION_MK", start: 40, pageSize: 20, facets: [], clustering: false });
    expect((body.searchFilter as { filterNameValue: unknown[] }).filterNameValue).toEqual([
      { type: "STRING", fieldName: "mkRSAPNumberOfFileNorm", fieldValue: "II. ÚS 378/2024" },
      { type: "STRING", fieldName: "mkECLI", fieldValue: "ECLI:SK:USSR:2026:2.US.378.2024.1" },
      { type: "FULLTEXT", fieldValue: '"štátne občianstvo"' },
      { type: "DATE_RANGE", fieldName: "mkDateOfDecision", fieldValue: { FROM: "2026-01-01", TO: null } },
    ]);
  });

  it("asks for everything decided up to today when no criterion is given", () => {
    // An empty filter list finds nothing on the court's site.
    const { body } = buildUssrSearchRequest({ court: "us" }, 1, 10, new Date("2026-12-01T09:00:00Z"));
    expect((body.searchFilter as { filterNameValue: unknown[] }).filterNameValue).toEqual([
      { type: "DATE_RANGE", fieldName: "mkDateOfDecision", fieldValue: { FROM: null, TO: "2026-12-01" } },
    ]);
  });

  it("refuses the filters only the všeobecné súdy have, and another court", () => {
    const kind = (run: () => void) => {
      try {
        run();
      } catch (error) {
        return (error as SourceError).kind;
      }
      return "no error";
    };
    expect(kind(() => assertSearchInput({ database: "ustavny", appliesAct: "460/1992" }))).toBe("INPUT_INVALID");
    expect(kind(() => assertSearchInput({ database: "ustavny", nature: "Zrušujúce" }))).toBe("INPUT_INVALID");
    expect(kind(() => assertSearchInput({ database: "ustavny", court: "ns" }))).toBe("INPUT_INVALID");
    expect(kind(() => assertSearchInput({ database: "ustavny", court: "us", ecli: "ECLI:SK:USSR:2026:2.US.378.2024.1", query: "občianstvo" }))).toBe("no error");
  });

  it("treats a changed answer as drift, not as nothing found", () => {
    expect(() => parseUssrSearch({ error: "x" }, 1, 20)).toThrow(/result list/);
    expect(parseUssrSearch({ numFound: 0, documents: [] }, 1, 20)).toMatchObject({ database: "ustavny", total: 0, hits: [] });
  });
});

describe("the decision that could not be found (II. ÚS 378/2024)", () => {
  it("comes from the court's own database when the Zbierka has nothing", async () => {
    replay("judikaty-us-II-US-378-2024");
    const result = await searchSkDecisions({ database: "judikaty", court: "us", caseNumber: "II. ÚS 378/2024" }, 1, 20);
    // Slov-Lex first (as asked), then ustavnysud.sk.
    expect(sent.map((item) => new URL(item.url).hostname)).toEqual(["api-gateway.slov-lex.sk", "www.ustavnysud.sk"]);
    expect(result.database).toBe("ustavny");
    expect(result.total).toBe(1);
    expect(result.hits[0]).toEqual({
      id: `us:${ID}`,
      case_number: "II. ÚS 378/2024",
      court: "Ústavný súd SR",
      judge: "Peter Straka",
      type: "Uznesenie o prerušení konania",
      title: "prerušuje; predkladá Súdnemu dvoru EÚ — konanie o sťažnostiach fyzických osôb alebo právnických osôb",
      decided: "2026-07-01",
      url: `https://www.ustavnysud.sk/docDownload/${ID}`,
    });
    const text = skJudikaturaSearchText(result, { page: 1, limit: 20 });
    expect(text).toContain("holds the Ústavný súd SR only to 2014");
    expect(text).toContain("Ústavný súd SR, ustavnysud.sk");
    expect(text).toContain(`sk_judikatura_get_decision {id: "us:${ID}"}`);
  });

  it("is read whole: record, výsledok, právoplatnosť and the text in paragraphs", async () => {
    replay("decision-II-US-378-2024");
    const decision = await getSkDecision(`us:${ID}`);
    expect(decision).toMatchObject({
      kind: "ustavny",
      id: `us:${ID}`,
      case_number: "II. ÚS 378/2024",
      court: "Ústavný súd SR",
      judge: "Peter Straka",
      type: "Uznesenie o prerušení konania",
      ecli: "ECLI:SK:USSR:2026:2.US.378.2024.1",
      decided: "2026-07-01",
      legal_force: "2026-08-11",
      result: "prerušuje; predkladá Súdnemu dvoru EÚ",
      format: "html",
    });
    expect(decision.references).toContain("Ústava Slovenskej republiky čl. 19 ods. 2");
    expect(decision.document?.url).toBe(`https://www.ustavnysud.sk/docDownload/${ID}`);
    expect(decision.text).toContain("II. ÚS 378/2024-61");
    expect(decision.text).toContain("Zmluvy o fungovaní Európskej únie");
    // The PDF's line breaks are gone: point 37 is one paragraph, and point 39 starts its own.
    expect(decision.text).toMatch(/\n37\. Pretože sa ústavný súd rozhodol podať návrh na začatie prejudiciálneho konania pred Súdnym dvorom, rozhodol týmto uznesením/);
    expect(decision.text).toMatch(/uplatniť\.\n39\. Ústavný súd uviedol skutkový stav/);
    // Anonymised names are marked, not left as runs of spaces.
    expect(decision.text).toContain("sťažovateľa […]");
    expect(decision.text).not.toMatch(/ {3,}/);
  });

  it("answers NOT_FOUND for an id the court does not have", async () => {
    replay("decision-unknown");
    await expect(getSkDecision("us:00000000-0000-0000-0000-000000000000")).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });

  it("says a document without a text rendition is a scan and gives the PDF", () => {
    expect(ussrContentText(null)).toBe("");
    expect(ussrContentText({ content: "" })).toBe("");
  });
});

describe("searching the court directly", () => {
  it("goes there for one of its marks without being told the database, and lists separate opinions as their own hits", async () => {
    replay("search-PL-US-21-2014");
    const result = await searchSkDecisions({ caseNumber: "PL. ÚS 21/2014" }, 1, 5);
    expect(sent).toHaveLength(1);
    expect(new URL(sent[0].url).hostname).toBe("www.ustavnysud.sk");
    expect(result.total).toBe(6);
    expect(result.totalPages).toBe(2);
    expect(result.hits.map((hit) => [hit.type, hit.decided])).toEqual([
      ["Nález", "2019-01-30"],
      ["Odlišné stanovisko k výroku", "2019-01-30"],
      ["Odlišné stanovisko k výroku", "2019-01-30"],
      ["Odlišné stanovisko k výroku", "2019-01-30"],
      ["Uznesenie z predbežného prerokovania", "2014-09-17"],
    ]);
    expect(result.note).toBeUndefined();
  });

  it("pages by offset and searches full text with dates", async () => {
    replay("search-fulltext-page2");
    const result = await searchSkDecisions({ court: "us", query: '"štátne občianstvo" manželstvo', dateFrom: "2026-01-01" }, 2, 3);
    expect(sent[0].body).toMatchObject({ start: 3, pageSize: 3 });
    expect(result.page).toBe(2);
    expect(result.hits.some((hit) => hit.case_number === "II. ÚS 378/2024")).toBe(true);
  });

  it("says how to search when nothing matches", async () => {
    replay("search-none");
    const result = await searchSkDecisions({ database: "ustavny", caseNumber: "II. ÚS 999999/2024" }, 1, 20);
    expect(result.total).toBe(0);
    expect(skJudikaturaSearchText(result, { page: 1, limit: 20 })).toContain("No decision of the Ústavný súd SR matched");
  });
});

describe("the tools", () => {
  type Result = { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
  const tools: Record<string, (args: Record<string, unknown>) => Promise<Result>> = {};
  registerSkJudikatura({ registerTool: (name: string, _config: unknown, handler: (args: Record<string, unknown>) => Promise<Result>) => void (tools[name] = handler) } as never);

  it("sk_judikatura_search finds it with the call that used to return nothing", async () => {
    replay("judikaty-us-II-US-378-2024");
    const result = await tools.sk_judikatura_search({ database: "judikaty", court: "us", case_number: "II. ÚS 378/2024", limit: 20, page: 1 });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("II. ÚS 378/2024 — Ústavný súd SR (Uznesenie o prerušení konania) 2026-07-01");
    expect(result.structuredContent).toMatchObject({ total: 1, count: 1 });
  });

  it("sk_judikatura_get_decision prints the court's record above the text", async () => {
    replay("decision-II-US-378-2024");
    const result = await tools.sk_judikatura_get_decision({ id: `us:${ID}`, page: 1 });
    const text = result.content[0].text;
    expect(text).toContain("II. ÚS 378/2024 — Ústavný súd SR — Uznesenie o prerušení konania — 2026-07-01");
    expect(text).toContain("Výsledok: prerušuje; predkladá Súdnemu dvoru EÚ");
    expect(text).toContain("Právoplatnosť: 2026-08-11");
    expect(text).toContain("ECLI: ECLI:SK:USSR:2026:2.US.378.2024.1");
    expect(result.structuredContent).toMatchObject({ kind: "ustavny", case_number: "II. ÚS 378/2024" });
  });
});
