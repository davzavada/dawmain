import { describe, expect, it } from "vitest";
import { outcomeFromMeta, outcomeOf, readVerdict, verdictPoints } from "@/src/mirror/outcome";
import { outcomeLine } from "@/src/sources/mirror";
import type { MirrorSource } from "@/src/mirror/types";

/** How a decision came out — the výroky below are real ones, shortened. */

const codes = (verdict: string, source: MirrorSource = "ns") => readVerdict(verdict, source)?.codes;

describe("the points of a výrok", () => {
  it("splits at Roman numerals taken in their order", () => {
    expect(verdictPoints("I. Dovolání se odmítá. II. Žádný z účastníků nemá právo na náhradu nákladů dovolacího řízení.")).toHaveLength(2);
    expect(verdictPoints("I.) Žalovaný je povinen zaplatit žalobkyni částku 802 877,52 Kč.\nII.) Žalovaný je povinen zaplatit žalobkyni na náhradu nákladů řízení částku 502 316 Kč.")).toHaveLength(2);
    // The initials of an anonymized name are no point.
    expect(verdictPoints("Podle § 265i odst. 1 písm. b) tr. ř. se dovolání obviněného V. H. odmítá.")).toHaveLength(1);
  });

  it("reads an unnumbered výrok by its paragraphs, a lower-case line belonging to the one before", () => {
    expect(
      verdictPoints("1. Žalovaný je povinen zaplatit žalobkyni částku ve výši 11 150 Kč,\nto vše do tří dnů od právní moci rozsudku.\n2. Žaloba, aby žalovanému byla uložena povinnost zaplatit žalobkyni částku 8 700 Kč, se zamítá."),
    ).toHaveLength(2);
  });

  it("stops where the stored výrok runs on into the reasoning", () => {
    expect(codes("I. Žaloba se zamítá.\nII. Žádný z účastníků nemá právo na náhradu nákladů řízení.\nOdůvodnění\n1. Žalobce se domáhá zrušení rozhodnutí, kterým žalovaný jeho žádosti nevyhověl; soud žalobě vyhovuje jen zčásti a rozhodnutí zrušuje.", "nss")).toEqual(["zamitnuto"]);
  });
});

