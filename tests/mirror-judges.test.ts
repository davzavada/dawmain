import { describe, expect, it } from "vitest";
import { metaPredicates } from "@/src/mirror/api/filters";
import {
  benchMentions,
  buildDictionary,
  declinedKeys,
  judgeQuery,
  judgesOf,
  metadataJudges,
  nameWords,
  signatureJudges,
} from "@/src/mirror/judges";
import { courtRecord } from "@/src/mirror/court-record";
import { judgeSpans } from "@/src/mirror/judges-db";
import { judgesLine } from "@/src/sources/mirror";

const signed = (tail: string) => signatureJudges(`Odůvodnění … ${tail}`).map((m) => `${m.raw}/${m.role}${m.rapporteur ? "+z" : ""}`);
const bench = (head: string) => benchMentions(head).map((m) => `${m.raw}/${m.role}${m.rapporteur ? "+z" : ""}`);
const judges = (input: Parameters<typeof judgesOf>[0]) =>
  judgesOf(input).judges.map((j) => `${j.name}/${j.role}${j.rapporteur ? "+z" : ""}/${j.via}${j.resolved ? "" : "?"}`);

describe("nameWords", () => {
  it("drops titles, initials and what is left of a mistyped title", () => {
    expect(nameWords("Doc. JUDr. Věra Korecká, CSc., v. r.")).toEqual(["Věra", "Korecká"]);
    expect(nameWords("JUDr. Jiří DRÁPAL")).toEqual(["Jiří", "Drápal"]);
    expect(nameWords("Mgr. Ing. Ingrid Profousová, Ph.D.")).toEqual(["Ingrid", "Profousová"]);
    expect(nameWords("Hynek Baňouch Ph")).toEqual(["Hynek", "Baňouch"]);
    expect(nameWords("Milan J. Lipenský")).toEqual(["Milan", "Lipenský"]);
    expect(nameWords("Mg Daniela Zemanová")).toEqual(["Daniela", "Zemanová"]);
  });

  it("ends the name where a role or a note begins, and takes no court or anonymized name", () => {
    expect(nameWords("Antonín Draštík Vyhotovil")).toEqual(["Antonín", "Draštík"]);
    expect(nameWords("JUDr. J. P.")).toBeNull();
    expect(nameWords("Nejvyšší soud")).toBeNull();
    expect(nameWords("Anonymizováno Anonymizováno")).toBeNull();
    expect(nameWords("ÚS ČR")).toBeNull();
  });
});

describe("declinedKeys", () => {
  it("gives the genitive and the instrumental of a man's and a woman's name", () => {
    expect(declinedKeys(["Pavel", "Krbek"])).toContain("krbka pavla");
    expect(declinedKeys(["Jiří", "Palla"])).toContain("pally jiriho");
    expect(declinedKeys(["Ludvík", "David"])).toContain("davidem ludvikem");
    expect(declinedKeys(["František", "Púry"])).toContain("puryho frantiska");
    expect(declinedKeys(["Lenka", "Kaniová"])).toContain("kaniove lenky");
    expect(declinedKeys(["Lucie", "Trejbalová"])).toContain("trejbalovou lucii");
    expect(declinedKeys(["Lucie", "Dolanská", "Bányaiová"])).toContain("banyaiove lucie dolanske");
  });

  it("gives both a man's and a woman's forms where the name does not tell", () => {
    const forms = declinedKeys(["Ivana", "Janů"]);
    expect(forms).toContain("janu ivany");
    expect(forms).toContain("janu ivanou");
  });
});

