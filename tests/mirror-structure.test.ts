import { describe, expect, it } from "vitest";
import { deriveStructure, justiceParts, structureOf, verdictText } from "@/src/mirror/structure";

const part = (body: string, s: { start: number; end: number }) => body.slice(s.start, s.end);
const kinds = (body: string) => deriveStructure(body).sections.map((s) => s.kind);

describe("sections by their opening lines", () => {
  const ns = [
    "Nejvyšší soud rozhodl v senátě složeném z předsedy JUDr. A. B. ve věci žalobce C. D., proti žalovanému E. F., o zaplacení 10 000 Kč, t a k t o :",
    "",
    "I. Dovolání se odmítá.",
    "",
    "II. Žalobce je povinen zaplatit žalovanému na náhradě nákladů dovolacího řízení 3 000 Kč.",
    "",
    "O d ů v o d n ě n í (§ 243f odst. 3 o. s. ř.) :",
    "",
    "1. Okresní soud žalobu zamítl. Uvedl tři důvody:",
    "1. první, 2. druhý.",
    "2. Odvolací soud rozsudek potvrdil.",
    "",
    "3. Dovolání není přípustné.",
    "",
    "Poučení: Proti tomuto usnesení není přípustný opravný prostředek.",
    "",
    "V Brně dne 23. 5. 2018",
  ].join("\n");

  it("finds záhlaví, výrok, odůvodnění and poučení, with letter-spaced headings", () => {
    const s = deriveStructure(ns);
    expect(s.sections.map((x) => x.kind)).toEqual(["zahlavi", "vyrok", "oduvodneni", "pouceni"]);
    const vyrok = part(ns, s.sections[1]);
    expect(vyrok.startsWith("I. Dovolání se odmítá.")).toBe(true);
    expect(vyrok.endsWith("3 000 Kč.")).toBe(true);
    expect(part(ns, s.sections[2]).startsWith("O d ů v o d n ě n í")).toBe(true);
    expect(verdictText(ns, s)).toBe(vyrok);
  });

  it("numbers the body paragraphs in sequence, a list inside one is not a new one", () => {
    const s = deriveStructure(ns);
    expect(s.paragraphs.map((p) => p.num)).toEqual(["1", "2", "3"]);
    expect(part(ns, s.paragraphs[0])).toBe("1. Okresní soud žalobu zamítl. Uvedl tři důvody:\n1. první, 2. druhý.");
    expect(part(ns, s.paragraphs[2])).toBe("3. Dovolání není přípustné.");
  });

  it("reads NSS [n] paragraphs and Roman headings, also a numeral alone on its line", () => {
    const nss = "rozhodl takto:\nKasační stížnost se zamítá.\nOdůvodnění:\nI. Vymezení věci\n[1] Žalobce napadl rozhodnutí.\n[2] Krajský soud žalobu zamítl.\nII.\nPosouzení věci\n[3] Kasační stížnost není důvodná.\nPoučení: Proti tomuto rozsudku nejsou opravné prostředky přípustné.";
    const s = deriveStructure(nss);
    expect(s.paragraphs.map((p) => p.num)).toEqual(["1", "2", "3"]);
    expect(s.headings.map((h) => h.text)).toEqual(["I. Vymezení věci", "II. Posouzení věci"]);
  });

  it("without the odůvodnění's heading keeps the výrok to its own paragraphs", () => {
    const nd = "Nejvyšší soud rozhodl takto:\n\nVěc se přikazuje Okresnímu soudu v Liberci.\n\nOkresní soud v České Lípě navrhl přikázání věci, neboť obviněný bydlí v Liberci.\n\nV Brně 5. června 2013";
    const s = deriveStructure(nd);
    expect(verdictText(nd, s)).toBe("Věc se přikazuje Okresnímu soudu v Liberci.");
  });

  it("ends the výrok where a krajský soud opens its reasons with a title numbered like the points", () => {
    const ks = [
      "Krajský soud v Hradci Králové rozhodl samosoudkyní JUDr. A. B. ve věci žalobce C. D., proti žalovanému Ministerstvu vnitra, o žalobě proti rozhodnutí žalovaného, takto:",
      "I. Žaloba se zamítá.",
      "II. Žádný z účastníků nemá právo na náhradu nákladů řízení.",
      "I. Vymezení věci",
      "",
      "1. Žalobce se žalobou domáhal zrušení rozhodnutí žalovaného.",
      "",
      "II. Posouzení věci soudem",
      "",
      "2. Žaloba není důvodná.",
      "",
      "Poučení: Proti tomuto rozsudku lze podat kasační stížnost.",
      "",
      "Opravné usnesení: v záhlaví se opravuje příjmení samosoudkyně.",
      "Odůvodnění:",
      "Soud rozhodl o žalobě výše uvedeným rozsudkem.",
    ].join("\n");
    const s = deriveStructure(ks);
    expect(verdictText(ks, s)).toBe("I. Žaloba se zamítá.\nII. Žádný z účastníků nemá právo na náhradu nákladů řízení.");
    const reasons = s.sections.find((x) => x.kind === "oduvodneni");
    expect(reasons && part(ks, reasons).startsWith("I. Vymezení věci")).toBe(true);
    expect(s.headings.map((h) => h.text)).toEqual(["I. Vymezení věci", "II. Posouzení věci soudem"]);
    expect(s.paragraphs.map((p) => p.num)).toEqual(["1", "2"]);
  });

  it("keeps a výrok whose points only restart, or which a page's header interrupts", () => {
    const restart = "Krajský soud rozhodl takto:\nI. Rozhodnutí žalovaného se zrušuje.\nI. Věc se vrací žalovanému k dalšímu řízení.\nII. Žalovaný je povinen zaplatit žalobci náklady řízení.\nOdůvodnění:\nŽalobce napadl rozhodnutí.";
    expect(verdictText(restart, deriveStructure(restart))?.endsWith("náklady řízení.")).toBe(true);
    const header = "Ústavní soud rozhodl takto:\nI. Rozsudek Městského soudu v Praze se zrušuje.\nI. ÚS 199/97\nII. Ve zbytku se ústavní stížnost odmítá.\nOdůvodnění:\nStěžovatelka napadla rozsudek.";
    expect(verdictText(header, deriveStructure(header))?.endsWith("II. Ve zbytku se ústavní stížnost odmítá.")).toBe(true);
  });

  it("leaves out what it cannot find, and puts a dissent apart", () => {
    // A Sbírka excerpt: the reasons without the výrok.
    expect(kinds("Z odůvodnění:\nSoud prvního stupně rozhodl.")).toEqual(["oduvodneni"]);
    expect(kinds("Soud prvního stupně rozhodl a odvolací soud jeho rozhodnutí potvrdil.")).toEqual([]);
    const us = "Ústavní soud rozhodl takto:\nÚstavní stížnost se zamítá.\nOdůvodnění\n1. Stěžovatel namítá.\n2. Nemá pravdu.\nPoučení: Proti rozhodnutí není odvolání přípustné.\n\nOdlišné stanovisko soudce X\nNesouhlasím.";
    const s = deriveStructure(us);
    expect(s.sections.map((x) => x.kind)).toEqual(["zahlavi", "vyrok", "oduvodneni", "pouceni", "stanovisko"]);
    expect(part(us, s.sections[3])).toBe("Poučení: Proti rozhodnutí není odvolání přípustné.");
  });
});

