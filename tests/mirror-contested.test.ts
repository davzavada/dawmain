import { describe, expect, it } from "vitest";
import { contestedFromMeta, contestedInHeading, contestedOf, headingOf } from "@/src/mirror/contested";
import { courtName, courtOfJusticeCode, courtsInGenitive } from "@/src/mirror/courts";

const read = (heading: string) => contestedInHeading(heading).map((c) => `${c.kind} | ${c.court} | ${c.decidedOn} | ${c.reference} | ${c.keys.join(" ")}`);

describe("courts", () => {
  it("names a stored court however its source writes it", () => {
    expect(courtName("Krajský soud v Brně, pobočka Jihlava")).toBe("Krajský soud v Brně");
    expect(courtName("Krajský soud v Hradci Králové - pobočka v Pardubicích")).toBe("Krajský soud v Hradci Králové");
    expect(courtName("pobočka Liberec")).toBe("Krajský soud v Ústí nad Labem");
    expect(courtName("Ústavní soud – II. senát")).toBe("Ústavní soud");
    expect(courtName("Nejvyšší správní soud (tříčlenný senát NSS)")).toBe("Nejvyšší správní soud");
    expect(courtName("kárný senát")).toBe("Nejvyšší správní soud");
    expect(courtName("Okresní soud Brno-Venkov")).toBe(courtName("Okresní soud Brno-venkov"));
    expect(courtName("OSPH04")).toBe("Obvodní soud pro Prahu 4");
    expect(courtName("(nezadán)")).toBeNull();
    expect(courtName("zvláštní senát podle z. č. 131/2002 Sb.")).toBeNull();
    expect(courtOfJusticeCode("KSULLI")).toBe("Krajský soud v Ústí nad Labem");
  });

  it("finds a court named in the genitive, its pobočka included", () => {
    const found = (text: string) => courtsInGenitive(text).map((c) => `${c.court}|${text.slice(c.start, c.end)}`);
    expect(found("proti rozsudku Krajského soudu v Ústí nad Labem – pobočka v Liberci ze dne 26. 1. 2017")).toEqual([
      "Krajský soud v Ústí nad Labem|Krajského soudu v Ústí nad Labem – pobočka v Liberci",
    ]);
    expect(found("usnesení Nejvyššího soudu České republiky ze dne")).toEqual(["Nejvyšší soud|Nejvyššího soudu České republiky"]);
    expect(found("rozsudku Nejvyššího správního soudu ze dne")).toEqual(["Nejvyšší správní soud|Nejvyššího správního soudu"]);
    expect(found("rozsudku Okresního soudu Plzeň – město ze dne")[0]).toMatch(/^Okresní soud Plzeň-město\|/);
    expect(found("rozsudku Krajského soudu Brně ze dne")[0]).toMatch(/^Krajský soud v Brně\|/); // the "v" left out
    expect(found("rozsudku Okresního soudu Tachov ze dne")[0]).toMatch(/^Okresní soud v Tachově\|/); // the nominative
    expect(found("usnesení Krajského soudu v Ostravě, soudu pro mládež, ze dne")[0]).toMatch(/soudu pro mládež,$/);
    expect(found("u Krajského obchodního soudu v Praze a Krajského soudu v H. K.")).toEqual([]);
  });
});

