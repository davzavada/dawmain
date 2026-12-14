/**
 * Lists the infoSoud client reads instead of asking the API for them on every
 * call. GENERATED from live captures of 2026-12-01 — the API's own court
 * lists (GET /organizace/lov, /organizace/podrizene/lov), its register list
 * (GET /spisova-znacka/druh/lovkod), and the labels the infosoud.gov.cz web
 * application shows for every event and attribute code. The captures are in
 * tests/fixtures/infosoud/ciselniky/, and tests/infosoud.test.ts fails when
 * this file and they disagree.
 *
 * `justice` are the rozhodnuti.justice.cz court codes (JUSTICE_COURT_CODES)
 * of the same court. The two code sets cannot be paired by their letters:
 * justice.cz OSBR is Beroun, infoSoud's …BR is Bruntál. Every pair here was
 * confirmed with a real case — the decision date the mirror holds found as a
 * "Vydání rozhodnutí" event at that infoSoud court. A court's pobočka
 * (KSOSOL, OSKIHA…) is its main court here: infoSoud keeps a pobočka's cases
 * under the main court's code and answers "neexistuje" under the pobočka's.
 * `locative` is the court's name as decisions write it ("Okresní soud v
 * Berouně"), which the nominative in `name` does not always share a stem with.
 */

export interface InfosoudCourt {
  /** infoSoud organisation code — the value of okresniSoud / druhOrganizace. */
  code: string;
  /** The name the API gives ("Okresní soud Beroun"). */
  name: string;
  justice: readonly string[];
  locative: readonly string[];
}