describe("signatureJudges", () => {
  it("reads name then role, and role then name", () => {
    expect(signed("V Brně dne 13. června 2008 Doc. JUDr. Věra Korecká, CSc., v. r. předsedkyně senátu")).toEqual(["Věra Korecká/predseda"]);
    expect(signed("V Brně dne 27. ledna 2010 Předseda senátu: JUDr. Jiří H o r á k")).toEqual(["Jiří Horák/predseda"]);
    expect(signed("V Brně dne 14. února 2018 JUDr. Bohumil Dvořák pověřený člen senátu")).toEqual(["Bohumil Dvořák/clen"]);
    expect(signed("V Brně dne 17. září 2008 Vojen Güttler v.r. soudce zpravodaj")).toEqual(["Vojen Güttler/samosoudce+z"]);
    expect(signed("V Ostravě dne 31. října 2013 JUDr. Petr Indráček Samosoudce")).toEqual(["Petr Indráček/samosoudce"]);
  });

  it("joins letter-spaced names without the v. r.", () => {
    expect(signed("Praha 21. července 2021 JUDr. Karla C h á b e r o v á v. r. předsedkyně senátu")).toEqual(["Karla Cháberová/predseda"]);
    expect(signed("V Brně dne 28. prosince 2005 S t a n i s l a v B a l í k soudce zpravodaj")).toEqual(["Stanislav Balík/samosoudce+z"]);
  });

  it("takes neither the clerk who certified the copy nor the one who wrote it up", () => {
    expect(signed("V Praze dne 28. ledna 2014 JUDr. Slavomír Novák,v.r. předseda senátu za správnost vyhotovení Simona Štěpinová")).toEqual([
      "Slavomír Novák/predseda",
    ]);
    expect(signed("Praha 4. října 2018 Mgr. Jitka Zavřelová, v. r. předsedkyně senátu Shodu s prvopisem potvrzuje: P. Š.")).toEqual([
      "Jitka Zavřelová/predseda",
    ]);
    expect(signed("V Brně dne 25. 4. 2019 JUDr. Pavel Šilhavecký předseda senátu Vyhotovil člen senátu: Mgr. Daniel Broukal")).toEqual([
      "Pavel Šilhavecký/predseda",
    ]);
    expect(signed("V Brně dne 11. prosince 2003 Předseda senátu: JUDr. Antonín Draštík Vyhotovil: JUDr. Alexander Sotolář")).toEqual([
      "Antonín Draštík/predseda",
    ]);
  });

  it("takes no court for a name", () => {
    expect(signed("V Brně 22. února 1996 JUDr. Vladimír Jurka předseda III. senátu ÚS ČR")).toEqual(["Vladimír Jurka/predseda"]);
  });
});

describe("benchMentions", () => {
  it("reads the bench with its roles, declined as written", () => {
    expect(
      bench("Nejvyšší soud rozhodl v senátě složeném z předsedy JUDr. Pavla Krbka a soudců JUDr. Vladimíra Kůrky a JUDr. Jany Hráchové v exekuční věci oprávněného"),
    ).toEqual(["Pavla Krbka/predseda", "Vladimíra Kůrky/clen", "Jany Hráchové/clen"]);
    expect(
      bench("Ústavní soud rozhodl v senátu složeném z předsedy Zdeňka Kühna, soudkyně zpravodajky Lucie Dolanské Bányaiové a soudce Josefa Fialy o ústavní stížnosti"),
    ).toEqual(["Zdeňka Kühna/predseda", "Lucie Dolanské Bányaiové/clen+z", "Josefa Fialy/clen"]);
    expect(bench("v senátě složeném z předsedy Jiřího Zemánka (soudce zpravodaje) a soudců Ludvíka Davida a Vojtěcha Šimíčka o ústavní stížnosti")).toEqual([
      "Jiřího Zemánka/predseda+z",
      "Ludvíka Davida/clen",
      "Vojtěcha Šimíčka/clen",
    ]);
  });

  it("reads the forms the courts vary: a comma, složeného, a slip in the preposition", () => {
    expect(bench("Ústavní soud rozhodl v senátě, složeném z předsedkyně Vlasty Formánkové, soudce Miloslava Výborného a soudkyně Michaely Židlické, v právní věci")).toHaveLength(3);
    expect(bench("Nález Ústavního soudu - I. senátu složeného z předsedy senátu Františka Duchoně a soudců Vojena Güttlera a Ivany Janů - ze dne 13. června 2006")).toEqual([
      "Františka Duchoně/predseda",
      "Vojena Güttlera/clen",
      "Ivany Janů/clen",
    ]);
  });

  it("stops where the list of judges ends", () => {
    // No "ve věci" after the bench: what follows is the case, not a judge.
    expect(
      bench(
        "projednal ve veřejném zasedání v senátě složeném z předsedy JUDr. Jiřího Pácala a soudců JUDr. Františka Hrabce a JUDr. Danuše Novotné stížnost pro porušení zákona, kterou podal ministr spravedlnosti České republiky proti usnesení Krajského soudu v Českých Budějovicích",
      ),
    ).toEqual(["Jiřího Pácala/predseda", "Františka Hrabce/clen", "Danuše Novotné/clen"]);
    expect(
      bench("v senátě složeném z předsedy Mgr. Karla Gobernace a soudců Mgr. Pavla Hajdú a Václava Rybyšara, Obžalovaný Oleksii Mikheiev, nar. Datum narození obžalovaného"),
    ).toEqual(["Karla Gobernace/predseda", "Pavla Hajdú/clen", "Václava Rybyšara/clen"]);
  });

  it("reads past the přísedící and anonymized judges", () => {
    expect(bench("v senátě složeném z předsedkyně senátu Mgr. Evy Malé a přísedících Jana Nováka a Petra Svobody v hlavním líčení")).toEqual(["Evy Malé/predseda"]);
    expect(bench("v senátě složeném z předsedy JUDr. J. P. a soudců JUDr. F. H. a JUDr. D. N. stížnost pro porušení zákona")).toEqual([]);
  });

  it("reads a judge sitting alone", () => {
    expect(bench("Okresní soud v Chrudimi rozhodl samosoudkyní JUDr. Janou Profousovou ve věci žalobkyně")).toEqual(["Janou Profousovou/samosoudce"]);
    expect(bench("Ústavní soud rozhodl soudcem zpravodajem Jiřím Nykodýmem ve věci ústavní stížnosti")).toEqual(["Jiřím Nykodýmem/samosoudce+z"]);
    expect(bench("Okresní soud rozhodl předsedkyní senátu Mgr. Evou Malou jako samosoudkyní ve věci")).toEqual(["Evou Malou/samosoudce"]);
    expect(bench("Okresní soud v Olomouci rozhodl samosoudkyní Mgr. Anonymizováno Anonymizováno ve věci žalobkyně")).toEqual([]);
  });
});

