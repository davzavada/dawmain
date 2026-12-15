import { describe, expect, it } from "vitest";
import { withoutDuplicates } from "@/src/mirror/api/duplicates";
import { GRAND_AUTHORITY_GATE, GRAND_CHAMBER_WEIGHT, searchDecisions } from "@/src/mirror/api/queries";
import { contestedFromMeta } from "@/src/mirror/contested";
import { buildDictionary, judgesOf } from "@/src/mirror/judges";
import { nssCaseNumbers } from "@/src/mirror/map/nss";

// What the audit of 12/2026 found in the mirror: each test is a decision a research read wrongly.

describe("NSS: the evidence number is not the spisová značka", () => {
  it("puts the č. j. first where the court's record opens with Pej / Ej", () => {
    expect(nssCaseNumbers("Pej 861/2022; 10 Afs 174/2021-42")).toEqual(["10 Afs 174/2021", "10 Afs 174/2021-42", "Pej 861/2022"]);
    expect(nssCaseNumbers("Ej 217/2018; 13 Kss 8/2017-170")).toEqual(["13 Kss 8/2017", "13 Kss 8/2017-170", "Ej 217/2018"]);
    expect(nssCaseNumbers("Pejk 12/2020; 30 A 15/2019 - 61")).toEqual(["30 A 15/2019", "30 A 15/2019-61", "Pejk 12/2020"]);
  });

  it("puts stored značky in order the same way, and leaves ordered ones as they are", () => {
    // Decisions stored without the court's record: `mirror nss-case-numbers` reads the značky stored.
    expect(nssCaseNumbers(["Ej 464/2003", "Pst 5/2003-43"].join("; "))).toEqual(["Pst 5/2003", "Pst 5/2003-43", "Ej 464/2003"]);
    const ordered = ["1 As 59/2026", "1 As 59/2026-106", "Pej 1445/2026"];
    expect(nssCaseNumbers(ordered.join("; "))).toEqual(ordered);
  });

  it("leaves the usual order, and a record with nothing but the evidence number, as they are", () => {
    expect(nssCaseNumbers("1 As 59/2026-106; Pej 1445/2026")).toEqual(["1 As 59/2026", "1 As 59/2026-106", "Pej 1445/2026"]);
    expect(nssCaseNumbers("Ej 361/2015")).toEqual(["Ej 361/2015"]);
    expect(nssCaseNumbers("Konf 12/2020-15")).toEqual(["Konf 12/2020", "Konf 12/2020-15"]);
  });
});

describe("justice.cz: who reviews whom", () => {
  const doc = (decisionAt: string, affectedDate: string) => ({
    document: {
      decisionAt,
      affectedDocs: [{ caseNumber: { senate: 8, registry: "Co", index: 239, year: 2026, pageNumber: 81 }, affectedDate, courtCode: "KSUL", affectedTypes: ["CHANGE"], url: null }],
    },
  });

  it("does not take the later decision that changed this one for what this one reviews", () => {
    // OS Teplice 12 C 362/2025 of 31. 3. 2026: its record names the appellate judgment of 26. 10. 2026.
    expect(contestedFromMeta("justice", doc("2026-03-31", "2026-10-26"))).toEqual([]);
  });

  it("keeps the earlier decision, and one of the same day or without a date to compare", () => {
    expect(contestedFromMeta("justice", doc("2026-10-26", "2026-03-31")).map((c) => `${c.reference} ${c.decidedOn} ${c.relation}`)).toEqual(["8 Co 239/2026-81 2026-03-31 prezkum"]);
    expect(contestedFromMeta("justice", doc("2026-03-31", "2026-03-31"))).toHaveLength(1);
    expect(contestedFromMeta("justice", { document: { affectedDocs: doc("", "2026-10-26").document.affectedDocs } })).toHaveLength(1);
  });
});

describe("NSS: the record's zpravodaj beside a whole bench", () => {
  const names = (input: Parameters<typeof judgesOf>[0]) => judgesOf(input).judges.map((j) => `${j.name}/${j.role}${j.rapporteur ? "+z" : ""}`);
  const dictionary = buildDictionary([
    { words: ["Jaroslav", "Hubáček"], count: 300 },
    { words: ["Eliška", "Cihlářová"], count: 300 },
    { words: ["Tomáš", "Foltas"], count: 300 },
    { words: ["Jitka", "Zavřelová"], count: 300 },
  ]);
  const body =
    "Nejvyšší správní soud rozhodl v senátě složeném z předsedy JUDr. Jaroslava Hubáčka a soudců JUDr. Elišky Cihlářové a JUDr. Tomáše Foltase v právní věci žalobkyně … V Brně dne 27. března 2015 JUDr. Jaroslav Hubáček předseda senátu";

  it("does not seat a judge the záhlaví does not name when it names the whole senate", () => {
    // 7 As 53/2015: the record names Zavřelová, the case's zpravodaj; she did not sit.
    expect(names({ source: "nss", body, meta: { "Soudce zpravodaj": "ZAVŘELOVÁ Jitka" }, dictionary })).toEqual([
      "Jaroslav Hubáček/predseda",
      "Eliška Cihlářová/clen",
      "Tomáš Foltas/clen",
    ]);
  });

  it("still marks the zpravodaj who sits, and adds the record's judge where a bench member is not known", () => {
    expect(names({ source: "nss", body, meta: { "Soudce zpravodaj": "FOLTAS Tomáš" }, dictionary })).toEqual([
      "Jaroslav Hubáček/predseda",
      "Eliška Cihlářová/clen",
      "Tomáš Foltas/clen+z",
    ]);
    // Without the dictionary two of the bench stay as written: the record's judge may be one of them.
    expect(names({ source: "nss", body, meta: { "Soudce zpravodaj": "ZAVŘELOVÁ Jitka" } })).toContain("Jitka Zavřelová/clen+z");
  });
});