export const INFOSOUD_COURTS: readonly InfosoudCourt[] = [
  { code: "KSJIMBM", name: "Krajský soud Brno", justice: ["KSBR", "KSBRJI", "KSBRZL"], locative: ["Krajský soud v Brně"] },
  { code: "KSJICCB", name: "Krajský soud České Budějovice", justice: ["KSCB", "KSCBTA"], locative: ["Krajský soud v Českých Budějovicích"] },
  { code: "KSVYCHK", name: "Krajský soud Hradec Králové", justice: ["KSHK", "KSHKPA"], locative: ["Krajský soud v Hradci Králové"] },
  { code: "KSSEMOS", name: "Krajský soud Ostrava", justice: ["KSOS", "KSOSOL"], locative: ["Krajský soud v Ostravě"] },
  { code: "KSZPCPM", name: "Krajský soud Plzeň", justice: ["KSPL", "KSPLKV"], locative: ["Krajský soud v Plzni"] },
  { code: "KSSTCAB", name: "Krajský soud Praha", justice: ["KSPH"], locative: ["Krajský soud v Praze"] },
  { code: "KSSCEUL", name: "Krajský soud Ústí nad Labem", justice: ["KSUL", "KSULLI"], locative: ["Krajský soud v Ústí nad Labem"] },
  { code: "MSPHAAB", name: "Městský soud Praha", justice: ["MSPH"], locative: ["Městský soud v Praze"] },
  { code: "VSSEMOL", name: "Vrchní soud Olomouc", justice: ["VSOL"], locative: ["Vrchní soud v Olomouci"] },
  { code: "VSPHAAB", name: "Vrchní soud Praha", justice: ["VSPH"], locative: ["Vrchní soud v Praze"] },
  { code: "OSJIMBM", name: "Městský soud Brno", justice: ["MSBR"], locative: ["Městský soud v Brně"] },
  { code: "OSPHA01", name: "Obvodní soud Praha 1", justice: ["OSPH01"], locative: ["Obvodní soud pro Prahu 1"] },
  { code: "OSPHA10", name: "Obvodní soud Praha 10", justice: ["OSPH10"], locative: ["Obvodní soud pro Prahu 10"] },
  { code: "OSPHA02", name: "Obvodní soud Praha 2", justice: ["OSPH02"], locative: ["Obvodní soud pro Prahu 2"] },
  { code: "OSPHA03", name: "Obvodní soud Praha 3", justice: ["OSPH03"], locative: ["Obvodní soud pro Prahu 3"] },
  { code: "OSPHA04", name: "Obvodní soud Praha 4", justice: ["OSPH04"], locative: ["Obvodní soud pro Prahu 4"] },
  { code: "OSPHA05", name: "Obvodní soud Praha 5", justice: ["OSPH05"], locative: ["Obvodní soud pro Prahu 5"] },
  { code: "OSPHA06", name: "Obvodní soud Praha 6", justice: ["OSPH06"], locative: ["Obvodní soud pro Prahu 6"] },
  { code: "OSPHA07", name: "Obvodní soud Praha 7", justice: ["OSPH07"], locative: ["Obvodní soud pro Prahu 7"] },
  { code: "OSPHA08", name: "Obvodní soud Praha 8", justice: ["OSPH08"], locative: ["Obvodní soud pro Prahu 8"] },
  { code: "OSPHA09", name: "Obvodní soud Praha 9", justice: ["OSPH09"], locative: ["Obvodní soud pro Prahu 9"] },
  { code: "OSSTCBN", name: "Okresní soud Benešov", justice: ["OSBN"], locative: ["Okresní soud v Benešově"] },
  { code: "OSSTCBE", name: "Okresní soud Beroun", justice: ["OSBR"], locative: ["Okresní soud v Berouně"] },
  { code: "OSJIMBK", name: "Okresní soud Blansko", justice: ["OSBK"], locative: ["Okresní soud v Blansku"] },
  { code: "OSJIMBO", name: "Okresní soud Brno-venkov", justice: ["OSBI"], locative: ["Okresní soud Brno-Venkov"] },
  { code: "OSSEMBR", name: "Okresní soud Bruntál", justice: ["OSBU", "OSBUKR"], locative: ["Okresní soud v Bruntále"] },
  { code: "OSJIMBV", name: "Okresní soud Břeclav", justice: ["OSBV"], locative: ["Okresní soud v Břeclavi"] },
  { code: "OSZPCCH", name: "Okresní soud Cheb", justice: ["OSCH"], locative: ["Okresní soud v Chebu"] },
  { code: "OSSCECV", name: "Okresní soud Chomutov", justice: ["OSCV"], locative: ["Okresní soud v Chomutově"] },
  { code: "OSVYCCR", name: "Okresní soud Chrudim", justice: ["OSCR"], locative: ["Okresní soud v Chrudimi"] },
  { code: "OSSCECL", name: "Okresní soud Česká Lípa", justice: ["OSCL"], locative: ["Okresní soud v České Lípě"] },
  { code: "OSJICCB", name: "Okresní soud České Budějovice", justice: ["OSCB"], locative: ["Okresní soud v Českých Budějovicích"] },
  { code: "OSJICCK", name: "Okresní soud Český Krumlov", justice: ["OSCK"], locative: ["Okresní soud v Českém Krumlově"] },
  { code: "OSSCEDC", name: "Okresní soud Děčín", justice: ["OSDC"], locative: ["Okresní soud v Děčíně"] },
  { code: "OSZPCDO", name: "Okresní soud Domažlice", justice: ["OSDO"], locative: ["Okresní soud v Domažlicích"] },
  { code: "OSSEMFM", name: "Okresní soud Frýdek-Místek", justice: ["OSFM"], locative: ["Okresní soud ve Frýdku-Místku"] },
  { code: "OSVYCHB", name: "Okresní soud Havlíčkův Brod", justice: ["OSHB"], locative: ["Okresní soud v Havlíčkově Brodě"] },
  { code: "OSJIMHO", name: "Okresní soud Hodonín", justice: ["OSHO"], locative: ["Okresní soud v Hodoníně"] },
  { code: "OSVYCHK", name: "Okresní soud Hradec Králové", justice: ["OSHK"], locative: ["Okresní soud v Hradci Králové"] },
  { code: "OSSCEJN", name: "Okresní soud Jablonec nad Nisou", justice: ["OSJN"], locative: ["Okresní soud v Jablonci nad Nisou"] },
  { code: "OSSEMJE", name: "Okresní soud Jeseník", justice: ["OSJE"], locative: ["Okresní soud v Jeseníku"] },
  { code: "OSVYCJC", name: "Okresní soud Jičín", justice: ["OSJC"], locative: ["Okresní soud v Jičíně"] },
  { code: "OSJIMJI", name: "Okresní soud Jihlava", justice: ["OSJI"], locative: ["Okresní soud v Jihlavě"] },
  { code: "OSJICJH", name: "Okresní soud Jindřichův Hradec", justice: ["OSJH"], locative: ["Okresní soud v Jindřichově Hradci"] },
  { code: "OSZPCKV", name: "Okresní soud Karlovy Vary", justice: ["OSKV"], locative: ["Okresní soud v Karlových Varech"] },
  { code: "OSSEMKA", name: "Okresní soud Karviná", justice: ["OSKI", "OSKIHA"], locative: ["Okresní soud v Karviné"] },
  { code: "OSSTCKL", name: "Okresní soud Kladno", justice: ["OSKD"], locative: ["Okresní soud v Kladně"] },
  { code: "OSZPCKT", name: "Okresní soud Klatovy", justice: ["OSKT"], locative: ["Okresní soud v Klatovech"] },
  { code: "OSSTCKO", name: "Okresní soud Kolín", justice: ["OSKO"], locative: ["Okresní soud v Kolíně"] },
  { code: "OSJIMKM", name: "Okresní soud Kroměříž", justice: ["OSKM"], locative: ["Okresní soud v Kroměříži"] },
  { code: "OSSTCKH", name: "Okresní soud Kutná Hora", justice: ["OSKH"], locative: ["Okresní soud v Kutné Hoře"] },
  { code: "OSSCELB", name: "Okresní soud Liberec", justice: ["OSLI"], locative: ["Okresní soud v Liberci"] },
  { code: "OSSCELT", name: "Okresní soud Litoměřice", justice: ["OSLT"], locative: ["Okresní soud v Litoměřicích"] },
  { code: "OSSCELN", name: "Okresní soud Louny", justice: ["OSLN"], locative: ["Okresní soud v Lounech"] },
  { code: "OSSTCME", name: "Okresní soud Mělník", justice: ["OSME"], locative: ["Okresní soud v Mělníku"] },
  { code: "OSSTCMB", name: "Okresní soud Mladá Boleslav", justice: ["OSMB"], locative: ["Okresní soud v Mladé Boleslavi"] },
  { code: "OSSCEMO", name: "Okresní soud Most", justice: ["OSMO"], locative: ["Okresní soud v Mostě"] },
  { code: "OSVYCNA", name: "Okresní soud Náchod", justice: ["OSNA"], locative: ["Okresní soud v Náchodě"] },
  { code: "OSSEMNJ", name: "Okresní soud Nový Jičín", justice: ["OSNJ"], locative: ["Okresní soud v Novém Jičíně"] },
  { code: "OSSTCNB", name: "Okresní soud Nymburk", justice: ["OSNB"], locative: ["Okresní soud v Nymburce"] },
  { code: "OSSEMOC", name: "Okresní soud Olomouc", justice: ["OSOL"], locative: ["Okresní soud v Olomouci"] },
  { code: "OSSEMOP", name: "Okresní soud Opava", justice: ["OSOP"], locative: ["Okresní soud v Opavě"] },
  { code: "OSSEMOS", name: "Okresní soud Ostrava", justice: ["OSOV"], locative: ["Okresní soud v Ostravě"] },
  { code: "OSVYCPA", name: "Okresní soud Pardubice", justice: ["OSPU"], locative: ["Okresní soud v Pardubicích"] },
  { code: "OSJICPE", name: "Okresní soud Pelhřimov", justice: ["OSPE"], locative: ["Okresní soud v Pelhřimově"] },
  { code: "OSJICPI", name: "Okresní soud Písek", justice: ["OSPI"], locative: ["Okresní soud v Písku"] },
  { code: "OSZPCPJ", name: "Okresní soud Plzeň-jih", justice: ["OSPJ"], locative: ["Okresní soud Plzeň-jih"] },
  { code: "OSZPCPM", name: "Okresní soud Plzeň-Město", justice: ["OSPM"], locative: ["Okresní soud Plzeň-město"] },
  { code: "OSZPCPS", name: "Okresní soud Plzeň-sever", justice: ["OSPS"], locative: ["Okresní soud Plzeň-sever"] },
  { code: "OSJICPT", name: "Okresní soud Prachatice", justice: ["OSPT"], locative: ["Okresní soud v Prachaticích"] },
  { code: "OSSTCPY", name: "Okresní soud Praha-Východ", justice: ["OSPY"], locative: ["Okresní soud Praha-východ"] },
  { code: "OSSTCPZ", name: "Okresní soud Praha-Západ", justice: ["OSPZ"], locative: ["Okresní soud Praha-západ"] },
  { code: "OSJIMPV", name: "Okresní soud Prostějov", justice: ["OSPV"], locative: ["Okresní soud v Prostějově"] },
  { code: "OSSEMPR", name: "Okresní soud Přerov", justice: ["OSPR"], locative: ["Okresní soud v Přerově"] },
  { code: "OSSTCPB", name: "Okresní soud Příbram", justice: ["OSPB"], locative: ["Okresní soud v Příbrami"] },
  { code: "OSSTCRA", name: "Okresní soud Rakovník", justice: ["OSRA"], locative: ["Okresní soud v Rakovníku"] },
  { code: "OSZPCRO", name: "Okresní soud Rokycany", justice: ["OSRO"], locative: ["Okresní soud v Rokycanech"] },
  { code: "OSVYCRK", name: "Okresní soud Rychnov nad Kněžnou", justice: ["OSRK"], locative: ["Okresní soud v Rychnově nad Kněžnou"] },
  { code: "OSVYCSM", name: "Okresní soud Semily", justice: ["OSSM"], locative: ["Okresní soud v Semilech"] },
  { code: "OSZPCSO", name: "Okresní soud Sokolov", justice: ["OSSO"], locative: ["Okresní soud v Sokolově"] },
  { code: "OSJICST", name: "Okresní soud Strakonice", justice: ["OSST"], locative: ["Okresní soud ve Strakonicích"] },
  { code: "OSVYCSY", name: "Okresní soud Svitavy", justice: ["OSSY"], locative: ["Okresní soud ve Svitavách"] },
  { code: "OSSEMSU", name: "Okresní soud Šumperk", justice: ["OSSU"], locative: ["Okresní soud v Šumperku"] },
  { code: "OSJICTA", name: "Okresní soud Tábor", justice: ["OSTA"], locative: ["Okresní soud v Táboře"] },
  { code: "OSZPCTC", name: "Okresní soud Tachov", justice: ["OSTC"], locative: ["Okresní soud v Tachově"] },
  { code: "OSSCETP", name: "Okresní soud Teplice", justice: ["OSTP"], locative: ["Okresní soud v Teplicích"] },
  { code: "OSVYCTU", name: "Okresní soud Trutnov", justice: ["OSTU"], locative: ["Okresní soud v Trutnově"] },
  { code: "OSJIMTR", name: "Okresní soud Třebíč", justice: ["OSTR"], locative: ["Okresní soud v Třebíči"] },
  { code: "OSJIMUH", name: "Okresní soud Uherské Hradiště", justice: ["OSUH"], locative: ["Okresní soud v Uherském Hradišti"] },
  { code: "OSSCEUL", name: "Okresní soud Ústí nad Labem", justice: ["OSUL"], locative: ["Okresní soud v Ústí nad Labem"] },
  { code: "OSVYCUO", name: "Okresní soud Ústí nad Orlicí", justice: ["OSUO"], locative: ["Okresní soud v Ústí nad Orlicí"] },
  { code: "OSSEMVS", name: "Okresní soud Vsetín", justice: ["OSVS", "OSVSVM"], locative: ["Okresní soud ve Vsetíně"] },
  { code: "OSJIMVY", name: "Okresní soud Vyškov", justice: ["OSVY"], locative: ["Okresní soud ve Vyškově"] },
  { code: "OSJIMZL", name: "Okresní soud Zlín", justice: ["OSZL"], locative: ["Okresní soud ve Zlíně"] },
  { code: "OSJIMZN", name: "Okresní soud Znojmo", justice: ["OSZN"], locative: ["Okresní soud ve Znojmě"] },
  { code: "OSJIMZR", name: "Okresní soud Žďár nad Sázavou", justice: ["OSZR"], locative: ["Okresní soud ve Žďáru nad Sázavou"] },
];