describe("contestedInHeading", () => {
  it("reads the decision a dovolání was filed against, not the file it is kept in", () => {
    expect(
      read(
        "Nejvyšší soud rozhodl ve věci žalobkyně A. W. proti žalovaným 1) J. K., a 2) G. B., o zrušení a vypořádání spoluvlastnictví, vedené u Okresního soudu v České Lípě pod sp. zn. 9 C 1/2002, o dovolání žalobkyně proti rozsudku Krajského soudu v Ústí nad Labem – pobočka v Liberci ze dne 26. 1. 2017, č. j. 83 Co 183/2013-791, takto:",
      ),
    ).toEqual(["rozsudek | Krajský soud v Ústí nad Labem | 2017-01-26 | 83 Co 183/2013-791 | sz:83co183-2013"]);
    expect(
      read(
        "Nejvyšší soud rozhodl v neveřejném zasedání o dovolání obviněného D. M. proti rozsudku Krajského soudu v Českých Budějovicích – pobočky v Táboře ze dne 9. 6. 2021, sp. zn. 14 To 56/2021, jako odvolacího soudu v trestní věci vedené u Okresního soudu v Táboře pod sp. zn. 1 T 20/2020, t a k t o :",
      ),
    ).toEqual(["rozsudek | Krajský soud v Českých Budějovicích | 2021-06-09 | 14 To 56/2021 | sz:14to56-2021"]);
  });

  it("reads every decision an ústavní stížnost names", () => {
    expect(
      read(
        "o ústavní stížnosti stěžovatele proti usnesení Nejvyššího soudu ze dne 31. května 2017 č. j. 33 Cdo 211/2017-435, rozsudku Krajského soudu v Praze ze dne 30. srpna 2016 č. j. 24 Co 180/2016-404, usnesení Okresního soudu v Kolíně ze dne 9. února 2016 č. j. 13 C 136/2006-368 a rozsudku Okresního soudu v Kolíně ze dne 18. ledna 2016 č. j. 13 C 136/2006-354, za účasti Nejvyššího soudu, Krajského soudu v Praze a Okresního soudu v Kolíně, jako účastníků řízení, takto:",
      ),
    ).toEqual([
      "usneseni | Nejvyšší soud | 2017-05-31 | 33 Cdo 211/2017-435 | sz:33cdo211-2017",
      "rozsudek | Krajský soud v Praze | 2016-08-30 | 24 Co 180/2016-404 | sz:24co180-2016",
      "usneseni | Okresní soud v Kolíně | 2016-02-09 | 13 C 136/2006-368 | sz:13c136-2006",
      "rozsudek | Okresní soud v Kolíně | 2016-01-18 | 13 C 136/2006-354 | sz:13c136-2006",
    ]);
  });

  it("takes the date written after the file number, a shared kind and a court named once", () => {
    expect(read("proti usnesení Nejvyššího soudu ČR č.j. 28 Cdo 1256/2003-294 ze dne 30. 10. 2003, proti rozsudku Krajského soudu v Praze č.j. 24 Co 124/99-242 ze dne 23. 9. 1999, t a k t o :")).toEqual([
      "usneseni | Nejvyšší soud | 2003-10-30 | 28 Cdo 1256/2003-294 | sz:28cdo1256-2003",
      "rozsudek | Krajský soud v Praze | 1999-09-23 | 24 Co 124/99-242 | sz:24co124-1999",
    ]);
    expect(read("proti rozsudkům Vrchního soudu v Praze ze dne 5. srpna 2003, sp.zn. 1 Co 178/2003 a Krajského soudu v Plzni ze dne 16. dubna 2003, sp.zn. 19 C 55/2002 t a k t o :")).toEqual([
      "rozsudek | Vrchní soud v Praze | 2003-08-05 | 1 Co 178/2003 | sz:1co178-2003",
      "rozsudek | Krajský soud v Plzni | 2003-04-16 | 19 C 55/2002 | sz:19c55-2002",
    ]);
    expect(read("proti usnesení Obvodního soudu pro Prahu 10 ze dne 1. února 2018 č. j. 26 C 169/2016-93 a ze dne 1. listopadu 2017 č. j. 26 C 169/2016-66, za účasti")).toEqual([
      "usneseni | Obvodní soud pro Prahu 10 | 2018-02-01 | 26 C 169/2016-93 | sz:26c169-2016",
      "usneseni | Obvodní soud pro Prahu 10 | 2017-11-01 | 26 C 169/2016-66 | sz:26c169-2016",
    ]);
    expect(read("proti rozsudku Krajského soudu v Brně ze dne 1. 2. 2020, č. j. 15 Co 1/2019-45, a usnesení téhož soudu ze dne 3. 3. 2020, č. j. 15 Co 1/2019-60, takto:")[1]).toBe(
      "usneseni | Krajský soud v Brně | 2020-03-03 | 15 Co 1/2019-60 | sz:15co1-2019",
    );
  });

  it("keeps every number an insolvency or joined decision goes by", () => {
    expect(read("o dovolání dlužníka proti usnesení Vrchního soudu v Praze ze dne 8. června 2017, č. j. KSPA 59 INS 32643/2014, 3 VSPH 480/2017-A-85, takto:")).toEqual([
      "usneseni | Vrchní soud v Praze | 2017-06-08 | KSPA 59 INS 32643/2014, 3 VSPH 480/2017-A-85 | sz:59ins32643-2014 sz:3vsph480-2017",
    ]);
    expect(read("proti usnesení Nejvyššího soudu ze dne 18. června 2009 č. j. 28 Cdo 1061/2009, 28 Cdo 1521/2009-167, rozsudku Městského soudu v Praze ze dne 15. prosince 2008, č. j. 68 Co 418/2008-147, takto:")).toEqual([
      "usneseni | Nejvyšší soud | 2009-06-18 | 28 Cdo 1061/2009, 28 Cdo 1521/2009-167 | sz:28cdo1061-2009 sz:28cdo1521-2009",
      "rozsudek | Městský soud v Praze | 2008-12-15 | 68 Co 418/2008-147 | sz:68co418-2008",
    ]);
    expect(read("proti rozsudku Městského soudu v Praze ze dne 23. června 2004, č. j. 51 Co 92, 93/2004 – 95, takto :")).toEqual([
      "rozsudek | Městský soud v Praze | 2004-06-23 | 51 Co 92, 93/2004-95 | sz:51co92-2004",
    ]);
  });

  it("reads a file number without a senate only right after its label", () => {
    expect(read("proti usnesení Vrchního soudu v Olomouci ze dne 31. 10. 2014 č. j. Nco 42/2014-4951, za účasti Vrchního soudu v Olomouci, takto:")).toEqual([
      "usneseni | Vrchní soud v Olomouci | 2014-10-31 | Nco 42/2014-4951 | sz:nco42-2014",
    ]);
  });

  it("leaves out what is no court's decision or does not read", () => {
    // An authority's decision, then the court's.
    expect(
      read(
        "v řízení o žalobě proti rozhodnutí žalovaného ze dne 5. 11. 2013, č. j. 938089/2013, o kasační stížnosti žalobkyně proti rozsudku Městského soudu v Praze ze dne 12. 5. 2016, č. j. 10 Af 4/2014-47, takto:",
      ),
    ).toEqual(["rozsudek | Městský soud v Praze | 2016-05-12 | 10 Af 4/2014-47 | sz:10af4-2014"]);
    expect(read("proti usnesení Vrchního státního zastupitelství v Praze z 16. 2. 2004 sp. zn. 2 VZv 3/2003, takto:")).toEqual([]);
    // An opravné usnesení is part of the judgment, the first-instance decision it confirmed was not contested.
    expect(read("proti rozsudku Krajského soudu v Ústí nad Labem ze dne 30. 1. 2014, č.j. 29 Co 593/2013-284, ve znění opravného usnesení ze dne 18. 2. 2014, č.j. 29 Co 593/2013-289, takto:")).toHaveLength(1);
    expect(read("proti rozsudku Městského soudu v Praze ze dne 1. 2. 2005, č. j. 58 Co 611/2004-248, kterým byl potvrzen rozsudek Obvodního soudu pro Prahu 4 ze dne 10. června 2004, č. j. 12 C 303/2004-223, takto:")).toHaveLength(1);
    expect(read("proti usnesení Krajského soudu v Brně ze dne 1. 2. 2005, č. j. 15 Co 1/2005-48, kterým bylo potvrzeno usnesení Okresního soudu ve Znojmě ze dne 10. 6. 2004, č. j. 12 C 3/2004-23, takto:")).toHaveLength(1);
    // Anonymised or broken.
    expect(read("proti rozsudku Krajského soudu v H. K. ze dne 23. března 2006, č. j. 26 Co 626/2005-202, takto:")).toEqual([]);
    expect(read("k odvolání žalobkyně proti rozsudku Obvodního soudu pro Prahu 4 ze dne datum rozhodnutí, č. j. číslo jednací,")).toEqual([]);
    expect(read("ve věci žalobce A proti žalovanému B, o zaplacení 10 000 Kč, vedené u Okresního soudu v Chrudimi pod sp. zn. 8 C 251/2024, takto:")).toEqual([]);
  });

  it("keeps a reference whose date was anonymised, without the date", () => {
    expect(read("k odvolání žalobkyně proti rozsudku Obvodního soudu pro Prahu 7 ze dne datum rozhodnutí, č. j. 29 C 22/2021-79,")).toEqual([
      "rozsudek | Obvodní soud pro Prahu 7 | null | 29 C 22/2021-79 | sz:29c22-2021",
    ]);
  });
});