describe("the outcomes a výrok states", () => {
  it("reads the verbs of the higher courts, letter-spaced or not", () => {
    expect(codes("Dovolání se odmítá.")).toEqual(["odmitnuto"]);
    expect(codes("Podle § 265i odst. 1 písm. b) tr. ř. se dovolání obviněného T. B. o d m í t á .")).toEqual(["odmitnuto"]);
    expect(codes("Kasační stížnost s e  z a m í t á .", "nss")).toEqual(["zamitnuto"]);
    expect(codes("Rozsudek Městského soudu v Praze ze dne 18. února 2009, č. j. 23 Co 547/2008-93, se zrušuje a věc se vrací soudu prvního stupně k dalšímu řízení.")).toEqual(["zruseno"]);
    expect(codes("Usnesení Krajského soudu v Brně ze dne 15. 1. 2008 se ruší.", "us")).toEqual(["zruseno"]);
    expect(codes("Řízení se zastavuje.")).toEqual(["zastaveno"]);
  });

  it("gives every outcome once, in one order", () => {
    expect(codes("I. Řízení o dovolání žalobce se zastavuje. II. Dovolání žalované se odmítá. III. Žádný z účastníků nemá právo na náhradu nákladů dovolacího řízení.")).toEqual(["odmitnuto", "zastaveno"]);
    expect(codes("I. Kasační stížnost proti usnesení ze dne 28. 6. 2013 se odmítá. II. Kasační stížnost proti usnesení ze dne 30. 1. 2014 se zamítá.", "nss")).toEqual(["zamitnuto", "odmitnuto"]);
  });

  it("leaves out costs and side requests", () => {
    expect(codes("I. Dovolání se odmítá. II. Žalovaná je povinna zaplatit žalobkyni na náhradě nákladů dovolacího řízení částku 4 114 Kč do tří dnů od právní moci tohoto usnesení.")).toEqual(["odmitnuto"]);
    expect(codes("I. Dovolání se zamítá. II. Návrh na odklad vykonatelnosti napadeného rozsudku se odmítá.")).toEqual(["zamitnuto"]);
    expect(readVerdict("Návrh žalobce na odklad vykonatelnosti rozsudku Městského soudu v Praze ze dne 20. 9. 2018 se zamítá.", "ns")).toEqual({ codes: [], unread: 0 });
    expect(codes("Činnost politické strany se pozastavuje.", "nss")).toEqual([]);
  });

  it("reads the review of a decision on a side request", () => {
    expect(codes("Usnesení soudu prvního stupně se mění tak, že se zamítá návrh na nařízení předběžného opatření, jímž se navrhovatel domáhal, aby soud uložil účastnici povinnost.", "justice")).toEqual(["zmeneno"]);
    expect(codes("Usnesení okresního soudu o přerušení řízení se zrušuje.", "justice")).toEqual(["zruseno"]);
  });

  it("takes what follows 'se mění tak, že' for the new wording", () => {
    expect(codes("I. Rozsudek soudu prvního stupně se ve výroku I. mění tak, že žaloba se pro část smluvní pokuty ve výši 13 745 500 Kč zamítá; v dalším se v tomto výroku potvrzuje.", "justice")).toEqual(["potvrzeno", "zmeneno"]);
    expect(codes("Rozsudek okresního soudu se mění takto:\nŽalovaný je povinen zaplatit žalobkyni částku 17 736,41 Kč do tří dnů od právní moci rozsudku.", "justice")).toEqual(["zmeneno"]);
    // A first instance that sets maintenance anew only notes the judgment it thereby changes.
    expect(codes("I. Vyživovací povinnost žalobce k žalované se s účinností od 1. 9. 2026 zrušuje.\nII. Tím se mění rozsudek okresního soudu ze dne 4. 10. 2013.", "justice")).toEqual(["vyhoveno"]);
  });

  it("knows a claim granted at first instance", () => {
    expect(codes("I. Žalovaný je povinen zaplatit žalobkyni částku 15 967,01 Kč s úrokem z prodlení ve výši 11,5 % ročně od 26. 5. 2026 do zaplacení, do tří dnů od právní moci rozsudku.\nII. Žalovaný je povinen zaplatit žalobkyni na náhradě nákladů řízení částku 2 615 Kč.", "justice")).toEqual(["vyhoveno"]);
    expect(codes("I. Manželství účastníků uzavřené dne 7. 6. 2017 se rozvádí.\nII. Žádný z manželů nemá právo na náhradu nákladů řízení.", "justice")).toEqual(["vyhoveno"]);
    expect(codes("I. Určuje se, že ukončení pracovního poměru výpovědí ze dne 21. 6. 2021 je neplatné.", "justice")).toEqual(["vyhoveno"]);
    // What a first instance "zrušuje" is a decision only when it names one.
    expect(codes("I. Společné jmění manželů se zrušuje.\nII. Žádný z účastníků nemá právo na náhradu nákladů řízení.", "justice")).toEqual(["vyhoveno"]);
    expect(codes("I. Výživné stanovené žalobci naposledy rozsudkem Okresního soudu v Ostravě ze dne 16. 10. 2019 se zrušuje.", "justice")).toEqual(["vyhoveno"]);
    expect(codes("I. Rozsudek okresního soudu se zrušuje a věc se mu vrací k dalšímu řízení.", "justice")).toEqual(["zruseno"]);
  });

  it("tells a claim granted in part from a petition quoted and dismissed", () => {
    expect(codes("I. Žalovaná je povinna zaplatit žalobkyni 22 620 Kč.\nII. Co do částky 4 080 Kč se žaloba zamítá.\nIII. Žádný z účastníků nemá právo na náhradu nákladů řízení.", "justice")).toEqual(["vyhoveno", "zamitnuto"]);
    expect(codes("I. Žalovaný je povinen zaplatit žalobkyni částku 4 768 Kč do tří dnů od právní moci tohoto rozsudku a ve zbylém rozsahu se žaloba zamítá.", "justice")).toEqual(["vyhoveno", "zamitnuto"]);
    expect(codes("Žaloba s tím, že žalovaný je povinen zaplatit žalobci úrok z prodlení ve výši 8,25 % z částky 2 620 515 Kč, se zamítá.", "justice")).toEqual(["zamitnuto"]);
    expect(codes("I. Návrh, aby soud rozhodl, že žalovaná je povinna zaplatit žalobci částku 50 000 Kč, se zamítá.\nII. Žalobce je povinen zaplatit žalované náklady řízení 2 785 Kč.", "justice")).toEqual(["zamitnuto"]);
    expect(codes("Žalovaný je povinen zaplatit žalobkyni 8 000 Kč do tří dnů od právní moci rozsudku.\nŽaloba se co do částky 2 600 Kč zamítá.\nŽádný z účastníků nemá právo na náhradu nákladů řízení.", "justice")).toEqual(["vyhoveno", "zamitnuto"]);
  });

  it("sees the performance ordered in one breath with the costs", () => {
    expect(codes("Žalovaná je povinna zaplatit žalobci částku 1 164 Kč a na náhradu nákladů řízení částku 1 489 Kč, tuto k rukám advokáta, to vše do tří dnů od právní moci rozsudku.", "justice")).toEqual(["vyhoveno"]);
    expect(codes("Žalovaný je povinen do tří dnů od právní moci tohoto rozsudku zaplatit žalobkyni částku 1 730 Kč s úrokem z prodlení a k rukám právní zástupkyně žalobkyně náhradu nákladů řízení ve výši 1 489 Kč.", "justice")).toEqual(["vyhoveno"]);
    expect(readVerdict("Žalovaný je povinen zaplatit žalobci na náhradě nákladů řízení částku 2 000 Kč k rukám Mgr. Jana Nováka do tří dnů od právní moci usnesení.", "justice")).toEqual({ codes: [], unread: 0 });
  });

  it("reads nothing from a correcting ruling, which quotes the výrok it corrects", () => {
    expect(readVerdict("Rozsudek Okresního soudu v Třebíči ze dne 16. 9. 2021 se ve výroku II. opravuje tak, že tento výrok správně zní:\nŽaloba se zamítá.\nŽalobci jsou povinni zaplatit žalovanému náhradu nákladů řízení.", "justice")).toEqual({ codes: [], unread: 0 });
  });

  it("keeps guilt apart from what the judgment orders besides", () => {
    expect(codes("Obžalovaný J. N. je vinen, že dne 3. 5. 2022 v Brně odcizil věc.\nOdsuzuje se k trestu odnětí svobody v trvání šesti měsíců.\nPodle § 228 odst. 1 tr. ř. je obžalovaný povinen nahradit poškozenému škodu ve výši 5 000 Kč.", "justice")).toEqual(["vina"]);
    expect(codes("Obžalovaný se podle § 226 písm. b) tr. ř. zprošťuje obžaloby.", "justice")).toEqual(["zprosteni"]);
  });

  it("knows a violation found, not one denied", () => {
    expect(codes("I. Usnesením Nejvyššího soudu ze dne 6. prosince 2017 bylo porušeno právo stěžovatele na soudní ochranu. II. Toto usnesení se ruší.", "us")).toEqual(["vyhoveno", "zruseno"]);
    expect(codes("Pravomocným rozsudkem Okresního soudu v Mostě ze dne 16. 2. 2021 byl porušen zákon v neprospěch obviněného. Napadený rozsudek se zrušuje.")).toEqual(["vyhoveno", "zruseno"]);
    expect(readVerdict("Příkazem soudce Obvodního soudu pro Prahu 5 ze dne 1. 11. 2018 nebyl porušen zákon.", "ns")).toEqual({ codes: [], unread: 1 });
  });

  it("reads a granted action of the administrative courts, and their money as costs", () => {
    expect(codes("I. Určuje se, že zásah žalovaného spočívající ve vykázání žalobce byl nezákonný. II. Žalovanému se zakazuje v zásahu pokračovat. III. Žalovaný je povinen zaplatit žalobci náhradu nákladů řízení.", "nss")).toEqual(["vyhoveno"]);
    expect(codes("Žalovanému se ukládá povinnost vydat rozhodnutí o žádosti žalobkyně do 60 dnů od právní moci tohoto rozsudku.", "nss")).toEqual(["vyhoveno"]);
    expect(codes("I. Rozhodnutí Policie ČR ze dne 6. 6. 2008 se zrušuje pro nicotnost. II. Žalovaná je povinna uhradit žalobci náklady právního zastoupení ve výši 19 400 Kč.", "nss")).toEqual(["zruseno"]);
  });

  it("leaves what it does not know unread, where the NS and the ÚS decide no claims", () => {
    expect(readVerdict("Určuje se, že věc projedná a rozhodne Okresní soud v Náchodě.", "ns")).toEqual({ codes: [], unread: 1 });
    expect(readVerdict("Věc se postupuje rozšířenému senátu.", "nss")).toEqual({ codes: [], unread: 1 });
  });

  it("reads nothing from a whole decision stored as its výrok", () => {
    expect(readVerdict("ČESKÁ REPUBLIKA R O Z S U D E K J M É N E M R E P U B L I K Y Nejvyšší správní soud rozhodl v senátu složeném z předsedy … takto: Kasační stížnost se zamítá.", "nss")).toBeNull();
    expect(readVerdict("   ", "ns")).toBeNull();
  });
});