/** Registers (druh věci) the search accepts, as the API spells them — upper case, 'P A NC' with spaces. */
export const INFOSOUD_REGISTERS: readonly string[] = ["A", "AD", "AF", "AZ", "C", "CA", "CAD", "CDO", "CM", "CMO", "CO", "D", "E", "EC", "ECM", "EPR", "ERO", "EVC", "EVCM", "EXE", "ICDO", "ICM", "INS", "K", "KO", "KV", "NA", "NC", "NCD", "NCO", "NCP", "NCU", "NSCR", "NT", "NTD", "ODO", "P", "P A NC", "PP", "RO", "SM", "T", "TDO", "TO", "TZ", "UL"];

/** Registers the hearings search (/jednani/vyhledej) accepts; for the others it answers JEDNANI_VALIDATION_0002. */
export const INFOSOUD_HEARING_REGISTERS: readonly string[] = ["A", "AD", "AF", "AZ", "C", "CA", "CAD", "CM", "CMO", "CO", "D", "E", "EC", "ECM", "ERO", "EVC", "EVCM", "EXE", "ICM", "INS", "K", "KO", "KV", "NA", "NC", "NT", "NTM", "P", "P A NC", "PP", "RO", "T", "TM", "TMO", "TO", "UL"];

/** Event code → the label the web application shows in „Průběh řízení“. */
export const EVENT_LABELS: Readonly<Record<string, string>> = {
  NAR_JED: "Nařízení jednání",
  ODES_SPIS: "Odeslání spisu",
  PNS_NASTUP: "Poznámka o procesních opatřeních - Procesní nástupnictví",
  PNS_ODLOZ: "Poznámka o procesních opatřeních - Usnesení o odložení vykonavatelnosti",
  PNS_VYZVA: "Poznámka o procesních opatřeních - Výzva",
  POD_OP_PR: "Podán opravný prostředek",
  PR_VEC_NS: "Datum přerušení věci",
  SPIS_K_SC: "Odeslání spisu k soudci",
  SPIS_K_SO: "Odeslání spisu k soudnímu komisaři",
  SPIS_OD_SC: "Soudce předal spis",
  SPIS_OD_SO: "Soudní komisař předal spis",
  ST_VEC_OBZ: "Obživnutí věci",
  ST_VEC_ODS: "Skončení věci",
  ST_VEC_PRE: "Přerušení řízení",
  ST_VEC_PUK: "Datum pravomocného ukončení věci",
  ST_VEC_UPR: "Pokračování řízení",
  ST_VEC_VYR: "Vyřízení věci",
  VRAC_SPIS: "Vrácení spisu",
  VR_SP_NS: "Datum vrácení spisu",
  VYD_ROZH: "Vydání rozhodnutí",
  VYR_OP_PR: "Vyřízení opravného prostředku",
  ZAHAJ_RIZ: "Zahájení řízení",
  ZRUS_JED: "Zrušení jednání",
  PREVD_SPIS: "Převedeno",
  DOVOL_RIZ: "Řízení o opravném prostředku na Nejvyšším soudu ČR",
  ODVOLANI: "Řízení o opravném prostředku u krajského a vrchního soudu",
  NAD_RIZENI: "Řízení u nadřízeného soudu",
  PNS_ODL_PM: "Poznámka o procesních opatřeních - Odložení právní moci",
};

