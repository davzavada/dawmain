import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  DETAILS_DEFAULT,
  caseUrl,
  detailPlan,
  formatCaseNumber,
  getInfosoudCase,
  isoOfCzechDate,
  parseCaseNumber,
  parseEvents,
  requestBody,
  resetInfosoudCache,
  resolveCourt,
  summarize,
} from "@/src/sources/infosoud";
import {
  ATTRIBUTE_LABELS,
  EVENT_LABELS,
  INFOSOUD_COURTS,
  INFOSOUD_HEARING_REGISTERS,
  INFOSOUD_REGISTERS,
} from "@/src/sources/infosoud-data";
import { JUSTICE_COURT_CODES } from "@/src/sources/justice";
import { SourceError } from "@/src/sources/shared/errors";
import { resetUpstreamLimits } from "@/src/sources/shared/limits";
import { eventsTable, infosoudCaseText, registerInfosoud } from "@/src/mcp/tools/infosoud";

/**
 * Fixtures in tests/fixtures/infosoud/ are LIVE captures of 2026-12-01:
 * zaznamy/*.json — every request the client sent for one case and the API's
 * answer to it; ciselniky/*.json — the API's court and register lists and
 * the labels of the infosoud.gov.cz web application; rizeni/*.json — further
 * cases as the research script stored them.
 */

const dir = path.join(__dirname, "fixtures", "infosoud");
const json = (...parts: string[]) => JSON.parse(readFileSync(path.join(dir, ...parts), "utf8"));

interface Recording {
  call: { case_number: string; court?: string; full: boolean };
  requests: Array<{ path: string; body: Record<string, string>; status: number; response: unknown }>;
}
const recording = (name: string) => json("zaznamy", `${name}.json`) as Recording;

const TODAY = new Date("2026-12-01T10:00:00Z");
let sent: Array<{ path: string; body: Record<string, string> }> = [];

/** Answer every request from the recording; one it does not hold fails the test loudly. */
function replay(name: string): void {
  const { requests } = recording(name);
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const pathname = new URL(url).pathname.replace("/api/v1", "");
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
      sent.push({ path: pathname, body });
      const hit = requests.find((item) => item.path === pathname && JSON.stringify(item.body) === JSON.stringify(body));
      if (!hit) return new Response(JSON.stringify({ status: 500, message: `not recorded: ${pathname} ${JSON.stringify(body)}` }), { status: 500 });
      return new Response(JSON.stringify(hit.response), { status: hit.status, headers: { "content-type": "application/json" } });
    }),
  );
}

const kindOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof SourceError ? error.kind : String(error);
  }
  return "no error";
};

beforeEach(() => {
  resetInfosoudCache();
  // No pacing in tests: the recorded answers arrive at once.
  resetUpstreamLimits({}, { infoSoud: 0 });
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetUpstreamLimits();
});

