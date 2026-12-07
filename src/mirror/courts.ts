import { foldWord } from "@/src/files/text/analyze";
import { INFOSOUD_COURTS } from "@/src/sources/infosoud-data";

/**
 * Czech courts by the name decisions write ("Krajský soud v Brně"), so that a
 * court named in a text and the court of a stored decision can be told to be
 * the same one. A pobočka is its court. Pure.
 */

const DASH = /[-‐‑‒–—−]/g;

/** Lowercase, no diacritics, one kind of dash without spaces around it, single spaces. */
function fold(name: string): string {
  return foldWord(name).replace(DASH, "-").replace(/\s*-\s*/g, "-").replace(/\s+/g, " ").trim();
}

const TOP = ["Nejvyšší soud", "Nejvyšší správní soud", "Ústavní soud"];

/** Canonical names: the three top courts and every vrchní, krajský, městský, okresní and obvodní soud. */
export const COURT_NAMES: readonly string[] = [...TOP, ...INFOSOUD_COURTS.map((c) => c.locative[0])];

/** Other ways decisions write a court's name. */
const ALIASES: Record<string, string> = {
  "Okresní soud ve Žďáře nad Sázavou": "Okresní soud ve Žďáru nad Sázavou",
  "Okresní soud v Nymburku": "Okresní soud v Nymburce",
};

/** A name's key for telling courts apart: folded, and without the "v" typists leave out ("Krajského soudu Brně"). */
const keyOf = (name: string) => fold(name).replace(/ ve? /g, " ");

const BY_FOLD = new Map<string, string>();
for (const name of TOP) BY_FOLD.set(fold(name), name);
// `name` is the nominative form ("Okresní soud Tachov"), which decisions write now and then.
for (const court of INFOSOUD_COURTS) for (const name of [...court.locative, court.name]) BY_FOLD.set(fold(name), court.locative[0]);

const BY_JUSTICE_CODE = new Map<string, string>([
  ["NS", "Nejvyšší soud"],
  ["NSS", "Nejvyšší správní soud"],
  ["US", "Ústavní soud"],
]);
for (const court of INFOSOUD_COURTS) for (const code of court.justice) BY_JUSTICE_CODE.set(code, court.locative[0]);

/** The NSS database names a krajský soud's pobočka without its court, and its own kárný senát without the court. */
const BARE_BRANCH: Record<string, string> = {
  "karny senat": "Nejvyšší správní soud",
  "pobocka pardubice": "Krajský soud v Hradci Králové",
  "pobocka olomouc": "Krajský soud v Ostravě",
  "pobocka liberec": "Krajský soud v Ústí nad Labem",
};

/** What a stored court name carries after the court itself: its pobočka, its senate. */
const SUFFIX = /\s*(?:,\s*pobočk|\s[-–—]\s*pobočk|\(|\s[-–—]\s*(?:[IVX]+\.\s*senát|plénum)).*$/u;

/** The canonical name of the court a stored decision names ("Krajský soud v Brně, pobočka Jihlava", "Ústavní soud – II. senát"), null when it is none of them. */
export function courtName(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const whole = fold(stored);
  // A few justice.cz decisions carry the court's code for its name ("OSPH04").
  return BARE_BRANCH[whole] ?? BY_FOLD.get(fold(stored.replace(SUFFIX, ""))) ?? BY_JUSTICE_CODE.get(stored.trim()) ?? null;
}

/** The court of a rozhodnuti.justice.cz court code (a pobočka's code gives its court). */
export function courtOfJusticeCode(code: string | null | undefined): string | null {
  return (code && BY_JUSTICE_CODE.get(code.toUpperCase())) || null;
}

const GENITIVE: Array<[RegExp, string]> = [
  [/^Nejvyšší správní soud/u, "Nejvyššího správního soudu"],
  [/^Nejvyšší soud/u, "Nejvyššího soudu"],
  [/^Ústavní soud/u, "Ústavního soudu"],
  [/^Vrchní soud/u, "Vrchního soudu"],
  [/^Krajský soud/u, "Krajského soudu"],
  [/^Městský soud/u, "Městského soudu"],
  [/^Okresní soud/u, "Okresního soudu"],
  [/^Obvodní soud/u, "Obvodního soudu"],
];

function genitive(name: string): string {
  for (const [re, to] of GENITIVE) if (re.test(name)) return name.replace(re, to);
  return name;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A name as a pattern: any whitespace between words, any dash with or without spaces. */
const loose = (name: string) =>
  name
    .split(/\s+/)
    .map((word) => (/^ve?$/.test(word) ? "(?:ve?\\s+)?" : `${word.split("-").map(escape).join("\\s*[-‐‑‒–—−]\\s*")}\\s+`))
    .join("")
    .replace(/\\s\+$/, "");

for (const [alias, name] of Object.entries(ALIASES)) BY_FOLD.set(fold(alias), BY_FOLD.get(fold(name)) ?? name);

const ALL_NAMES = [...new Set([...TOP, ...INFOSOUD_COURTS.flatMap((c) => [...c.locative, c.name]), ...Object.keys(ALIASES)])];

const GENITIVE_BY_FOLD = new Map<string, string>();
for (const name of ALL_NAMES) GENITIVE_BY_FOLD.set(keyOf(genitive(name)), BY_FOLD.get(fold(name)) ?? name);

/** "…soudu v Ústí nad Labem – pobočka v Liberci", "Nejvyššího soudu České republiky": what follows the name and still is the court. */
const BRANCH_PLACE = "(?:Liberc[ei]|Liberec|Olomouci?|Pardubic(?:e|ích)|Zlíně?|Jihlav[aě]|Tábo(?:r|ře)|Karlov(?:y|ých)\\s+Var(?:y|ech)|Havířově?|Krnově?|Valašsk(?:é|ém)\\s+Meziříčí)";
const TAIL = `(?:\\s+(?:České\\s+republiky|ČR)(?![\\p{L}]))?(?:\\s*[,?‐‑‒–—−-]?\\s*poboč\\p{L}+\\s+(?:ve?\\s+)?${BRANCH_PLACE}(?![\\p{L}]))?(?:\\s*[,‐‑‒–—−-]\\s*soud\\p{L}*\\s+pro\\s+mládež(?![\\p{L}])\\s*,?)?`;

const COURT_GENITIVE_RE = new RegExp(
  `(?<![\\p{L}])(${ALL_NAMES.map(genitive)
    .sort((a, b) => b.length - a.length)
    .map(loose)
    .join("|")})(?![\\p{L}\\p{N}])${TAIL}`,
  "giu",
);

export interface CourtMention {
  start: number;
  end: number;
  /** Canonical name. */
  court: string;
}

/** The courts `text` names in the genitive ("rozsudku Krajského soudu v Brně"), in order. */
export function courtsInGenitive(text: string): CourtMention[] {
  const found: CourtMention[] = [];
  for (const m of text.matchAll(COURT_GENITIVE_RE)) {
    const court = GENITIVE_BY_FOLD.get(keyOf(m[1]));
    if (court) found.push({ start: m.index, end: m.index + m[0].length, court });
  }
  return found;
}