describe("the výrok where the text does not announce it the usual way", () => {
  const verdict = (body: string) => verdictText(body, deriveStructure(body));

  it("reads a nález worded as in the Sbírka: title, the court's sentence, the výrok, Odůvodnění", () => {
    const nalez = [
      "Nález",
      "",
      "Ústavního soudu - IV. senátu složeného z předsedkyně senátu A. B. a soudců C. D. a E. F. - ze dne 20. května 2014 sp. zn. IV. ÚS 1511/13 ve věci ústavní stížnosti G. H. proti rozsudku Nejvyššího soudu ze dne 31. 1. 2013 č. j. 30 Cdo 3193/2012-184, za účasti Nejvyššího soudu jako účastníka řízení.",
      "",
      "Výrok",
      "",
      "I. Rozsudkem Nejvyššího soudu ze dne 31. 1. 2013 č. j. 30 Cdo 3193/2012-184 bylo porušeno základní právo stěžovatele na soudní ochranu.",
      "",
      "II. Rozsudek Nejvyššího soudu ze dne 31. 1. 2013 č. j. 30 Cdo 3193/2012-184 se ruší.",
      "",
      "Odůvodnění",
      "",
      "I. Skutkové okolnosti případu a obsah napadených rozhodnutí",
      "",
      "1. Ve včasně podané ústavní stížnosti stěžovatel navrhl zrušení v záhlaví uvedeného rozhodnutí.",
    ].join("\n");
    expect(kinds(nalez)).toEqual(["zahlavi", "vyrok", "oduvodneni"]);
    const v = verdict(nalez)!;
    expect(v.startsWith("I. Rozsudkem Nejvyššího soudu")).toBe(true);
    expect(v.endsWith("se ruší.")).toBe(true);
    // The title and the court's sentence in one line, no "Výrok" over the výrok.
    const plenum = "Nález pléna Ústavního soudu složeného z předsedy soudu A. B. a soudců C. D. a E. F. ze dne 27. ledna 2015 sp. zn. Pl. ÚS 19/14 ve věci návrhu na zrušení § 46 zákona č. 258/2000 Sb. (nález byl vyhlášen pod č. 97/2015 Sb.).\n\nNávrh se zamítá.\n\nOdůvodnění\n\nI. Předmět řízení\n\n1. Navrhovatelka se domáhala zrušení napadeného ustanovení.";
    expect(verdict(plenum)).toBe("Návrh se zamítá.");
    // The court's sentence broken into paragraphs: it runs through the one with the case's number.
    const broken = "Nález\nÚstavního soudu\n\n(II. senátu) ze dne 29. září 1999 sp. zn. II.\nÚS 344/98 ve věci ústavní stížnosti M. P. proti rozsudku\nKrajského soudu v Hradci Králové o zamítnutí žaloby na určení vlastnického práva\nk nemovitosti.\n\nNávrh se zamítá.\n\nOdůvodnění\n\nStěžovatelé se domáhali zrušení rozsudku.";
    expect(verdict(broken)).toBe("Návrh se zamítá.");
    // A text that only starts with the word is none of it.
    expect(verdict("Nález\n\nbyl vyhlášen dne 5. 5. 2015.\n\nOdůvodnění\n\nStěžovatel podal ústavní stížnost.")).toBeNull();
  });

  it("finds the opening sentence's takto without its colon, and the výrok in its line", () => {
    const us = "Sp. zn. III. ÚS 21/95\nČESKÁ REPUBLIKA\nUSNESENÍ\nÚstavního soudu České republiky\nÚstavní soud České republiky rozhodl ve věci navrhovatele J. M.,\nt a k t o\nNávrh se o d m í t á .\nO d ů v o d n ě n í :\nNavrhovatel podal k Ústavnímu soudu ústavní stížnost.";
    expect(kinds(us)).toEqual(["zahlavi", "vyrok", "oduvodneni"]);
    expect(verdict(us)).toBe("Návrh se o d m í t á .");
    const ns = "Nejvyšší soud rozhodl ve věci žalobce A. B. proti žalované C. D., o dovolání žalobce proti rozsudku Krajského soudu v Brně ze dne 22. října 2014, č. j. 54 Co 1033/2013-181, takto.\n\nI. Dovolání se odmítá.\n\nII. Žádný z účastníků nemá právo na náhradu nákladů dovolacího řízení.\n\nO d ů v o d n ě n í :\n\nŽalobce podal dovolání.";
    expect(verdict(ns)).toBe("I. Dovolání se odmítá.\n\nII. Žádný z účastníků nemá právo na náhradu nákladů dovolacího řízení.");
    const ks = "Krajský soud v Českých Budějovicích rozhodl ve věci\nžalobce: A. B.\nproti žalovanému: Krajský úřad Jihočeského kraje\nza účasti: I) F. M.\ntakto: I. Žaloba se zamítá.\nII. Žalovanému se náhrada nákladů řízení nepřiznává.\nodůvodnění:\n1. Žalobou doručenou dne 4. 9. 2017 se žalobce domáhal zrušení rozhodnutí.";
    expect(verdict(ks)).toBe("I. Žaloba se zamítá.\nII. Žalovanému se náhrada nákladů řízení nepřiznává.");
    // A stray character after the colon.
    expect(verdict("Krajský soud v Brně rozhodl o žalobě proti rozhodnutí žalovaného, t a k t o : ¨\n\nI. Žaloba s e z a m í t á .\n\nO d ů v o d n ě n í :\n\nŽalobce napadl rozhodnutí.")).toBe("I. Žaloba s e z a m í t á .");
  });

  it("takes no takto of the reasons for the opening", () => {
    // Under the reasons' heading.
    const quoted = "Řízení se zastavuje.\n\nOdůvodnění:\n\nStěžovatel vzal ústavní stížnost zpět. Ustanovení § 77 zní takto:\n\nVezme-li navrhovatel návrh zpět, soud řízení zastaví.";
    expect(kinds(quoted)).toEqual(["zahlavi", "oduvodneni"]);
    // A text with no takto in its opening, the výrok and the reasons' sentences first.
    const justice = [
      "Okresní soud v Jeseníku rozhodl samosoudcem JUDr. A. B. ve věci",
      "manžela: C. D.",
      "a",
      "manželky: E. D.",
      "o rozvod manželství",
      "",
      "I. Manželství manžela C. D. a manželky E. D., uzavřené dne 1. 1. 2010 v Jeseníku, se rozvádí.",
      "II. Žádný z účastníků nemá právo na náhradu nákladů řízení.",
      "",
      "1. Soud v odůvodnění uvádí pouze závěr o skutkovém stavu a stručné právní posouzení věci.",
      "2. Předmětem řízení je rozhodnutí o rozvodu manželství na základě společného návrhu manželů.",
      "3. Po právní stránce posoudil soud věc takto:",
      "Manželství je trvale, hluboce a nenapravitelně rozvráceno.",
    ].join("\n");
    expect(verdict(justice)).toBeNull();
    // The výrok would be in the line of the takto: only the court's own sentence has it there.
    const sameLine = "Okresní soud v Karlových Varech rozhodl samosoudkyní Mgr. A. B. ve věci\nžalobkyně: C. D.\nproti\nžalované: E. F.\npro 5 047 Kč\n\nI. Žalovaná je povinna zaplatit žalobkyni 5 047 Kč.\n\n1. Na základě uvedeného závěru o skutkovém stavu posoudil soud věc po právní stránce takto: Podle § 2 zákona č. 168/1999 Sb. je pojistník povinen platit pojistné.";
    expect(verdict(sameLine)).toBeNull();
  });

  it("knows the opening sentence whole in its line after another document's end", () => {
    const tail = [
      "Dovolací soud proto napadený rozsudek zrušil a věc vrátil odvolacímu soudu k dalšímu řízení.",
      "Právní názor vyslovený v tomto rozsudku je pro odvolací soud závazný.",
      "Proti tomuto rozsudku není přípustný opravný prostředek.",
      "",
      "Nejvyšší soud České republiky rozhodl v senátě složeném z předsedy JUDr. A. B. ve věci žalobce C. D. proti žalovanému E. F., o určení vlastnictví, takto:",
      "",
      "Rozsudek Krajského soudu v Brně ze dne 3. 2. 2004 se zrušuje a věc se vrací tomuto soudu k dalšímu řízení.",
      "",
      "O d ů v o d n ě n í :",
      "",
      "Okresní soud žalobu zamítl.",
    ].join("\n");
    expect(verdict(tail)).toBe("Rozsudek Krajského soudu v Brně ze dne 3. 2. 2004 se zrušuje a věc se vrací tomuto soudu k dalšímu řízení.");
  });

  it("starts the reasons of a krajský soud that writes no Odůvodnění over them", () => {
    const opening = "Městský soud v Praze rozhodl v senátě složeném z předsedy A. B. a soudců C. D. a E. F. ve věci žalobce G. H. proti žalovanému Ministerstvu spravedlnosti, o žalobě proti rozhodnutí žalovaného, takto:";
    const points = "I. Žaloba se zamítá.\nII. Žádný z účastníků nemá právo na náhradu nákladů řízení.";
    // "I." alone on its line, the title under it.
    const alone = `${opening}\n${points}\n\nI.\nSkutkový stav\n1. Vláda České republiky dne 12. července 2021 jmenovala nejvyššího státního zástupce.\n2. Žalobce se žalobou domáhal zrušení tohoto rozhodnutí.`;
    expect(verdict(alone)).toBe(points);
    expect(kinds(alone)).toEqual(["zahlavi", "vyrok", "oduvodneni"]);
    expect(deriveStructure(alone).paragraphs.map((p) => p.num)).toEqual(["1", "2"]);
    // A heading by its name.
    const named = `${opening}\n${points}\nVymezení věci\n1. Žalobce se žalobou domáhal přezkoumání rozhodnutí žalovaného.\n2. Žalovaný navrhl zamítnutí žaloby.`;
    expect(verdict(named)).toBe(points);
    expect(part(named, deriveStructure(named).sections[2]).startsWith("Vymezení věci")).toBe(true);
    // Numbered paragraphs right under the points.
    const numbered = `${opening}\n${points}\n1. Žalobci se žalobou domáhali zrušení rozhodnutí.\n2. Žalovaný navrhl zamítnutí žaloby.\n3. Soud ve věci rozhodl bez jednání.\n4. Žaloba není důvodná.`;
    expect(verdict(numbered)).toBe(points);
    // A výrok that numbers its own points is not cut at them.
    const own = "Nejvyšší správní soud rozhodl ve věci žalobce A. B. proti žalovanému C. D., takto:\n\n1. Kasační stížnost se zamítá.\n\n2. Žalobce nemá právo na náhradu nákladů řízení.\n\n3. Žalovanému se náhrada nákladů řízení nepřiznává.\n\nO d ů v o d n ě n í :\n\nŽalobce napadl rozsudek krajského soudu.";
    expect(verdict(own)!.endsWith("nepřiznává.")).toBe(true);
  });

  it("does not stretch the výrok to a heading far below its paragraphs", () => {
    const joined = "Nejvyšší správní soud rozhodl ve věci žalobce A. B. proti žalovanému Finančnímu ředitelství v Brně, takto:\n\nVěci vedené pod sp. zn. 1 Afs 27/2008 a 1 Afs 28/2008 se spojují ke společnému projednání.\n\nŽalobce podal dvě kasační stížnosti proti rozsudkům téhož krajského soudu.\n\nShrnutí\n\nSoud proto věci spojil.";
    expect(verdict(joined)).toBe("Věci vedené pod sp. zn. 1 Afs 27/2008 a 1 Afs 28/2008 se spojují ke společnému projednání.");
    // A kárný senát's long výrok ends at the reasons' numbered title all the same.
    const karny = "Nejvyšší správní soud jako soud kárný rozhodl o návrhu předsedy krajského soudu, takto:\n\nPodle § 19 odst. 1 zákona č. 7/2002 Sb. s e\n\nMgr. Z. H.,\nsoudkyně Krajského soudu v Brně,\n\nu z n á v á v i n n o u , ž e\n\nzpůsobila průtahy v řízení.\n\nI. Obsah návrhu na zahájení řízení\n\n[1.] Předseda krajského soudu podal návrh na zahájení kárného řízení.";
    expect(verdict(karny)!.endsWith("způsobila průtahy v řízení.")).toBe(true);
  });

  it("reads the reasons' heading as courts mistype it, and Poučení alone on its line", () => {
    const body = (heading: string) => `Ústavní soud rozhodl o ústavní stížnosti A. B. proti usnesení Nejvyššího soudu, takto:\n\nÚstavní stížnost se odmítá.\n\n${heading}\n\nStěžovatel se domáhal zrušení napadeného rozhodnutí.\n\nPoučení\n\nProti usnesení Ústavního soudu není odvolání přípustné.`;
    for (const heading of ["O d v ů v o d n ě n í :", "Odůvodněni:", "Odůvodnění::", "Odůvodnění.:", "Odvodnění:", "Odůvdnění:", "lOdůvodnění", "I. Odůvodnění:"]) {
      expect(kinds(body(heading)), heading).toEqual(["zahlavi", "vyrok", "oduvodneni", "pouceni"]);
      expect(verdict(body(heading)), heading).toBe("Ústavní stížnost se odmítá.");
    }
    // Words of their own.
    for (const line of ["Odškodnění", "Odvolání:"]) expect(kinds(body(line)), line).toEqual(["zahlavi", "vyrok", "pouceni"]);
    // In quotation marks it heads a text the výrok words; the decision's own reasons come under theirs.
    const corrected = 'Ústavní soud rozhodl o opravě usnesení ze dne 12. 6. 2013, takto:\n\nOdůvodnění usnesení se opravuje tak, že zní následovně:\n\n"Odůvodněni:\n\nStěžovatel podal návrh."\n\nOdůvodnění:\n\nV usnesení došlo k písařské chybě.';
    const s = deriveStructure(corrected);
    expect(part(corrected, s.sections.find((x) => x.kind === "oduvodneni")!).startsWith("Odůvodnění:\n\nV usnesení")).toBe(true);
  });

  it("ends the výrok at Odůvodnění closing its line without the colon, not at the word in its sentence", () => {
    const inline = "Ústavní soud rozhodl o návrhu A. B., takto:\nNávrh se odmítá. Odůvodnění\nNavrhovatel podal návrh, který nemá náležitosti.";
    expect(verdict(inline)).toBe("Návrh se odmítá.");
    const spaced = "Ústavní soud České republiky rozhodl ve věci navrhovatele B. Ch.,\nt a k t o\nNávrh se o d m í t á O d ů v o d n ě n í\nNavrhovatel podal dne 18. 2. 1997 ústavní stížnost.";
    expect(verdict(spaced)).toBe("Návrh se o d m í t á");
    const word = "Nejvyšší soud rozhodl ve věci žalobce A. B., takto:\n\nVěc se přikazuje Okresnímu soudu v Liberci, toto usnesení neobsahuje podle § 169 odst. 2 o. s. ř. odůvodnění.\n\nV Brně dne 5. června 2013";
    expect(verdict(word)!.endsWith("odůvodnění.")).toBe(true);
  });

  it("reads the výrok under an Odůvodnění heading that stands a paragraph too high", () => {
    const opening = "Krajský soud v Praze rozhodl samosoudkyní A. B. ve věci žalobce C. D. proti žalované České správě sociálního zabezpečení, o žalobě proti rozhodnutí žalované ze dne 22. 10. 2024,\ntakto:\nOdůvodnění:\n";
    const titled = `${opening}I. Žaloba se zamítá.\nII. Žádný z účastníků nemá právo na náhradu nákladů řízení.\nI. Vymezení věci\n1. Žalobci byl přiznán předčasný starobní důchod.\n2. Žalovaná žádost zamítla.`;
    expect(verdict(titled)).toBe("I. Žaloba se zamítá.\nII. Žádný z účastníků nemá právo na náhradu nákladů řízení.");
    expect(part(titled, deriveStructure(titled).sections[2]).startsWith("I. Vymezení věci")).toBe(true);
    // The numerals alone on their lines.
    const alone = `${opening}I.\nNávrh se zamítá.\nII.\nŽádný z účastníků nemá právo na náhradu nákladů řízení.\n\nI.\nNávrh\n1. Navrhovatel vyslovil podezření na neplatnost voleb.`;
    expect(verdict(alone)).toBe("I.\nNávrh se zamítá.\nII.\nŽádný z účastníků nemá právo na náhradu nákladů řízení.");
    // Nothing marks the reasons: they start after the výrok's paragraphs.
    const plain = "Nejvyšší soud rozhodl ve věci žalobce A. B. proti žalovanému C. D., o dovolání žalobce, takto:\n\nO d ů v o d n ě n í:\n\nI. Dovolání se odmítá.\n\nII. Žádný z účastníků nemá právo na náhradu nákladů dovolacího řízení.\n\nObvodní soud pro Prahu 4 žalobu zamítl.";
    expect(kinds(plain)).toEqual(["zahlavi", "vyrok", "oduvodneni"]);
    expect(verdict(plain)!.endsWith("dovolacího řízení.")).toBe(true);
    expect(part(plain, deriveStructure(plain).sections[2])).toBe("Obvodní soud pro Prahu 4 žalobu zamítl.");
  });

  it("leaves a text without its výrok without one", () => {
    const missing = "Krajský soud v Plzni rozhodl ve věci žalobkyně A. B. proti žalované Komisi pro rozhodování ve věcech pobytu cizinců, o žalobě proti rozhodnutí žalované\ntakto:\n\nOdůvodnění:\nI.\nNapadené rozhodnutí\n1. Žalobkyně se žalobou domáhala zrušení rozhodnutí žalované.";
    expect(kinds(missing)).toEqual(["zahlavi", "oduvodneni"]);
  });
});