describe("parseCaseNumber", () => {
  it("reads the značka however it is written", () => {
    const want = { senate: 1, register: "T", number: 64, year: 2024 };
    for (const text of ["1 T 64/2024", "1T64/2024", "1T 64/2024", "1 T64/2024", " 1 T 64 / 2024 ", "sp. zn. 1 T 64/2024", "sp.zn. 1 T 64/2024"]) {
      expect(parseCaseNumber(text), text).toEqual(want);
    }
  });

  it("drops the číslo listu of a číslo jednací and the diacritics of the prefix", () => {
    expect(parseCaseNumber("č. j. 74 Cm 72/2020-166")).toEqual({ senate: 74, register: "CM", number: 72, year: 2020 });
    expect(parseCaseNumber("čj. 16 C 220/2020 – 53")).toEqual({ senate: 16, register: "C", number: 220, year: 2020 });
  });

  it("reads registers of several words, with diacritics, and a značka without a senate", () => {
    expect(parseCaseNumber("3 P a Nc 53/2026")).toEqual({ senate: 3, register: "P A NC", number: 53, year: 2026 });
    expect(parseCaseNumber("3 P.A.NC 53/2026").register).toBe("P A NC");
    expect(parseCaseNumber("29 NSČR 12/2020").register).toBe("NSCR");
    expect(parseCaseNumber("EPR 172039/2020")).toEqual({ senate: 0, register: "EPR", number: 172039, year: 2020 });
    expect(parseCaseNumber("Cdo 961/2023").senate).toBe(0);
  });

  it("reads a two-digit year as this or the last century", () => {
    expect(parseCaseNumber("21 Cdo 1000/23", TODAY).year).toBe(2023);
    expect(parseCaseNumber("5 C 10/98", TODAY).year).toBe(1998);
  });

  it("refuses what is not a značka, and registers infoSoud does not keep", () => {
    expect(kindOf(() => parseCaseNumber("nějaký text"))).toBe("INPUT_INVALID");
    expect(kindOf(() => parseCaseNumber("16 C 220/2020 Okresní soud v Břeclavi"))).toBe("INPUT_INVALID");
    expect(kindOf(() => parseCaseNumber("2 As 15/2020"))).toBe("INPUT_INVALID");
    expect(kindOf(() => parseCaseNumber("II. ÚS 378/2024"))).toBe("INPUT_INVALID");
  });

  it("writes the značka back the way lawyers do", () => {
    expect(formatCaseNumber(parseCaseNumber("28 CO 207/2021"))).toBe("28 Co 207/2021");
    expect(formatCaseNumber(parseCaseNumber("3 p a nc 53/2026"))).toBe("3 P a Nc 53/2026");
    expect(formatCaseNumber(parseCaseNumber("0 CDO 961/2023"))).toBe("Cdo 961/2023");
    expect(formatCaseNumber(parseCaseNumber("29 nscr 12/2020"))).toBe("29 NSČR 12/2020");
  });
});

describe("the lists match the captured API", () => {
  it("has every court of the API's two lists, by code and name", () => {
    const live = [...json("ciselniky", "organizace-lov.json"), ...json("ciselniky", "organizace-podrizene-lov.json")] as Array<{ kod: string; nazev: string }>;
    expect(INFOSOUD_COURTS.map((court) => [court.code, court.name])).toEqual(live.map((court) => [court.kod, court.nazev]));
    expect(INFOSOUD_COURTS).toHaveLength(96);
  });

  it("has the API's registers", () => {
    const codes = (name: string) => (json("ciselniky", name) as Array<{ kod: string } | string>).map((item) => (typeof item === "string" ? item : item.kod));
    expect([...INFOSOUD_REGISTERS]).toEqual(codes("druh-rizeni.json").sort());
    expect([...INFOSOUD_HEARING_REGISTERS]).toEqual([...new Set(codes("druh-jednani.json"))].sort());
  });

  it("labels the events and attributes as the web application does", () => {
    const texts = json("ciselniky", "texty-aplikace.json") as { udalost: Record<string, unknown>; atribut: Record<string, unknown> };
    for (const [code, label] of Object.entries(texts.udalost)) if (typeof label === "string") expect(EVENT_LABELS[code], code).toBe(label);
    for (const [code, label] of Object.entries(texts.atribut)) if (typeof label === "string") expect(ATTRIBUTE_LABELS[code], code).toBe(label);
    expect(EVENT_LABELS.ST_VEC_PUK).toBe("Datum pravomocného ukončení věci");
    expect(ATTRIBUTE_LABELS.ROZH_D_PM).toBe("Datum právní moci");
  });

  it("pairs every justice.cz court code with exactly one court", () => {
    for (const code of JUSTICE_COURT_CODES) {
      if (code === "NS" || code === "NSS" || code === "US") continue;
      expect(INFOSOUD_COURTS.filter((court) => court.justice.includes(code)), code).toHaveLength(1);
    }
  });
});