describe("headingOf", () => {
  it("is the záhlaví section, else the text up to takto", () => {
    const text = "Nejvyšší soud rozhodl o dovolání proti rozsudku X, takto:\n\nI. Dovolání se odmítá.\n\nOdůvodnění: proti rozsudku Krajského soudu v Brně ze dne 1. 1. 2020, č. j. 1 Co 1/2019-5";
    expect(headingOf(text, [{ kind: "zahlavi", start: 0, end: 20 }])).toBe(text.slice(0, 20));
    expect(headingOf(text, null)).toBe("Nejvyšší soud rozhodl o dovolání proti rozsudku X, ");
    expect(headingOf("Text bez výroku.", null)).toBeNull();
  });
});

describe("contestedFromMeta / contestedOf", () => {
  const meta = {
    document: {
      affectedDocs: [
        { caseNumber: { senate: 38, registry: "C", index: 261, year: 2024, pageNumber: 227 }, affectedDate: "2026-01-21", courtCode: "OSPH08", affectedTypes: ["CHANGE"], url: null },
        { caseNumber: { senate: 11, registry: "C", index: 229, year: 2023, pageNumber: 347 }, affectedDate: "2025-10-10", courtCode: "OSJC", affectedTypes: ["CORRECT"], url: null },
        { caseNumber: { senate: 1, registry: "C", index: 2, year: 2023 }, affectedDate: "2025-10-10", courtCode: "XXXX", affectedTypes: ["CONFIRM"] },
      ],
    },
  };

  it("reads the decisions the justice.cz record lists", () => {
    expect(contestedFromMeta("justice", meta)).toEqual([
      { keys: ["sz:38c261-2024"], reference: "38 C 261/2024-227", court: "Obvodní soud pro Prahu 8", decidedOn: "2026-01-21", kind: null, relation: "prezkum", via: "metadata" },
      { keys: ["sz:11c229-2023"], reference: "11 C 229/2023-347", court: "Okresní soud v Jičíně", decidedOn: "2025-10-10", kind: null, relation: "oprava", via: "metadata" },
    ]);
    expect(contestedFromMeta("ns", meta)).toEqual([]);
    expect(contestedFromMeta("justice", null)).toEqual([]);
  });

  it("joins the record with the záhlaví: the record's date, the záhlaví's kind, no decision twice", () => {
    const text = "Městský soud v Praze rozhodl ve věci žalobce proti žalované o zaplacení, k odvolání žalobkyně proti rozsudku Obvodního soudu pro Prahu 8 ze dne datum rozhodnutí, č. j. 38 C 261/2024-227, takto:\n\nI. Rozsudek se mění.";
    const found = contestedOf({ source: "justice", text, sections: null, meta });
    expect(found.map((c) => `${c.kind}|${c.decidedOn}|${c.reference}|${c.relation}|${c.via}`)).toEqual([
      "rozsudek|2026-01-21|38 C 261/2024-227|prezkum|metadata",
      "null|2025-10-10|11 C 229/2023-347|oprava|metadata",
    ]);
  });

  it("a correcting usnesení reviews nothing, whatever its záhlaví opens with", () => {
    const text = "Krajský soud v Plzni rozhodl ve věci žalobce proti žalované, k odvolání žalobce proti rozsudku Okresního soudu v Domažlicích ze dne 14. 2. 2023, č. j. 6 C 59/2018-543, takto:\n\nRozsudek ze dne 8. 8. 2023 se opravuje.";
    const record = {
      document: { affectedDocs: [{ caseNumber: { senate: 14, registry: "Co", index: 111, year: 2023, pageNumber: 593 }, affectedDate: "2023-08-08", courtCode: "KSPL", affectedTypes: ["CORRECT"] }] },
    };
    expect(contestedOf({ source: "justice", text, sections: null, meta: record }).map((c) => `${c.court}|${c.reference}|${c.relation}`)).toEqual(["Krajský soud v Plzni|14 Co 111/2023-593|oprava"]);
  });

  it("without a record reads the záhlaví alone", () => {
    const text = "Nejvyšší správní soud rozhodl o kasační stížnosti žalobce proti rozsudku Krajského soudu v Brně ze dne 1. 2. 2021, č. j. 30 A 12/2019-45, takto:\n\nKasační stížnost se zamítá.";
    expect(contestedOf({ source: "nss", text, sections: null, meta: null })).toEqual([
      { keys: ["sz:30a12-2019"], reference: "30 A 12/2019-45", court: "Krajský soud v Brně", decidedOn: "2021-02-01", kind: "rozsudek", relation: "prezkum", via: "zahlavi" },
    ]);
  });
});