describe("the court's own word", () => {
  it("maps justice.cz and the NSS labels to the one vocabulary", () => {
    expect(outcomeFromMeta("justice", { document: { caseResultType: ["ZAMITNUTI", "VYHOVENI"] } })).toEqual({ codes: ["vyhoveno", "zamitnuto"], label: "ZAMITNUTI, VYHOVENI" });
    expect(outcomeFromMeta("justice", { document: { caseResultType: ["VRACENI"] } })?.codes).toEqual(["zruseno"]);
    expect(outcomeFromMeta("justice", { document: { caseResultType: ["OSTATNI"] } })?.codes).toEqual(["jine"]);
    expect(outcomeFromMeta("justice", { document: { caseResultType: [] } })).toBeNull();
    expect(outcomeFromMeta("nss", { "Výrok rozhodnutí NSS": "zrušeno a vráceno" })).toEqual({ codes: ["zruseno"], label: "zrušeno a vráceno" });
    expect(outcomeFromMeta("nss", { "Výrok rozhodnutí NSS": "zamítnuto + odmítnuto" })?.codes).toEqual(["zamitnuto", "odmitnuto"]);
    expect(outcomeFromMeta("nss", { "Výrok rozhodnutí NSS": "odkladný účinek: přiznání" })?.codes).toEqual(["jine"]);
    expect(outcomeFromMeta("ns", { anything: 1 })).toBeNull();
  });
});