describe("resolveCourt", () => {
  const code = (input: string | undefined, register = "C") => {
    const ref = resolveCourt(input, register);
    return ref.kind === "ns" ? "NS" : ref.court.code;
  };

  it("reads infoSoud codes, justice.cz codes and the Nejvyšší soud", () => {
    expect(code("OSSCEDC")).toBe("OSSCEDC");
    expect(code("osdc")).toBe("OSSCEDC");
    expect(code("KSBR")).toBe("KSJIMBM");
    expect(code("MSBR")).toBe("OSJIMBM");
    expect(code("MSPH")).toBe("MSPHAAB");
    expect(code("NS")).toBe("NS");
    expect(code("Nejvyšší soud")).toBe("NS");
    expect(code("NSJIMBM")).toBe("NS");
  });

  it("does not pair the two code sets by their letters", () => {
    // justice.cz OSBR is Beroun; the infoSoud code ending in BR is Bruntál.
    expect(code("OSBR")).toBe("OSSTCBE");
    expect(code("OSBU")).toBe("OSSEMBR");
    expect(code("OSKD")).toBe("OSSTCKL");
    expect(code("OSKT")).toBe("OSZPCKT");
  });

  it("files a pobočka under its main court", () => {
    expect(code("KSOSOL", "CO")).toBe("KSSEMOS");
    expect(code("KSSEMOC", "CO")).toBe("KSSEMOS");
    expect(code("OSKIHA")).toBe("OSSEMKA");
    expect(code("Krajský soud v Ostravě, pobočka Olomouc", "CO")).toBe("KSSEMOS");
    expect(code("Krajský soud v Hradci Králové – pobočka v Pardubicích", "CO")).toBe("KSVYCHK");
    expect(code("Okresní soud v Bruntále, pobočka Krnov")).toBe("OSSEMBR");
  });

  it("reads the court's name in either case, with or without diacritics", () => {
    expect(code("Okresní soud v Břeclavi")).toBe("OSJIMBV");
    expect(code("okresni soud breclav")).toBe("OSJIMBV");
    expect(code("OS Děčín")).toBe("OSSCEDC");
    expect(code("Okresní soud v Písku")).toBe("OSJICPI");
    expect(code("Okresní soud Písek")).toBe("OSJICPI");
    expect(code("Okresní soud v Kutné Hoře")).toBe("OSSTCKH");
    expect(code("Obvodní soud pro Prahu 5")).toBe("OSPHA05");
    expect(code("Obvodní soud pro Prahu 1")).toBe("OSPHA01");
    expect(code("Obvodní soud pro Prahu 10")).toBe("OSPHA10");
    expect(code("Okresní soud Praha-východ")).toBe("OSSTCPY");
    expect(code("Okresní soud v Ústí nad Orlicí")).toBe("OSVYCUO");
    expect(code("Okresní soud v Ústí nad Labem")).toBe("OSSCEUL");
    expect(code("Krajský soud v Ústí nad Labem", "CO")).toBe("KSSCEUL");
    expect(code("Krajský soud v Brně", "CO")).toBe("KSJIMBM");
    expect(code("Městský soud v Brně")).toBe("OSJIMBM");
    expect(code("Městský soud v Praze", "CO")).toBe("MSPHAAB");
    expect(code("Krajský soud v Praze", "CO")).toBe("KSSTCAB");
    expect(code("Vrchní soud v Praze", "CMO")).toBe("VSPHAAB");
    expect(code("Vrchní soud v Olomouci", "CMO")).toBe("VSSEMOL");
    expect(code("Okresní soud Plzeň-město")).toBe("OSZPCPM");
    expect(code("Krajský soud v Plzni", "CO")).toBe("KSZPCPM");
  });

  it("every court resolves from its own name and from the name decisions use", () => {
    for (const court of INFOSOUD_COURTS) {
      for (const name of [court.name, ...court.locative]) expect(code(name), name).toBe(court.code);
    }
  });

  it("names the candidates when a name fits several courts or none", () => {
    let message = "";
    try {
      resolveCourt("Brno", "C");
    } catch (error) {
      message = `${(error as SourceError).message} ${(error as SourceError).hint}`;
    }
    expect(message).toContain("KSJIMBM");
    expect(message).toContain("OSJIMBM");
    expect(kindOf(() => resolveCourt("Okresní soud v Neexistově", "C"))).toBe("INPUT_INVALID");
    expect(kindOf(() => resolveCourt("Praha", "C"))).toBe("INPUT_INVALID");
  });

  it("needs a court, except for a register only the Nejvyšší soud keeps", () => {
    expect(kindOf(() => resolveCourt(undefined, "C"))).toBe("INPUT_INVALID");
    expect(kindOf(() => resolveCourt("  ", "CO"))).toBe("INPUT_INVALID");
    for (const register of ["CDO", "ODO", "TDO", "TZ", "NSCR", "ICDO", "NCU"]) expect(code(undefined, register)).toBe("NS");
  });

  it("says that the NSS and the ÚS are not in infoSoud", () => {
    expect(kindOf(() => resolveCourt("NSS", "C"))).toBe("INPUT_INVALID");
    expect(kindOf(() => resolveCourt("Nejvyšší správní soud", "C"))).toBe("INPUT_INVALID");
    expect(kindOf(() => resolveCourt("Ústavní soud", "C"))).toBe("INPUT_INVALID");
  });
});