describe("metadataJudges", () => {
  it("puts the given name first", () => {
    expect(metadataJudges("nss", { "Soudce zpravodaj": "KOTOUČEK MIKOLÁŠKOVÁ Martina" })[0].raw).toBe("Martina Kotouček Mikolášková");
    expect(metadataJudges("nss", { "Soudce zpravodaj": "HAVELEC Radovan" })[0]).toMatchObject({ raw: "Radovan Havelec", rapporteur: true });
    expect(metadataJudges("us", { judge: "Dolanská Bányaiová Lucie" })[0].raw).toBe("Lucie Dolanská Bányaiová");
    expect(metadataJudges("us", { judge: "Wintr Jan" })[0].raw).toBe("Jan Wintr");
  });

  it("reads the justice.cz solver, but not an assistant", () => {
    const solver = (fn: string) => ({ document: { solver: { titlesBefore: "Mgr.", firstName: "Jana", lastName: "Smýkalová", function: fn } } });
    expect(metadataJudges("justice", solver("samosoudkyně"))[0]).toMatchObject({ raw: "Jana Smýkalová", role: "samosoudce" });
    expect(metadataJudges("justice", solver("předsedkyně senátu"))[0].role).toBe("predseda");
    expect(metadataJudges("justice", solver("asistent soudce"))).toEqual([]);
  });
});

describe("buildDictionary", () => {
  const dictionary = buildDictionary([
    { words: ["Lenka", "Kaniová"], count: 445 },
    { words: ["Lenka", "Kaniov"], count: 1 }, // a slip in one signature
    { words: ["Ludvík", "David"], count: 674 },
    { words: ["Ludvíka", "Davida"], count: 1 }, // a signature left in the genitive
    { words: ["Jan", "Malý"], count: 40 },
    { words: ["Jana", "Malá"], count: 30 },
  ]);

  it("gives a declined form to the far more frequent of two names claiming it", () => {
    expect(dictionary.lookup("kaniove lenky")).toEqual(["Lenka", "Kaniová"]);
    expect(dictionary.lookup("davida ludvika")).toEqual(["Ludvík", "David"]);
    expect(dictionary.lookup("maleho jana")).toEqual(["Jan", "Malý"]);
    expect(dictionary.lookup("male jany")).toEqual(["Jana", "Malá"]);
  });

  it("knows no one for a form no name takes", () => {
    expect(dictionary.lookup("vokrinkove marie")).toBeNull();
  });

  it("gives a form two names claim about as often to neither", () => {
    const even = buildDictionary([
      { words: ["Petr", "Janů"], count: 50 },
      { words: ["Petra", "Janů"], count: 40 },
    ]);
    expect(even.lookup("janu petra")).toBeNull();
  });
});