describe("the outcome of a decision", () => {
  const dismissed = "I. Žaloba o zaplacení částky 76 389,14 Kč se zamítá.\nII. Žádný z účastníků nemá právo na náhradu nákladů řízení.";

  it("lets the výrok decide and keeps the court's label beside it", () => {
    // justice.cz marks plain dismissals "VYHOVENI, ZAMITNUTI".
    expect(outcomeOf({ source: "justice", verdict: dismissed, meta: { document: { caseResultType: ["VYHOVENI", "ZAMITNUTI"] } } })).toEqual({
      codes: ["zamitnuto"],
      label: "VYHOVENI, ZAMITNUTI",
      via: "vyrok",
    });
    expect(outcomeOf({ source: "ns", verdict: "Dovolání se odmítá.", meta: null })).toEqual({ codes: ["odmitnuto"], label: null, via: "vyrok" });
  });

  it("hears the court where the výrok is missing or holds a point it cannot read", () => {
    expect(outcomeOf({ source: "nss", verdict: null, meta: { "Výrok rozhodnutí NSS": "zrušeno a vráceno" } })).toEqual({ codes: ["zruseno"], label: "zrušeno a vráceno", via: "metadata" });
    const adoption = "I. Zletilá A. B. se osvojuje C. D., a to způsobem, který je obdobou osvojení nezletilého.\nII. Žádný z účastníků nemá právo na náhradu nákladů řízení.";
    expect(outcomeOf({ source: "justice", verdict: adoption, meta: { document: { caseResultType: ["VYHOVENI"] } } })).toMatchObject({ codes: ["vyhoveno"], via: "metadata" });
    expect(outcomeOf({ source: "justice", verdict: adoption, meta: null })).toEqual({ codes: ["jine"], label: null, via: "vyrok" });
  });

  it("does not hear the court over a výrok that is all procedure", () => {
    // The label of a correcting ruling is that of the case it corrects.
    expect(outcomeOf({ source: "justice", verdict: "Rozsudek ze dne 3. 3. 2026 se v záhlaví opravuje tak, že datum narození žalovaného správně zní 1. 1. 1980.", meta: { document: { caseResultType: ["VYHOVENI"] } } })).toEqual({
      codes: ["jine"],
      label: "VYHOVENI",
      via: "vyrok",
    });
  });

  it("is null without a výrok and without a word of the court", () => {
    expect(outcomeOf({ source: "us", verdict: null, meta: null })).toBeNull();
    expect(outcomeOf({ source: "ns", verdict: "", meta: {} })).toBeNull();
  });
});

describe("the outcome on one line", () => {
  it("names the codes and adds a label that says more", () => {
    expect(outcomeLine({ codes: ["vyhoveno", "zamitnuto"], label: "VYHOVENI, ZAMITNUTI" })).toBe("vyhověno, zamítnuto");
    expect(outcomeLine({ codes: ["zruseno"], label: "zrušeno a vráceno" })).toBe("zrušeno (soud uvádí: zrušeno a vráceno)");
    expect(outcomeLine({ codes: ["odmitnuto"], label: "odmítnuto" })).toBe("odmítnuto");
    expect(outcomeLine({ codes: ["jine"], label: null })).toBe("jiný výsledek");
  });
});