describe("the request", () => {
  it("sends the four fields as strings and one court selector", () => {
    expect(requestBody(parseCaseNumber("16 C 220/2020"), resolveCourt("OSBV", "C"))).toEqual({ cisloSenatu: "16", druhVeci: "C", bcVec: "220", rocnik: "2020", okresniSoud: "OSJIMBV" });
    expect(requestBody(parseCaseNumber("28 Co 207/2021"), resolveCourt("KSBR", "CO"))).toEqual({ cisloSenatu: "28", druhVeci: "CO", bcVec: "207", rocnik: "2021", druhOrganizace: "KSJIMBM" });
    expect(requestBody(parseCaseNumber("Cdo 961/2023"), { kind: "ns" })).toEqual({ cisloSenatu: "0", druhVeci: "CDO", bcVec: "961", rocnik: "2023", typOrganizace: "NEJVYSSI" });
    // Městský soud v Brně is a first-instance court: it goes in okresniSoud.
    expect(requestBody(parseCaseNumber("47 C 216/2019"), resolveCourt("MSBR", "C")).okresniSoud).toBe("OSJIMBM");
  });

  it("links the page of the case", () => {
    expect(caseUrl(parseCaseNumber("16 C 220/2020"), resolveCourt("OSBV", "C"))).toBe(
      "https://infosoud.gov.cz/InfoSoud/detail-rizeni?cisloSenatu=16&druhVeci=C&bcVec=220&rocnik=2020&okresniSoud=OSJIMBV",
    );
  });
});

describe("a case that became final after an appeal (16 C 220/2020, OS Břeclav)", () => {
  it("says so, with the dates, the appeals and the appellate značka", async () => {
    replay("breclav-16C220-2020");
    const record = await getInfosoudCase({ caseNumber: "16 C 220/2020", court: "Okresní soud v Břeclavi", full: true }, TODAY);
    expect(record.court).toBe("Okresní soud Břeclav");
    expect(record.courtCode).toBe("OSJIMBV");
    expect(record.superiorCourt).toBe("Krajský soud Brno");
    expect(record.state).toBe("Odškrtnutá - evidenčně ukončená věc");
    expect(record.intake).toContain("Platební rozkaz");
    expect(record.events).toHaveLength(13);
    expect(record.detailsFailed).toBe(0);

    const summary = summarize(record, TODAY);
    expect(summary.legalForce).toEqual(["2022-09-14"]);
    expect(summary.reopenedOn).toBeUndefined();
    expect(summary.subject).toBe("39.740 Kč s příslušenstvím");
    expect(summary.previousCase).toBe("0 EPR 172039/2020");
    expect(summary.remediesFiled).toBe(2);
    expect(summary.remediesResolved).toBe(2);
    expect(summary.remedies.map((remedy) => [remedy.filed, remedy.kind, remedy.resolved, remedy.resolvedOn])).toEqual([
      ["2021-11-01", "Odvolání proti rozhodnutí", true, "2022-06-30"],
      ["2021-11-09", "Odvolání proti rozhodnutí", true, "2022-06-30"],
    ]);
    expect(summary.remedies[0].against).toBe("rozsudek ze dne 2021-09-27");
    expect(summary.remedies[0].result).toContain("bylo potvrzeno");
    expect(summary.elsewhere).toEqual([
      { label: "Řízení o opravném prostředku u krajského a vrchního soudu", caseNumber: "28 Co 207/2021", court: "Krajský soud Brno", courtCode: "KSJIMBM", since: "2021-12-22" },
    ]);
    expect(summary.decisions).toEqual([{ date: "2021-09-27", type: "Rozsudek", result: undefined, final: true, legalForce: undefined, setAside: false, detailRead: true }]);

    const text = infosoudCaseText(record, summary);
    expect(text).toContain("Právní moc: věc pravomocně skončena 2022-09-14");
    expect(text).toContain('infosoud_get_case {case_number: "28 Co 207/2021", court: "KSJIMBM"}');
    expect(text).toContain("| Datum | Událost | Podrobnosti |");
    expect(text).toContain("| 2022-09-14 | Datum pravomocného ukončení věci |");
    expect(text).toContain("| 2021-12-22 | Řízení o opravném prostředku u krajského a vrchního soudu | → 28 Co 207/2021, Krajský soud Brno");
    expect(text).toContain("Údaje platné k 2026-12-01 07:39");
    expect(text).toContain("https://infosoud.gov.cz/InfoSoud/detail-rizeni?");
    // One row per event, in the court's order.
    expect(eventsTable(record.events)).toHaveLength(13 + 2);
  });

  it("by default reads only the telling details, and one lookup serves a repeated call", async () => {
    replay("breclav-16C220-2020");
    const record = await getInfosoudCase({ caseNumber: "16 C 220/2020", court: "OSBV" }, TODAY);
    // řízení + zahájení, rozhodnutí, two opravné prostředky, vyřízení věci
    expect(sent.map((item) => item.body.druhUdalosti ?? "řízení")).toEqual(expect.arrayContaining(["řízení", "ZAHAJ_RIZ", "VYD_ROZH", "POD_OP_PR", "ST_VEC_VYR"]));
    expect(sent).toHaveLength(6);
    expect(record.detailsLeft).toBe(13 - 5);
    expect(summarize(record, TODAY).legalForce).toEqual(["2022-09-14"]);
    await getInfosoudCase({ caseNumber: "sp. zn. 16 C 220/2020", court: "Okresní soud Břeclav" }, TODAY);
    expect(sent).toHaveLength(6);
  });
});