describe("the first instance", () => {
  const heading =
    "Nejvyšší soud rozhodl ve věci žalobce proti žalované, o ochranu proti nekalé soutěži, vedené u Městského soudu v Praze pod sp. zn. 15 Cm 10/2014, o dovolání žalobce proti rozsudku Vrchního soudu v Praze ze dne 26. 2. 2020, č. j. 3 Cmo 28/2019-1363, takto:";
  const row = (c: { court: string; reference: string; decidedOn: string | null; kind: string | null; relation: string; via: string }) =>
    `${c.relation}|${c.court}|${c.reference}|${c.decidedOn}|${c.kind}|${c.via}`;

  it("reads the decisions of the file the záhlaví names, decided before what is reviewed", () => {
    const text = `${heading}\n\nRozsudek se zrušuje.\n\nOdůvodnění:\n\n1. Městský soud v Praze rozsudkem ze dne 20. 7. 2018, č. j. 15 Cm 10/2014-1274, uložil žalované povinnost. K odvolání Vrchní soud v Praze rozsudkem ze dne 26. 2. 2020, č. j. 3 Cmo 28/2019-1363, rozsudek změnil. 2. Městský soud v Praze poté usnesením ze dne 4. 5. 2021, č. j. 15 Cm 10/2014-1500, rozhodl o nákladech.`;
    expect(contestedOf({ source: "ns", text, sections: null, meta: null }).map(row)).toEqual([
      "prezkum|Vrchní soud v Praze|3 Cmo 28/2019-1363|2020-02-26|rozsudek|zahlavi",
      "predchozi|Městský soud v Praze|15 Cm 10/2014-1274|2018-07-20|rozsudek|oduvodneni",
    ]);
  });

  it("the date after the number; a sentence before is not its clause", () => {
    const text = `${heading}\n\nOdůvodnění: Žalobce podal žalobu dne 3. 1. 2014. Soud prvního stupně rozsudkem č. j. 15 Cm 10/2014-1274 ze dne 20. 7. 2018 žalobě vyhověl. Věc byla vedena pod sp. zn. 15 Cm 10/2014.`;
    expect(contestedOf({ source: "ns", text, sections: null, meta: null }).map(row).slice(1)).toEqual([
      "predchozi|Městský soud v Praze|15 Cm 10/2014-1274|2018-07-20|rozsudek|oduvodneni",
    ]);
  });

  it("without a decision of that file named, the file alone; nothing where the záhlaví names no file", () => {
    const text = `${heading}\n\nOdůvodnění: Soud prvního stupně žalobě vyhověl.`;
    expect(contestedOf({ source: "ns", text, sections: null, meta: null }).map(row).slice(1)).toEqual(["predchozi|Městský soud v Praze|15 Cm 10/2014|null|null|zahlavi"]);
    const nss = "Nejvyšší správní soud rozhodl o kasační stížnosti žalobce proti rozsudku Krajského soudu v Brně ze dne 1. 2. 2021, č. j. 30 A 12/2019-45, takto:";
    expect(contestedOf({ source: "nss", text: nss, sections: null, meta: null }).map(row)).toEqual(["prezkum|Krajský soud v Brně|30 A 12/2019-45|2021-02-01|rozsudek|zahlavi"]);
  });
});