describe("justice: the finaldoc's sections, exact", () => {
  const parts = { header: "Okresní soud rozhodl", verdict: "I. Žaloba se zamítá.", justification: "1. Žalobce se domáhal.\n2. Soud zjistil.", information: "Proti rozsudku lze podat odvolání." };
  const body = [parts.header, parts.verdict, parts.justification, parts.information].join("\n\n");

  it("places each section where the text joins them", () => {
    const s = justiceParts(body, parts)!;
    expect(s.map((x) => [x.kind, part(body, x)])).toEqual([
      ["zahlavi", parts.header],
      ["vyrok", parts.verdict],
      ["oduvodneni", parts.justification],
      ["pouceni", parts.information],
    ]);
    expect(justiceParts(body + " navíc", parts)).toBeNull();
  });

  it("takes them from the stored finaldoc JSON, the numbering from the odůvodnění", () => {
    const json = { header: [{ texts: [{ text: parts.header }] }], verdict: [{ texts: [{ text: parts.verdict }] }], justification: [{ texts: [{ text: "1. Žalobce se domáhal." }] }, { texts: [{ text: "2. Soud zjistil." }] }], information: [{ texts: [{ text: parts.information }] }] };
    const s = structureOf("justice", body, new TextEncoder().encode(JSON.stringify(json)));
    expect(s.sections.map((x) => x.kind)).toEqual(["zahlavi", "vyrok", "oduvodneni", "pouceni"]);
    expect(s.paragraphs.map((p) => p.num)).toEqual(["1", "2"]);
    expect(structureOf("justice", body, new TextEncoder().encode("not json")).sections.map((x) => x.kind)).toEqual([]);
  });
});