describe("judgesOf", () => {
  const dictionary = buildDictionary([
    { words: ["Vladimír", "Kůrka"], count: 300 },
    { words: ["Miroslava", "Jirmanová"], count: 200 },
    { words: ["Vlasta", "Formánková"], count: 414 },
    { words: ["Pavel", "Varvařovský"], count: 100 },
    { words: ["Vladimír", "Čermák"], count: 100 },
    { words: ["Eva", "Zarembová"], count: 100 },
  ]);

  it("names the bench from the signature and the dictionary, and keeps the unknown as written", () => {
    expect(
      judges({
        source: "ns",
        body: "Nejvyšší soud České republiky rozhodl v senátě složeném z předsedy JUDr. Pavla Krbka a soudců JUDr. Vladimíra Kurky a JUDr. Jany Hráchové v exekuční věci … V Brně dne 30. června 2003 JUDr. Pavel K r b e k , v.r. předseda senátu",
        dictionary,
      }),
    ).toEqual(["Pavel Krbek/predseda/podpis", "Vladimír Kůrka/clen/zahlavi", "Jany Hráchové/clen/zahlavi?"]);
  });

  it("takes the court's record for the rapporteur", () => {
    expect(
      judges({
        source: "nss",
        body: "Nejvyšší správní soud rozhodl v senátě složeném z předsedy Mgr. Radovana Havelce a soudců Mgr. Petra Šuránka a JUDr. Jana Vyklického v právní věci … V Brně dne 7. června 2017 Mgr. Radovan Havelec předseda senátu",
        meta: { "Soudce zpravodaj": "ŠURÁNEK Petr" },
      }),
    ).toEqual(["Radovan Havelec/predseda/podpis", "Petr Šuránek/clen+z/metadata", "Jana Vyklického/clen/zahlavi?"]);
  });

  it("lets the text name the zpravodaj where the record names the case's (a judge standing in, a decision on podjatost)", () => {
    // I. ÚS 82/94: Holeček decided as soudce zpravodaj; NALUS names Güttler, the case's zpravodaj, who did not sit.
    expect(
      judges({
        source: "us",
        body: "Ústavní soud rozhodl dnešního dne soudcem zpravodajem JUDr. Milošem Holečkem ve věci ústavní stížnosti stěžovatele V. D., takto: Ústavní stížnost se odmítá. … V Brně dne 29. 8. 1994 JUDr. Miloš Holeček soudce zpravodaj",
        meta: { judge: "Güttler Vojen" },
      }),
    ).toEqual(["Miloš Holeček/samosoudce+z/podpis"]);
    // IV. ÚS 253/07 #1, a decision on podjatost: NALUS names Židlická, the judge objected to.
    expect(
      judges({
        source: "us",
        body: "Ústavní soud rozhodl v senátu složeném z předsedy Vladimíra Kůrky (soudce zpravodaje) a soudců Jiřího Muchy a Jana Musila o námitce podjatosti, vznesené proti soudkyni Michaele Židlické … V Brně dne 20. června 2007 Vladimír Kůrka předseda senátu",
        meta: { judge: "Židlická Michaela" },
        dictionary,
      }),
    ).toEqual(["Vladimír Kůrka/predseda+z/podpis", "Jiřího Muchy/clen/zahlavi?", "Jana Musila/clen/zahlavi?"]);
    // NSS: the record names the předseda; the záhlaví says who reported. He keeps his seat, not the role.
    expect(
      judges({
        source: "nss",
        body: "Krajský soud v Plzni rozhodl v senátě složeném z předsedy JUDr. Alexandra Krysla a soudců Mgr. Jaroslava Škopka a Mgr. Lukáše Pišvejce (soudce zpravodaj) ve věci žalobce … V Plzni dne 7. 3. 2018 JUDr. Alexandr Krysl předseda senátu",
        meta: { "Soudce zpravodaj": "KRYSL Alexandr" },
        dictionary: buildDictionary([{ words: ["Lukáš", "Pišvejc"], count: 50 }]),
      }),
    ).toEqual(["Alexandr Krysl/predseda/podpis", "Jaroslava Škopka/clen/zahlavi?", "Lukáš Pišvejc/clen+z/zahlavi"]);
    // A zpravodaj the text names in a form no name is known for proves nothing: the record stands beside it.
    expect(
      judges({
        source: "nss",
        body: "Krajský soud v Plzni rozhodl v senátě složeném z předsedy JUDr. Alexandra Krysla a soudců Mgr. Jaroslava Škopka a Mgr. Lukáše Pišvejce (soudce zpravodaj) ve věci žalobce … V Plzni dne 7. 3. 2018 JUDr. Alexandr Krysl předseda senátu",
        meta: { "Soudce zpravodaj": "KRYSL Alexandr" },
      }),
    ).toEqual(["Alexandr Krysl/predseda+z/podpis", "Jaroslava Škopka/clen/zahlavi?", "Lukáše Pišvejce/clen+z/zahlavi?"]);
  });

  it("takes the record's zpravodaj where the text names none, or none it could read", () => {
    // The same person as the text's zpravodaj: one judge.
    expect(
      judges({
        source: "us",
        body: "Ústavní soud rozhodl soudcem zpravodajem JUDr. Ivanou Janů ve věci ústavní stížnosti … V Brně 18.6.2001 JUDr. Ivana Janů soudce zpravodaj",
        meta: { judge: "Janů Ivana" },
      }),
    ).toEqual(["Ivana Janů/samosoudce+z/podpis"]);
    // The předseda signs without a word on who reported.
    expect(
      judges({ source: "us", body: "Ústavní soud České republiky rozhodl ve věci navrhovatele P. G., takto: Řízení se zastavuje. … V Brně dne 22. března 1994. JUDr. Vladimír Klokočka, DrSc. předseda senátu Ústavního soudu ČR", meta: { judge: "Güttler Vojen" } }),
    ).toEqual(["Vladimír Klokočka/predseda/podpis", "Vojen Güttler/clen+z/metadata"]);
  });

  it("lets the záhlaví say who presides, and takes a signature a letter off for the same judge", () => {
    expect(
      judges({
        source: "us",
        body: "Ústavní soud rozhodl v senátě složeném z předsedy senátu JUDr. Pavla Varvařovského a soudců JUDr. Vladimíra Čermáka a JUDr. Evy Zarembové, ve věci … V Brně dne 28. listopadu 2002 JUDr. Eva Zarembová předsedkyně senátu",
        dictionary,
      }),
    ).toEqual(["Pavel Varvařovský/predseda/zahlavi", "Vladimír Čermák/clen/zahlavi", "Eva Zarembová/clen/podpis"]);
    expect(
      judges({
        source: "ns",
        body: "Nejvyšší soud rozhodl v senátě složeném z předsedkyně JUDr. Miroslavy Jirmanové a soudců JUDr. Vladimíra Kůrky a JUDr. Pavla Krbka ve věci … V Brně dne 17. dubna 2007 JUDr. Miroslava Jirmannová, v. r. předsedkyně senátu",
        dictionary,
      }),
    ).toEqual(["Miroslava Jirmanová/predseda/zahlavi", "Vladimír Kůrka/clen/zahlavi", "Pavla Krbka/clen/zahlavi?"]);
  });

  it("reads a signature left in the genitive as the known name", () => {
    expect(
      judges({ source: "us", body: "Ústavní soud rozhodl o ústavní stížnosti … V Brně dne 27. dubna 2009 Vlasty Formánkové předsedkyně IV. senátu Ústavního soudu", dictionary }),
    ).toEqual(["Vlasta Formánková/predseda/podpis"]);
  });

  it("takes the justice.cz solver for the judge who sat alone", () => {
    const meta = { document: { solver: { firstName: "Jana", lastName: "Profousová", function: "" } } };
    expect(judges({ source: "justice", body: "Okresní soud v Chrudimi rozhodl samosoudkyní JUDr. Janou Profousovou ve věci žalobkyně …", meta })).toEqual([
      "Jana Profousová/samosoudce/metadata",
    ]);
    expect(judges({ source: "justice", body: "Okresní soud v Chrudimi rozhodl ve věci žalobkyně …", meta })).toEqual(["Jana Profousová/samosoudce/metadata"]);
  });

  it("does not read the odlišné stanovisko for the signature", () => {
    const main = "Ústavní soud rozhodl v plénu … V Brně dne 1. 2. 2020 Pavel Rychetský v. r. předseda Ústavního soudu";
    const body = `${main}\nOdlišné stanovisko soudce Jana Filipa … Jan Filip soudce`;
    expect(judges({ source: "us", body, mainEnd: main.length })).toEqual(["Pavel Rychetský/predseda/podpis"]);
  });
});