/** The labels that differ for a case of the Nejvyšší soud. */
export const EVENT_LABELS_NS: Readonly<Record<string, string>> = {
  NAR_JED: "Datum nařízení jednání",
  ODES_SPIS: "Poznámka o procesních opatřeních - Spis SO",
  PNS_NASTUP: "Poznámka o procesních opatřeních - Procesní nástupnictví",
  PNS_ODLOZ: "Poznámka o procesních opatřeních - Usnesení o odložení vykonavatelnosti",
  PNS_VYZVA: "Poznámka o procesních opatřeních - Výzva",
  PR_VEC_NS: "Datum přerušení věci",
  ST_VEC_PUK: "Datum právní moci",
  ST_VEC_VYR: "Datum vyřízení věci",
  VR_SP_NS: "Datum vrácení spisu",
  VYD_ROZH: "Datum vydání rozhodnutí",
  ZAHAJ_RIZ: "Došlo Nejvyššímu soudu",
  ZRUS_JED: "Datum zrušení jednání",
  PNS_ODL_PM: "Poznámka o procesních opatřeních - Odložení právní moci",
  ST_VEC_OBZ: "Datum obživnutí věci",
  ST_VEC_ODS: "Datum vrácení spisu",
};

/** Attribute code (of an event's detail) → its label. */
export const ATTRIBUTE_LABELS: Readonly<Record<string, string>> = {
  D_SENAT: "Datum přidělení senátu",
  JED_D_ZAC: "Začátek jednání",
  JED_D_Z_V: "Datum zápisu výsledku",
  JED_SIN: "Jednací síň",
  JED_VYSLED: "Výsledek",
  JED_ZRUS: "Jednání zrušeno",
  JED_DRUH: "Druh jednání",
  NAVRH_PR: "Podán návrh na vydání platebního rozkazu",
  ODVOL_SOUD: "Odvolací soud",
  OD_SP_D_OD: "Datum odeslání",
  OD_SP_D_OV: "Očekávané vrácení",
  OD_SP_D_VR: "Vrácení spisu",
  OD_SP_KOMU: "Odesláno komu",
  OD_SP_UCEL: "Účel odeslání",
  OP_DRUH: "Druh opravného prostředku",
  OP_DR_ROZH: "Opravný prostředek vyřízen – druh rozhodnutí",
  OP_D_DOSLO: "Datum podání opravného prostředku na soud",
  OP_D_DOSO: "Datum podání opravného prostředku na poště",
  OP_D_P2: "Datum předložení II. stupni",
  OP_D_PODA: "Datum podání opravného prostředku na poště",
  OP_D_ROZH: "Opravný prostředek podán proti – druh rozhodnutí",
  OP_D_VYD: "Opravný prostředek podán proti rozhodnutí ze dne",
  OP_D_VYD_O: "Opravný prostředek vyřízen dne",
  OP_D_VYR: "Datum vyřízení",
  OP_ROZ_O_O: "Rozhodnutí o opr.",
  OP_ROZ_PR: "Rozhodnutí proti",
  OP_VYSL: "Výsledek opravného prostředku",
  OP_V_2ST: "Datum vyřízení nadřízeným soudem",
  OS_SP_D_VR: "Vrácení spisu",
  OS_VRAC: "Odesláno komu",
  PO_VEC: "Navazující věc",
  PREDM_RIZ: "Předmět řízení",
  PRED_VEC: "Předcházející věc",
  PREVD_D_OD: "Datum převedení",
  PREVD_SOUD: "Navazující soud",
  PREVD_SPZN: "Navazující spisová značka",
  PR_VEC_NS: "Spisová značka napadeného rozhodnutí odvolacího soudu",
  ROZH_DR_RO: "Druh rozhodnutí",
  ROZH_DR_S: "Druh soudu",
  ROZH_D_DIK: "Datum nadiktování",
  ROZH_D_PM: "Datum právní moci",
  ROZH_D_VYD: "Datum vydání",
  ROZH_D_VYP: "Datum vypravení",
  ROZH_D_ZRU: "Datum zrušení",
  ROZH_KON: "Rozhodnutí vyřizuje věc",
  ROZH_VYS: "Výsledek",
  ROZH_ZRUS: "Rozhodnutí bylo zrušeno",
  SENAT: "Senát",
  SPIS_KS_D: "Datum odeslání",
  SPIS_OD_D: "Datum předání",
  STAV_VECI: "Stav věci",
  SLOZENI_SENATU: "Složení senátu",
  ST_VEC_D_D: "Datum",
  ST_VEC_UPR: "Upřesnění",
  ST_VEC_ZVR: "Způsob vyřízení",
  VR_SP_D_VR: "Datum vrácení",
  ZPRAVODAJ: "Složení senátu",
  SPISOVA_ZNACKA_NADRIZENEHO_SOUDU: "Spisová značka nadřízeného soudu",
  NADRIZENY_SOUD: "Nadřízený soud",
};

/** The attribute labels that differ at the Nejvyšší soud. */
export const ATTRIBUTE_LABELS_NS: Readonly<Record<string, string>> = {
  D_SENAT: "Datum přidělení senátu",
  NAVRH_PR: "Podán návrh na vydání platebního rozkazu",
  ODVOL_SOUD: "Odvolací soud",
  OD_SP_D_VR: "Vrácení spisu",
  OD_SP_KOMU: "Odesláno komu",
  OS_VRAC: "Odesláno komu",
  PR_VEC_NS: "Spisová značka napadeného rozhodnutí odvolacího soudu",
  SENAT: "Senát",
  STAV_VECI: "Stav věci",
  ST_VEC_D_D: "Datum",
  ST_VEC_UPR: "Upřesnění",
  ST_VEC_ZVR: "Způsob vyřízení",
  ZPRAVODAJ: "Zpravodaj",
  SLOZENI_SENATU: "Složení senátu",
};

/** The attribute labels that differ at krajské and vrchní soudy. */
export const ATTRIBUTE_LABELS_KS: Readonly<Record<string, string>> = {
  OP_D_PODA: "Datum doručení OP soudu",
};