describe("one decision the court's database holds twice", () => {
  const hit = (id: string, chars: number | null, over: Record<string, unknown> = {}) => ({ source: "ns" as const, id, caseNumber: "23 Cdo 693/2023", date: "2023-08-29", form: "rozsudek" as const, chars, ...over });

  it("is shown once — the first, better ranked copy", () => {
    expect(withoutDuplicates([hit("EEEC", 22295), hit("69FA", 22261)]).map((h) => h.id)).toEqual(["EEEC"]);
  });

  it("keeps two decisions of one značka and day whose texts differ, and anything it cannot compare", () => {
    // 6 Tdo 1170/2025: 4 535 and 22 389 characters — two documents.
    expect(withoutDuplicates([hit("A", 4535), hit("B", 22389)])).toHaveLength(2);
    expect(withoutDuplicates([hit("A", 22295), hit("B", null)])).toHaveLength(2);
    expect(withoutDuplicates([hit("A", 22295), hit("B", 22261, { form: "usneseni" })])).toHaveLength(2);
    expect(withoutDuplicates([hit("A", 22295), hit("B", 22261, { date: "2023-08-30" })])).toHaveLength(2);
    expect(withoutDuplicates([hit("A", 22295), hit("B", 22261, { source: "nss" })])).toHaveLength(2);
    expect(withoutDuplicates([hit("A", 100, { caseNumber: null }), hit("B", 100, { caseNumber: null })])).toHaveLength(2);
  });
});

describe("ranking and the passage shown", () => {
  const statements = async (q: string) => {
    const seen: string[] = [];
    const db = { query: async (sql: string) => (seen.push(sql), { rows: [] }) };
    await searchDecisions(db as never, { q, bm25: true, sources: ["ns"] });
    return seen;
  };

  it("lifts the velký senát and the rozšířený senát after the citing count, with a gate of their own", async () => {
    const [every, any] = await statements("odstoupení od konkurenční doložky");
    expect(every).toContain(`THEN ${GRAND_CHAMBER_WEIGHT} ELSE 1 END AS grand`);
    expect(every).toContain("d.case_number ~ '^(31 [[:alpha:]]{2,5}|15 T[a-z]{1,3}) '");
    expect(every).toContain("d.court ILIKE '%RS NSS%'");
    expect(every).toContain(`CASE WHEN f.grand > 1 THEN ${GRAND_AUTHORITY_GATE} ELSE 0.9 END * max(f.score) OVER ()`);
    expect(every).toMatch(/\* f\.grand AS score/);
    // "Any word": the form of a decision says nothing of the question.
    expect(any).toContain("1 AS grand");
  });

  it("shows the passage with most of the words, the právní věta for the first chunk, never the letterhead for lack of a match", async () => {
    const [every] = await statements("odstoupení od konkurenční doložky");
    expect(every).toMatch(/to_tsquery\('simple', \$2::text\)[\s\S]*to_tsquery\('simple', \$\d+::text\)/);
    expect(every).toContain("CASE WHEN c.char_end <= coalesce(body.at, 0) THEN 1 ELSE 0 END,\n                c.char_start");
    expect(every).toContain("CASE WHEN coalesce(b.char_start, 0) = 0 THEN nullif(d.legal_sentence, '') END AS first_sentence");
  });
});

describe("the právní věta or the first chunk", () => {
  const row = (chunk: string, first_sentence: string | null) => ({
    source: "ns",
    source_id: "C1CA",
    case_number: "31 Cdo 2955/2023",
    court: "Nejvyšší soud",
    decision_type: "rozsudek",
    category: "A",
    decided_on: "2023-12-13",
    published_on: null,
    ecli: null,
    url: "https://example.test/C1CA",
    score: 1,
    char_start: 0,
    chunk,
    first_sentence,
    dissent_starts: null,
  });
  const excerptOf = async (chunk: string, sentence: string | null) => {
    const db = { query: async (sql: string) => ({ rows: /pdb\.score/.test(sql) ? [row(chunk, sentence)] : [] }) };
    return (await searchDecisions(db as never, { q: "odstoupení konkurenční doložky", bm25: true, sources: ["ns"] })).hits[0].excerpt;
  };
  const letterhead = "Nejvyšší soud České republiky rozhodl v senátě složeném z předsedy senátu JUDr. Jiřího Doležílka a soudců …";
  const sentence = "Zaměstnavatel může odstoupit od konkurenční doložky po dobu trvání pracovního poměru zaměstnance.";

  it("shows the právní věta when it holds more of the words than the letterhead", async () => {
    expect(await excerptOf(letterhead, sentence)).toBe(sentence);
  });

  it("keeps the chunk when the words are in it, or when there is no právní věta", async () => {
    const reasoning = "Odstoupení od konkurenční doložky bez uvedení důvodu soud posoudil takto.";
    expect(await excerptOf(reasoning, "Jiná věta o promlčení.")).toBe(reasoning);
    expect(await excerptOf(letterhead, null)).toBe(letterhead);
  });
});