describe("a case under appeal (1 T 64/2024, OS Děčín)", () => {
  it("records no právní moc and one remedy still pending", async () => {
    replay("decin-1T64-2024");
    const record = await getInfosoudCase({ caseNumber: "1T64/2024", court: "OSDC", full: true }, TODAY);
    const summary = summarize(record, TODAY);
    expect(summary.legalForce).toEqual([]);
    expect(summary.remediesFiled).toBe(2);
    expect(summary.remediesResolved).toBe(1);
    expect(summary.remedies.map((remedy) => [remedy.filed, remedy.kind, remedy.resolved])).toEqual([
      ["2025-11-10", "Stížnost proti usnesení", true],
      ["2026-05-05", "Odvolání proti rozhodnutí", false],
    ]);
    expect(summary.elsewhere.map((item) => item.caseNumber)).toEqual(["6 To 436/2025", "4 To 225/2026"]);
    expect(summary.decisions.at(-1)).toMatchObject({ date: "2026-04-10", type: "Rozsudek", result: "Uznání viny rozsudkem nebo trestním příkazem", final: true });
    // Hearings that took place are in the table, not among the hearings ahead.
    expect(summary.hearings).toEqual([]);

    const text = infosoudCaseText(record, summary);
    expect(text).toContain("Právní moc: infoSoud ji NEEVIDUJE");
    expect(text).toContain("NEVYŘÍZEN");
    expect(text).toContain("ZRUŠENO");
    expect(text).toContain("Jednací síň: 1. nadzemní podlaží, č. dv. 112");
  });
});

describe("právní moc of a decision, and remedies after it (4 C 372/2021, OS Praha 5)", () => {
  it("reads the date from the decision's detail", async () => {
    replay("praha5-4C372-2021");
    const record = await getInfosoudCase({ caseNumber: "4 C 372/2021", court: "Obvodní soud pro Prahu 5", full: true }, TODAY);
    const summary = summarize(record, TODAY);
    expect(summary.legalForce).toEqual(["2023-11-16"]);
    expect(summary.decisions.find((decision) => decision.date === "2023-05-31")?.legalForce).toBe("2023-11-16");
    // A dovolání and a later odvolání followed the právní moc of the case.
    expect(summary.remedies.filter((remedy) => remedy.filed > "2023-11-16").map((remedy) => remedy.kind)).toEqual(["Dovolání", "Odvolání proti rozhodnutí"]);
    expect(summary.remedies.find((remedy) => remedy.kind === "Dovolání")?.resolved).toBe(false);
    expect(infosoudCaseText(record, summary)).toContain("rozsudek ze dne 2023-05-31: právní moc 2023-11-16");
  });
});