describe("the judge filter", () => {
  it("compares a surname alone with surnames, a full name in both orders", () => {
    expect(judgeQuery("JUDr. Šimáčková")).toMatchObject({ surnameOnly: true, keys: ["simackova"] });
    expect(judgeQuery("šimáčková")?.declined).toContain("simackove");
    expect(judgeQuery("Kateřina Šimáčková")?.keys).toContain("simackova katerina");
    expect(judgeQuery("Šimáčková Kateřina")?.keys).toContain("simackova katerina");
    expect(judgeQuery("Marie Vokřinková")?.declined).toContain("vokrinkove marie");
    expect(judgeQuery("JUDr.")).toBeNull();
  });

  it("becomes a predicate over decision_judge", () => {
    const params: unknown[] = [];
    const [sql] = metaPredicates({ judge: "Šimáčková", judgeRole: "zpravodaj" }, "d", params);
    expect(sql).toContain("mirror.decision_judge j WHERE j.decision_id = d.id");
    expect(sql).toContain("j.surname_key = ANY($1::text[])");
    expect(sql).toContain("NOT j.resolved AND j.surname_key = ANY($2::text[])");
    expect(sql).toContain("AND j.rapporteur");
    expect(params[0]).toEqual(["simackova"]);
    const full: unknown[] = [];
    expect(metaPredicates({ judge: "Jan Novák", judgeRole: "predseda" }, "d", full)[0]).toContain("j.name_key = ANY($1::text[])");
    expect(full[2]).toBe("predseda");
    expect(metaPredicates({ judge: "…" }, "d", [])).toEqual(["false"]);
  });
});