describe("the Nejvyšší soud and an appellate court", () => {
  it("needs no court for a Cdo značka and reads how the dovolání ended", async () => {
    replay("ns-Cdo961-2023");
    const record = await getInfosoudCase({ caseNumber: "Cdo 961/2023", full: true }, TODAY);
    expect(sent[0].body).toEqual({ cisloSenatu: "0", druhVeci: "CDO", bcVec: "961", rocnik: "2023", typOrganizace: "NEJVYSSI" });
    expect(record.courtType).toBe("ns");
    expect(record.courtCode).toBe("NS");
    expect(record.state).toBeUndefined();
    const summary = summarize(record, TODAY);
    expect(summary.disposal).toBe("Odmítnuto");
    expect(summary.previousCase).toBe("6 CMO 238/2021");
    const text = infosoudCaseText(record, summary);
    expect(text).toContain("Způsob vyřízení: Odmítnuto");
    expect(text).toContain("| 2023-03-27 | Došlo Nejvyššímu soudu |");
    expect(text).toContain("Složení senátu: JUDr. Filip Cileček, Mgr. Ing. David Bokr, JUDr. Marek Doležal");
  });

  it("finds a pobočka's case at the main court and points to the dovolání", async () => {
    replay("ks-ostrava-69Co147-2022");
    const record = await getInfosoudCase({ caseNumber: "69 Co 147/2022", court: "Krajský soud v Ostravě, pobočka Olomouc", full: true }, TODAY);
    expect(sent[0].body.druhOrganizace).toBe("KSSEMOS");
    const summary = summarize(record, TODAY);
    expect(summary.disposal).toBe("Rozhodnutí soudu I. stupně potvrzeno");
    expect(summary.elsewhere).toEqual([{ label: "Řízení o opravném prostředku na Nejvyšším soudu ČR", caseNumber: "Cdo 3590/2022", court: "Nejvyšší soud", courtCode: "NS", since: "2022-11-25" }]);
    const text = infosoudCaseText(record, summary);
    expect(text).toContain('infosoud_get_case {case_number: "Cdo 3590/2022", court: "NS"}');
    expect(text).toContain("právní moc věci eviduje soud prvního stupně (předcházející věc 103 C 30/2018)");
  });
});

describe("what infoSoud does not have", () => {
  it("answers NOT_FOUND for a značka the court does not have", async () => {
    replay("neexistuje-16C330-2026");
    await expect(getInfosoudCase({ caseNumber: "16 C 330/2026", court: "OSBV" }, TODAY)).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });

  it("reads an EPR case without asking for details the API cannot give", async () => {
    replay("epr-172039-2020");
    const record = await getInfosoudCase({ caseNumber: "EPR 172039/2020", court: "OSBV", full: true }, TODAY);
    expect(sent).toHaveLength(1);
    expect(record.events.map((event) => event.code)).toEqual(["ZAHAJ_RIZ", "VYD_ROZH", "ST_VEC_VYR", "PREVD_SPIS", "ST_VEC_ODS"]);
    expect(record.events.every((event) => event.other === undefined)).toBe(true);
  });

  it("reports a changed answer as drift, not as an empty case", () => {
    expect(kindOf(() => parseEvents({ stav: "x" }, parseCaseNumber("16 C 220/2020")))).toBe("PARSE_DRIFT");
  });
});