describe("what the backfill reads", () => {
  it("takes the marked záhlaví and stops before the odlišná stanoviska", () => {
    const body = `${"a".repeat(100)}${"b".repeat(1000)}${"c".repeat(50)}`;
    const spans = judgeSpans(body, [
      { kind: "zahlavi", start: 0, end: 100 },
      { kind: "oduvodneni", start: 100, end: 1100 },
      { kind: "stanovisko", start: 1100, end: 1150 },
    ]);
    expect(spans.head).toHaveLength(600); // a záhlaví marked short is read further
    expect(spans.mainEnd).toBe(1100);
    expect(judgeSpans(body, null)).toEqual({ head: body, mainEnd: body.length });
  });

  it("reads the justice.cz solver from the kept document", () => {
    const raw = Buffer.from(JSON.stringify({ header: "…", metadata: { solver: { firstName: "Jiří", lastName: "Křivanec" } } }));
    expect(courtRecord("justice", null, raw)).toEqual({ document: { solver: { firstName: "Jiří", lastName: "Křivanec" } } });
    expect(courtRecord("justice", { item: {} }, Buffer.from("<html>"))).toEqual({ item: {} });
    expect(courtRecord("nss", { "Soudce zpravodaj": "HAVELEC Radovan" }, null)).toEqual({ "Soudce zpravodaj": "HAVELEC Radovan" });
  });
});

describe("judgesLine", () => {
  it("puts the bench on one line", () => {
    expect(
      judgesLine([
        { name: "Zdeněk Kühn", role: "predseda", rapporteur: false, resolved: true },
        { name: "Lucie Dolanská Bányaiová", role: "clen", rapporteur: true, resolved: true },
        { name: "Marie Vokřinkové", role: "clen", rapporteur: false, resolved: false },
        { name: "Jana Profousová", role: "samosoudce", rapporteur: false, resolved: true },
      ]),
    ).toBe("Zdeněk Kühn (předseda); Lucie Dolanská Bányaiová (zpravodajka); Marie Vokřinkové [tvar ze záhlaví]; Jana Profousová (samosoudkyně)");
  });
});