describe("the research captures", () => {
  const stored = (name: string) => json("rizeni", `${name}.json`) as { rizeni: Record<string, unknown> };

  it("reads a case that came back to life and became final again (47 C 216/2019, MS Brno)", () => {
    const cn = parseCaseNumber("47 C 216/2019");
    const events = parseEvents(stored("47C216_2019_OSJIMBM").rizeni, cn);
    expect(events).toHaveLength(40);
    expect(events.filter((event) => event.other).map((event) => event.other!.caseNumber)).toEqual(
      expect.arrayContaining(["37 Nc 4/2020", "37 Co 75/2021", "37 Co 254/2021", "37 Co 100/2022"]),
    );
    const summary = summarize({ caseNumber: "47 C 216/2019", court: "", courtCode: "OSJIMBM", courtType: "os", events, related: [], url: "", detailsLeft: 0, detailsFailed: 0 }, TODAY);
    expect(summary.legalForce).toEqual(["2024-08-27"]);
    // It was reopened on 2023-03-21, before the právní moc that stands.
    expect(summary.reopenedOn).toBeUndefined();
  });

  it("flags a case reopened after its last právní moc", () => {
    const event = (code: string, date: string) => ({ code, label: code, order: 1, date, cancelled: false });
    const summary = summarize(
      { caseNumber: "1 C 1/2020", court: "", courtCode: "X", courtType: "os", events: [event("ST_VEC_PUK", "2022-01-10"), event("ST_VEC_OBZ", "2023-05-02")], related: [], url: "", detailsLeft: 0, detailsFailed: 0 },
      TODAY,
    );
    expect(summary.reopenedOn).toBe("2023-05-02");
  });

  it("reads a register of several words (3 P a Nc 53/2026)", () => {
    const events = parseEvents(stored("3P.A.NC53_2026_OSSTCKH").rizeni, parseCaseNumber("3 P a Nc 53/2026"));
    expect(events.filter((event) => event.cancelled).map((event) => event.code)).toEqual(["ZRUS_JED", "NAR_JED"]);
    expect(events.every((event) => event.other === undefined)).toBe(true);
  });
});

describe("detailPlan", () => {
  const event = (code: string, date: string, cancelled = false) => ({ code, label: code, order: 1, date, cancelled });

  it("picks hearings ahead, never more than the cap", () => {
    const events = [
      event("ZAHAJ_RIZ", "2026-01-05"),
      event("NAR_JED", "2026-06-01"),
      event("NAR_JED", "2026-12-15"),
      event("NAR_JED", "2027-01-20", true),
      ...Array.from({ length: 20 }, (_, i) => event("VYD_ROZH", `2026-02-${String(i + 1).padStart(2, "0")}`)),
    ];
    const plan = detailPlan(events, parseCaseNumber("1 C 1/2026"), false, TODAY);
    expect(plan.length).toBeLessThanOrEqual(DETAILS_DEFAULT);
    expect(plan.filter((item) => item.code === "NAR_JED").map((item) => item.date)).toEqual(["2026-12-15"]);
    expect(plan.filter((item) => item.code === "VYD_ROZH")).toHaveLength(5);
    expect(plan.filter((item) => item.code === "VYD_ROZH")[0].date).toBe("2026-02-20");
  });
});

describe("isoOfCzechDate", () => {
  it("turns the API's Czech dates into ISO and leaves the rest", () => {
    expect(isoOfCzechDate("14.09.2022")).toBe("2022-09-14");
    expect(isoOfCzechDate("10.04.2026 09:00")).toBe("2026-04-10 09:00");
    expect(isoOfCzechDate("neuvedeno")).toBe("neuvedeno");
    expect(isoOfCzechDate(undefined)).toBeUndefined();
  });
});

describe("infosoud_get_case", () => {
  type Result = { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
  const tools: Record<string, (args: Record<string, unknown>) => Promise<Result>> = {};
  registerInfosoud({ registerTool: (name: string, _config: unknown, handler: (args: Record<string, unknown>) => Promise<Result>) => void (tools[name] = handler) } as never);

  it("answers with the summary and the table", async () => {
    replay("breclav-16C220-2020");
    const result = await tools.infosoud_get_case({ case_number: "16 C 220/2020", court: "OSBV", full: true });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("16 C 220/2020 — Okresní soud Břeclav");
    expect(result.structuredContent).toMatchObject({ case_number: "16 C 220/2020", court_code: "OSJIMBV", legal_force: ["2022-09-14"], remedies_filed: 2, events: 13 });
  });

  it("turns a missing case and a bad input into an error the model can act on", async () => {
    replay("neexistuje-16C330-2026");
    const missing = await tools.infosoud_get_case({ case_number: "16 C 330/2026", court: "OSBV", full: false });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("infoSoud has no case 16 C 330/2026 at Okresní soud Břeclav");
    const noCourt = await tools.infosoud_get_case({ case_number: "16 C 330/2026", full: false });
    expect(noCourt.isError).toBe(true);
    expect(noCourt.content[0].text).toContain("Pass `court`");
  });
});
