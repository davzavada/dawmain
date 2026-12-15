/**
 * Who decided: the judges of a decision, each with a role, read from three
 * places and reconciled.
 *
 *   podpis    the signature under the decision — "JUDr. Jan Novák v. r.,
 *             předseda senátu", "Předseda senátu: JUDr. Jan N o v á k" —
 *             the name in the nominative, so it is taken as written;
 *   metadata  what the court's own record names: the NSS soudce zpravodaj,
 *             the NALUS soudce zpravodaj, the justice.cz "solver";
 *   zahlavi   the opening sentence — "rozhodl v senátě složeném z předsedy
 *             JUDr. Jana Nováka a soudců JUDr. Evy Malé a Mgr. Petra
 *             Svobody", "rozhodl samosoudkyní Mgr. Evou Malou" — the whole
 *             bench, but declined (genitive, instrumental).
 *
 * A declined name is never turned into a nominative by guessing. It is
 * matched against names known in the nominative (this decision's signature
 * and metadata, then the caller's dictionary of every judge the mirror has
 * seen sign): a known name whose declined forms (declinedKeys — nominative →
 * genitive / instrumental is regular, the other way is not) contain the
 * záhlaví's form is that judge. A bench member no known name explains is
 * kept the way the záhlaví wrote it ("Marie Vokřinkové") and marked
 * unresolved: nothing is lost, nothing is made up, and a search for the
 * nominative still finds it through the same declined forms.
 *
 * Pure — unit-tested (tests/mirror-judges.test.ts).
 */

import { stripEdges } from "@/src/sources/shared/text";
import type { MirrorSource } from "./types";

/** Raised when the rules change: `mirror judges` then reads every decision again (judge_state.version). */
export const JUDGES_VERSION = 1;

/** předseda: presides (senate, plenum); samosoudce: sits alone; clen: another member of the bench. */
export type JudgeRole = "predseda" | "samosoudce" | "clen";
export type JudgeVia = "podpis" | "metadata" | "zahlavi";

export interface Judge {
  /** "Jan Novák" — given name(s) first, no titles. */
  name: string;
  /** Folded "novak jan": surname first, for equality across spellings and for search. */
  key: string;
  role: JudgeRole;
  /** The soudce zpravodaj of the case. */
  rapporteur: boolean;
  /** Where the name in the nominative came from. */
  via: JudgeVia;
  /** False: no known nominative explains the záhlaví's form; `name` is that form as written, `key` its fold. */
  resolved: boolean;
}

export interface JudgesResult {
  judges: Judge[];
}

/** A name as a text gives it: possibly declined, with what the words around it say. */
export interface NameMention {
  /** Given names and surname as written, titles removed: "Jana Nováka". */
  raw: string;
  form: "nom" | "gen" | "ins";
  gender: "m" | "f" | null;
  role: JudgeRole;
  rapporteur: boolean;
}

// ---------------------------------------------------------------------------
// Names.

const L = "\\p{L}";
/** One letter — what a name's word keeps at its edges. */
const LETTER = /\p{L}/u;
/** A title is a whole token: "Dr." but not the start of "Drápal", "Ing." but not "Ingrid". */
const TITLE_BEFORE =
  "(?:JUDr|Mgr|Ing|PhDr|PaedDr|RNDr|MUDr|MVDr|ThDr|ThLic|ICLic|RSDr|PharmDr|Bc|MgA|doc|Doc|prof|Prof|Dr|dr|plk|gen|titul)(?![\\p{L}])\\s?\\.?(?:\\s?et\\s)?";
const TITLE_AFTER =
  "(?<![\\p{L}])(?:Ph\\.?\\s?D|CSc|DrSc|LL\\.?\\s?M|LL\\.?\\s?B|MBA|MPA|M\\.\\s?A|JSD|S\\.?\\s?J\\.?\\s?D|J\\.\\s?D|Dr|DiS|dr\\.\\s?h\\.\\s?c|Th\\.?\\s?D|E\\.?\\s?MA|M\\.?\\s?Jur|M\\.?\\s?Phil)(?![\\p{L}])\\.?";
/** One word of a name: "Jan", "Nováková", "NOVÁK", "Šimáčková-Kühnová", "O'Brien". */
const WORD = `\\p{Lu}(?:${L}|['’])+(?:-\\p{Lu}${L}+)?`;
/** A lowercase word inside a name: "Jan van Dijk". */
const PARTICLE = "(?:van|von|de|da|del|di)";
/**
 * Given name(s) and surname: two to four words. A word that opens a title
 * ("Ph. D.") is not one of them, and the name ends where its last word ends
 * ("Indráček Samosoudce" is a name and a role, not "Indráček Samo" + "soudce").
 */
const NAME = `${WORD}(?:\\s+(?:${PARTICLE}\\s+)?(?!${TITLE_AFTER})${WORD}){1,3}(?![${L}])`;
const TITLES_BEFORE = `(?:${TITLE_BEFORE}\\s*){0,4}`;
const TITLES_AFTER = `(?:\\s*,?\\s*${TITLE_AFTER}){0,3}`;

/** Words that open a role or a court, never a name: "Nejvyšší soud", "Předseda senátu". */
const NOT_A_NAME = new Set(
  [
    "nejvyšší", "nejvyššího", "ústavní", "ústavního", "krajský", "krajského", "městský", "městského", "okresní", "okresního", "obvodní",
    "obvodního", "vrchní", "vrchního", "soud", "soudu", "soudce", "soudkyně", "předseda", "předsedkyně", "senát", "senátu", "poučení",
    "brně", "praze", "praha", "brno", "ostrava", "ostravě", "plzeň", "plzni", "olomouc", "olomouci", "české", "republiky", "česká", "republika",
    "proti", "tomuto", "za", "shodu", "vypracoval", "vypracovala", "dne", "ledna", "února", "března", "dubna", "května", "června", "července",
    "srpna", "září", "října", "listopadu", "prosince", "zpravodaj", "zpravodajka", "samosoudce", "samosoudkyně", "místopředseda",
    "místopředsedkyně", "pověřený", "pověřená", "člen", "členka", "kolegia", "pléna", "odlišné", "stanovisko", "usnesení", "rozsudek", "nález",
    "odůvodnění", "vyhotovil", "vyhotovila", "zpracoval", "zpracovala", "anonymizováno", "jméno", "příjmení", "ús", "čr", "nss", "ns", "sr",
    "obžalovaný", "obžalovaná", "obviněný", "obviněná", "žalobce", "žalobkyně", "žalovaný", "žalovaná", "navrhovatel", "navrhovatelka",
    "stěžovatel", "stěžovatelka", "policie", "státní", "ministerstvo", "úřad",
  ].map((w) => w.normalize("NFC")),
);

export function fold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/['’]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** "NOVÁK" → "Novák", "ŠIMÁČKOVÁ-KÜHNOVÁ" → "Šimáčková-Kühnová"; mixed case is left alone. */
function properCase(word: string): string {
  if (word.length < 2 || word !== word.toUpperCase()) return word;
  return word
    .split("-")
    .map((part) => part.charAt(0) + part.slice(1).toLowerCase())
    .join("-");
}

/** What is left of a title the court mistyped or cut short: "Ph" of "Ph D.", "Mg", "LL". */
const TITLE_SCRAP = /^(?:ph|phd|ll|llm|csc|drsc|mba|mg|mgr|judr|jud|ing|doc|prof|dr)$/i;
const IS_PARTICLE = new RegExp(`^${PARTICLE}$`);

/**
 * The words of a name as written, given names first: titles and initials
 * gone, capitals folded to proper case. What follows the name — a role, a
 * court, "Vyhotovil" — ends it. Null when what is left is not a name (one
 * word, an anonymized "J. P.", a court, a role).
 */
export function nameWords(raw: string): string[] | null {
  let words = raw
    .replace(new RegExp(`(?<![${L}])${TITLE_BEFORE}`, "gu"), " ")
    .replace(new RegExp(`,?\\s*${TITLE_AFTER}`, "gu"), " ")
    .replace(/(?<![\p{L}])v\.\s?r(?![\p{L}])\.?/gu, " ")
    .split(/[\s,]+/)
    .map((w) => stripEdges(w, LETTER))
    .filter((w) => w.length > 1 && !TITLE_SCRAP.test(w))
    .map(properCase)
    .filter((w, i, all) => i === 0 || w !== all[i - 1]);
  const stop = words.findIndex((w) => NOT_A_NAME.has(w.toLowerCase()));
  if (stop !== -1) words = words.slice(0, stop);
  if (words.length < 2 || words.length > 4) return null;
  if (!words.every((w, i) => /^\p{Lu}/u.test(w) || (i > 0 && i < words.length - 1 && IS_PARTICLE.test(w)))) return null;
  return words;
}

/** "novak jan": the surname (the last word) first. */
function keyOf(words: string[]): string {
  return fold([words[words.length - 1], ...words.slice(0, -1)].join(" "));
}

/** Edit distance, given up (Infinity) once it must exceed `max`. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return Infinity;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (next[j] < best) best = next[j];
    }
    if (best > max) return Infinity;
    row = next;
  }
  return row[b.length] <= max ? row[b.length] : Infinity;
}

// ---------------------------------------------------------------------------
// Declension: the forms a nominative takes after "z předsedy" (genitive) and
// after "samosoudcem" (instrumental). Several candidates per word — a set to
// look a written form up in, not a grammar.

const SOFT = "žščřcjďťň";
const HARD_VELAR = "kghr"; // + "ch": -a names take -y after them

/** Drop the fleeting -e-: "Pavel" → "Pavl", "Němec" → "Němc", "Hájek" → "Hájk", "Zdeněk" → "Zdeňk". */
function withoutFleetingE(word: string): string | null {
  const m = /^(.*\p{L})(e|ě)([\p{L}])$/u.exec(word);
  if (!m) return null;
  const [, stem, vowel, last] = m;
  if (/[aeiouyáéíóúůýě]$/iu.test(stem)) return null;
  const soften: Record<string, string> = { n: "ň", d: "ď", t: "ť" };
  const stemOut = vowel === "ě" ? stem.slice(0, -1) + (soften[stem.slice(-1)] ?? stem.slice(-1)) : stem;
  return stemOut + last;
}

/** Genitive and instrumental candidates of one word of a man's name. */
function declineMale(word: string): string[] {
  const out = new Set<string>([word]); // foreign and indeclinable names stay ("Ivo", "Janů", "René")
  const lower = word.toLowerCase();
  const last = lower.slice(-1);
  if (/ý$/u.test(word)) {
    out.add(word.slice(0, -1) + "ého");
    out.add(word.slice(0, -1) + "ým");
  } else if (/[íiy]$/u.test(word)) {
    out.add(word + "ho"); // "Jiří" → "Jiřího", "Púry" → "Púryho", "Husseini" → "Husseiniho"
    out.add(word + "m");
  } else if (last === "a") {
    const stem = word.slice(0, -1);
    const before = stem.slice(-1).toLowerCase();
    out.add(stem + (SOFT.includes(before) ? "i" : "y"));
    if (SOFT.includes(before) || HARD_VELAR.includes(before)) out.add(stem + "y");
    out.add(stem + "ou");
  } else if (last === "o") {
    out.add(word.slice(0, -1) + "a");
    out.add(word.slice(0, -1) + "em");
  } else if (/[eěé]$/u.test(lower)) {
    out.add(word + "ho"); // "Skalické" is not a man's name; "Purkyně" stays
    out.add(word + "m");
  } else if (/\p{L}$/u.test(word) && !/[aeiouyáéíóúůý]$/iu.test(lower)) {
    const stems = [word, withoutFleetingE(word)].filter((s): s is string => !!s);
    for (const stem of stems) {
      // "Svatoň" → "Svatoně", "Tomáš" → "Tomáše", "Novák" → "Nováka"
      const softened = stem.replace(/ň$/u, "n").replace(/ď$/u, "d").replace(/ť$/u, "t");
      // Soft stems take -e; so do many names in -s, -z, -l ("Kraus" → "Krause", "Des" → "Dese").
      out.add(softened === stem ? stem + "e" : softened + "ě");
      out.add(softened === stem ? stem + "em" : softened + "ěm");
      out.add(stem + "a");
      out.add(stem + "em");
    }
  }
  return [...out];
}

/** Genitive and instrumental candidates of one word of a woman's name. */
function declineFemale(word: string): string[] {
  const out = new Set<string>([word]); // "Janů", "Krejčí", "Dagmar", "Ingrid" stay
  if (/á$/u.test(word)) {
    out.add(word.slice(0, -1) + "é");
    out.add(word.slice(0, -1) + "ou");
  } else if (/a$/u.test(word)) {
    const stem = word.slice(0, -1);
    const before = stem.slice(-1).toLowerCase();
    out.add(stem + "y");
    out.add(stem + "i"); // "Soňa" → "Soni", "Táňa" → "Táni"
    if (/[ňďť]$/u.test(before)) out.add(stem.slice(0, -1) + ({ ň: "n", ď: "d", ť: "t" } as Record<string, string>)[before] + "i");
    out.add(stem + "ou");
    if (/[ňďť]$/u.test(before)) out.add(stem.slice(0, -1) + ({ ň: "n", ď: "d", ť: "t" } as Record<string, string>)[before] + "ou");
  } else if (/ie$/iu.test(word)) {
    out.add(word.slice(0, -1) + "í"); // "Lucie" → "Lucií"
  } else if (/e$/iu.test(word)) {
    out.add(word.slice(0, -1) + "í"); // "Danuše" → "Danuší"
  }
  return [...out];
}

/** Men's given names in -a / -e, which otherwise mark a woman's. */
const MALE_IN_A = /^(?:Jura|Míla|Nikola|Saša|Honza|Luca|Andrea|Ota|Sáva|Jarda|Kuba|Nikita|Ilja|René|Ladislave)$/u;

/** "f": the surname ends in -á ("Nováková", "Malá"); "?": the given name looks a woman's but the surname does not decline ("Jana Janů"). */
function genderOf(words: string[]): "m" | "f" | "?" {
  if (/á$/u.test(words[words.length - 1])) return "f";
  return /[ae]$/u.test(words[0]) && !MALE_IN_A.test(words[0]) ? "?" : "m";
}

function looksFemale(words: string[]): boolean {
  return genderOf(words) !== "m";
}

/**
 * Folded keys of every form "Given Surname" takes in the genitive and the
 * instrumental (the nominative among them), surname first like Judge.key.
 * Where the name does not tell a man from a woman, the forms of both.
 */
export function declinedKeys(words: string[]): Set<string> {
  const gender = genderOf(words);
  const out = new Set<string>();
  for (const decline of gender === "f" ? [declineFemale] : gender === "m" ? [declineMale] : [declineFemale, declineMale]) {
    let combos: string[][] = [[]];
    for (const word of words) {
      const forms = IS_PARTICLE.test(word) ? [word] : decline(word);
      combos = combos.flatMap((c) => forms.map((f) => [...c, f]));
      if (combos.length > 400) combos = combos.slice(0, 400);
    }
    for (const combo of combos) out.add(keyOf(combo));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The signature.

/**
 * "Š a b a t a" → "Šabata": a name the court letter-spaced. The "v" of a
 * following "v. r." is not part of it, and a capital inside the run opens the
 * next word ("S t a n i s l a v B a l í k" → "Stanislav Balík").
 */
function joinSpaced(text: string): string {
  return text.replace(/(?<![\p{L}])(\p{Lu})((?:[ \u00a0]\p{L}(?!\.\s?r(?![\p{L}]))){2,})(?![\p{L}])/gu, (_, first: string, rest: string) =>
    (first + rest.replace(/[ \u00a0]/g, "")).replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2"),
  );
}

interface RoleWord {
  role: JudgeRole;
  rapporteur: boolean;
  gender: "m" | "f";
}

/** A role as a signature states it (nominative). Longest alternatives first. */
const SIGNED_ROLES: Array<[RegExp, RoleWord]> = [
  [/^[Pp]ředsedkyně(?:\s+[\p{L}IVX.]+){0,3}?\s+senát\p{L}*/u, { role: "predseda", rapporteur: false, gender: "f" }],
  [/^[Pp]ředseda(?:\s+[\p{L}IVX.]+){0,3}?\s+senát\p{L}*/u, { role: "predseda", rapporteur: false, gender: "m" }],
  [/^(?:[Mm]ísto)?[Pp]?ředsedkyně\s+(?:pléna|kolegia|Ústavního\s+soud\p{L}*|Nejvyššího(?:\s+správního)?\s+soud\p{L}*)/u, { role: "predseda", rapporteur: false, gender: "f" }],
  [/^(?:[Mm]ísto)?[Pp]?ředseda\s+(?:pléna|kolegia|Ústavního\s+soud\p{L}*|Nejvyššího(?:\s+správního)?\s+soud\p{L}*)/u, { role: "predseda", rapporteur: false, gender: "m" }],
  [/^[Ss]amosoudkyně/u, { role: "samosoudce", rapporteur: false, gender: "f" }],
  [/^[Ss]amosoudce/u, { role: "samosoudce", rapporteur: false, gender: "m" }],
  [/^[Ss]oudkyně\s+zpravodajka/u, { role: "samosoudce", rapporteur: true, gender: "f" }],
  [/^[Ss]oudce\s+zpravodaj/u, { role: "samosoudce", rapporteur: true, gender: "m" }],
  [/^[Pp]ověřená\s+členka\s+senátu/u, { role: "clen", rapporteur: false, gender: "f" }],
  [/^[Pp]ověřený\s+člen\s+senátu/u, { role: "clen", rapporteur: false, gender: "m" }],
  [/^[Ss]oudkyně(?:\s+Ústavního\s+soud\p{L}*)?(?![\p{L}])/u, { role: "samosoudce", rapporteur: false, gender: "f" }],
  [/^[Ss]oudce(?:\s+Ústavního\s+soud\p{L}*)?(?![\p{L}])/u, { role: "samosoudce", rapporteur: false, gender: "m" }],
];
const ROLE_START = "(?:(?:[Mm]ísto)?[Pp]ředsed(?:a|kyně)|[Mm]ístopředsed(?:a|kyně)|[Ss]amosoud(?:ce|kyně)|[Ss]oud(?:ce|kyně)|[Pp]ověřen[ýá]\\s+člen(?:ka)?)(?![\\p{L}])";
/** The same at the start of a signature line: "Předseda senátu: JUDr. Jan Novák". */
const ROLE_START_CAPITAL = "(?:(?:Místo)?[Pp]ředsed(?:a|kyně)|Předsed(?:a|kyně)|Samosoud(?:ce|kyně)|Soud(?:ce|kyně)|Pověřen[ýá]\\s+člen(?:ka)?)(?![\\p{L}])";

function signedRole(text: string): { word: RoleWord; length: number } | null {
  for (const [pattern, word] of SIGNED_ROLES) {
    const m = pattern.exec(text);
    if (m) return { word, length: m[0].length };
  }
  return null;
}

/** The clerk who certified the copy, the drafter: what stands by the signature and is not it. */
const CERTIFIED = /(?:[Zz]a\s+správnost(?:\s+vyhotovení)?|Shodu\s+s\s+prvopisem(?:\s+potvrzuje)?)\s*:?/u;
/** "Vypracoval:", "Vyhotovila:", "Zpracoval:", "Vyhotovil člen senátu:" — who wrote it up, after the signature. */
const DRAFTED = /(?:Vypracoval|Vyhotovil|Zpracoval)a?(?![\p{L}])/u;
/** "v. r.", "v.r", "v. r.," after the name of the one who signed. */
const VLASTNI_RUKOU = "v\\.\\s?r(?![\\p{L}])\\.?";
/** How far from the end of the decision proper a signature can sit. */
const SIGNATURE_WINDOW = 700;

/**
 * The judges who signed: "JUDr. Jan Novák v. r. / předseda senátu" or
 * "Předseda senátu: JUDr. Jan Novák". `mainEnd`: where the decision proper
 * ends (the odlišná stanoviska follow the signature).
 *
 * A copy certified by a clerk ("Za správnost vyhotovení: …") often comes
 * with its two columns interleaved — "JUDr. Jan Novák, v. r. Za správnost
 * vyhotovení: Eva Malá předseda senátu". There the one who signed is the
 * name marked "v. r." and the role is the one the block states; the clerk's
 * name is never taken. Pure.
 */
export function signatureJudges(body: string, mainEnd = body.length): NameMention[] {
  const from = Math.max(0, mainEnd - SIGNATURE_WINDOW);
  let tail = joinSpaced(body.slice(from, mainEnd))
    .replace(/[   ]/g, " ")
    .replace(/\s+/g, " ");
  const drafted = DRAFTED.exec(tail);
  if (drafted && drafted.index > 40) tail = tail.slice(0, drafted.index);
  const out: NameMention[] = [];
  const seen = new Set<string>();
  const add = (rawName: string, word: RoleWord) => {
    const words = nameWords(rawName);
    if (!words) return;
    const key = keyOf(words);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ raw: words.join(" "), form: "nom", gender: word.gender, role: word.role, rapporteur: word.rapporteur });
  };
  const named = `(${TITLES_BEFORE}${NAME}${TITLES_AFTER})`;

  if (CERTIFIED.test(tail)) {
    // Interleaved columns: the signer carries "v. r.", the block states one role.
    const signers = [...tail.matchAll(new RegExp(`(?<![${L}])${named}\\s*[,.]?\\s*${VLASTNI_RUKOU}`, "gu"))].map((m) => m[1]);
    const roles = [...tail.matchAll(new RegExp(`(?<![${L}])${ROLE_START}`, "gu"))]
      .map((m) => signedRole(tail.slice(m.index)))
      .filter((r): r is { word: RoleWord; length: number } => !!r);
    const distinct = new Set(roles.map((r) => `${r.word.role}/${r.word.rapporteur}`));
    if (signers.length && distinct.size === 1) {
      for (const signer of signers) add(signer, roles[0].word);
      return out;
    }
    const cut = CERTIFIED.exec(tail)!;
    if (cut.index > 40) tail = tail.slice(0, cut.index);
  }
  // Name, then role: "JUDr. Jan Novák, Ph.D., v. r.\npředseda senátu".
  const nameThenRole = new RegExp(`(?<![${L}])${named}\\s*[,.:]?\\s*(?:${VLASTNI_RUKOU})?\\s*[,.:]?\\s*(?=${ROLE_START})`, "gu");
  for (const m of tail.matchAll(nameThenRole)) {
    const role = signedRole(tail.slice(m.index + m[0].length));
    if (role) add(m[1], role.word);
  }
  // Role, then name: "Předseda senátu: JUDr. Jan Novák"; without the colon only where the role opens the line.
  const roleThenName = new RegExp(`(?<![${L}])(?:(${ROLE_START}[^:]{0,45}?)\\s*:|(${ROLE_START_CAPITAL}(?:\\s+[\\p{Ll}IVX.][\\p{L}.]*){0,4}?))\\s*${named}`, "gu");
  for (const m of tail.matchAll(roleThenName)) {
    const role = signedRole(m[1] ?? m[2]);
    if (role) add(m[3], role.word);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The opening sentence.

/** How far into the text the opening sentence is looked for when the záhlaví is not marked. */
const HEAD_WINDOW = 2500;
/** The bench is named within this many characters of "složeném z". */
const BENCH_REACH = 900;

/** Where the list of judges ends: the case begins. */
const BENCH_END =
  /(?:\s(?:ve?\s+věci|v\s+právní\s+věci|v\s+trestní\s+věci|v\s+insolvenční\s+věci|v\s+exekuční\s+věci|ve\s+sporu|v\s+řízení|o\s+ústavní\s+stížnosti|o\s+návrhu|o\s+návrzích|o\s+dovolání|o\s+kasační|o\s+žalobě|o\s+odvolání|o\s+stížnosti|o\s+námitce|o\s+opravném|ve\s+veřejném|v\s+neveřejném|mimo\s+ústní|bez\s+(?:ústního\s+)?jednání|po\s+(?:ústním\s+)?(?:jednání|projednání)|dne\s+\d|takto|k\s+návrhu|na\s+návrh))|[:;]/u;

interface BenchRole {
  pattern: RegExp;
  role: JudgeRole;
  rapporteur: boolean;
  gender: "m" | "f" | null;
  lay?: boolean;
}

/** Roles inside "složeném z …" (genitive). Longest first. */
const BENCH_ROLES: BenchRole[] = [
  { pattern: /^předsedkyně(?:\s+(?:senátu|soudu|pléna))?\s+a\s+soudkyně\s+zpravodajky/iu, role: "predseda", rapporteur: true, gender: "f" },
  { pattern: /^předsedy(?:\s+(?:senátu|soudu|pléna))?\s+a\s+soudce\s+zpravodaje/iu, role: "predseda", rapporteur: true, gender: "m" },
  { pattern: /^(?:místo)?předsedkyně(?:\s+(?:senátu|soudu|pléna))?/iu, role: "predseda", rapporteur: false, gender: "f" },
  { pattern: /^(?:místo)?předsedy(?:\s+(?:senátu|soudu|pléna))?/iu, role: "predseda", rapporteur: false, gender: "m" },
  { pattern: /^soudkyně\s+zpravodajky/iu, role: "clen", rapporteur: true, gender: "f" },
  { pattern: /^soudce\s+zpravodaje/iu, role: "clen", rapporteur: true, gender: "m" },
  { pattern: /^soudkyň/iu, role: "clen", rapporteur: false, gender: "f" },
  { pattern: /^soudkyně/iu, role: "clen", rapporteur: false, gender: "f" },
  { pattern: /^soudců/iu, role: "clen", rapporteur: false, gender: null },
  { pattern: /^soudce/iu, role: "clen", rapporteur: false, gender: "m" },
  { pattern: /^člen(?:ů|ek|a|ky)(?:\s+senátu)?/iu, role: "clen", rapporteur: false, gender: null },
  // Přísedící sit on the bench but are not judges: their names are read past, not kept.
  { pattern: /^přísedící(?:ch|ho)?/iu, role: "clen", rapporteur: false, gender: null, lay: true },
];

/** "(soudce zpravodaj)", "(zpravodajka)", "– soudce zpravodaj" after a name. */
const RAPPORTEUR_NOTE = /^\s*(?:\(|[-–—]\s*)\s*(?:soud(?:ce|kyně)\s+)?zpravodaj(?:e|ka|ky)?\s*\)?/iu;

/** One judge sitting alone (instrumental): "rozhodl samosoudcem JUDr. Janem Novákem". Longest first. */
const SINGLE_ROLES: Array<{ pattern: RegExp; role: JudgeRole; rapporteur: boolean; gender: "m" | "f" }> = [
  { pattern: /samosoudkyní/giu, role: "samosoudce", rapporteur: false, gender: "f" },
  { pattern: /samosoudcem/giu, role: "samosoudce", rapporteur: false, gender: "m" },
  { pattern: /soudkyní\s+zpravodajkou/giu, role: "samosoudce", rapporteur: true, gender: "f" },
  { pattern: /soudcem\s+zpravodajem/giu, role: "samosoudce", rapporteur: true, gender: "m" },
  { pattern: /předsedkyní\s+senátu/giu, role: "predseda", rapporteur: false, gender: "f" },
  { pattern: /předsedou\s+senátu/giu, role: "predseda", rapporteur: false, gender: "m" },
  { pattern: /(?<![\p{L}])soudkyní(?!\s+zpravodajkou)/giu, role: "samosoudce", rapporteur: false, gender: "f" },
  { pattern: /(?<![\p{L}])soudcem(?!\s+zpravodajem)/giu, role: "samosoudce", rapporteur: false, gender: "m" },
];

const NAME_AT = new RegExp(`^\\s*(${TITLES_BEFORE}${NAME}${TITLES_AFTER})`, "u");

/**
 * The bench the opening sentence names, declined as written. `head`: the
 * záhlaví (or the start of the text). Pure.
 */
export function benchMentions(head: string): NameMention[] {
  const text = joinSpaced(head).replace(/[   ]/g, " ").replace(/\s+/g, " ");
  const out: NameMention[] = [];
  // "složeném s předsedy" is the courts' own slip for "z".
  const bench = /(?:senát[ěu]|plén[ua]|plénem)(?:\s+\p{L}+){0,3}?\s*,?\s+složen(?:ém|ým|ého)\s+(?:ze?|s)\s+/iu.exec(text);
  if (bench) {
    let rest = text.slice(bench.index + bench[0].length, bench.index + bench[0].length + BENCH_REACH);
    const end = BENCH_END.exec(rest);
    if (end) rest = rest.slice(0, end.index);
    let current: BenchRole | null = null;
    // "A, B a C": the name after "a" closes its group; a name after a comma then is no longer the bench.
    let closed = false;
    for (let guard = 0; rest.length && guard < 60; guard++) {
      const separator = /^(?:[\s,]+|a\s+|dále\s+|též\s+)+/u.exec(rest)?.[0] ?? "";
      rest = rest.slice(separator.length);
      const joined = /(?:^|\s)a\s/u.test(separator);
      const role = BENCH_ROLES.find((r) => r.pattern.test(rest));
      if (role) {
        current = role;
        closed = false;
        rest = rest.slice(role.pattern.exec(rest)![0].length);
        continue;
      }
      const name = current ? NAME_AT.exec(rest) : null;
      const words = name ? nameWords(name[1]) : null;
      // Neither a role nor a name: the list is over ("… a soudců A a B stížnost pro porušení zákona …").
      if (!name || !words || !current || (closed && !joined)) break;
      rest = rest.slice(name[0].length);
      const note = RAPPORTEUR_NOTE.exec(rest);
      if (note) rest = rest.slice(note[0].length);
      const seat: BenchRole = current;
      if (!seat.lay) out.push({ raw: words.join(" "), form: "gen", gender: seat.gender, role: seat.role, rapporteur: seat.rapporteur || !!note });
      if (joined) closed = true;
      // "předsedy X a soudců Y a Z": only the first name after "předsedy" presides.
      if (seat.role === "predseda") current = { ...seat, role: "clen", rapporteur: false, gender: null };
    }
    if (out.length) return out;
  }
  for (const single of SINGLE_ROLES) {
    single.pattern.lastIndex = 0;
    const m = single.pattern.exec(text);
    if (!m) continue;
    const name = NAME_AT.exec(text.slice(m.index + m[0].length));
    const words = name ? nameWords(name[1]) : null;
    if (!words) continue;
    // "předsedkyní senátu Mgr. Evou Malou jako samosoudkyní": she sat alone.
    const alone = /^\s*,?\s*jako\s+samosoud/iu.test(text.slice(m.index + m[0].length + name![0].length));
    return [{ raw: words.join(" "), form: "ins", gender: single.gender, role: alone ? "samosoudce" : single.role, rapporteur: single.rapporteur }];
  }
  return out;
}

// ---------------------------------------------------------------------------
// The court's own record.

/**
 * "HAVELEC Radovan", "Wintr Jan", "KOTOUČEK MIKOLÁŠKOVÁ Martina" → given
 * names first. The surname is what the source wrote in capitals; without
 * capitals, everything but the last word.
 */
function surnameFirst(value: string | null | undefined): string[] | null {
  const written = (value ?? "").split(/\s+/).filter(Boolean);
  const capitals = written.findIndex((w) => w !== w.toUpperCase() || w.length < 2);
  const words = nameWords(value ?? "");
  if (!words || words.length !== written.length) return words ? [...words.slice(1), words[0]] : null;
  const surnames = capitals > 0 ? capitals : words.length - 1;
  return [...words.slice(surnames), ...words.slice(0, surnames)];
}

/** What the source's metadata names, in the nominative. */
export function metadataJudges(source: MirrorSource, meta: Record<string, unknown> | null | undefined): NameMention[] {
  if (!meta) return [];
  const mention = (words: string[] | null, role: JudgeRole, rapporteur: boolean): NameMention[] =>
    words ? [{ raw: words.join(" "), form: "nom", gender: looksFemale(words) ? "f" : "m", role, rapporteur }] : [];
  if (source === "nss") return mention(surnameFirst(meta["Soudce zpravodaj"] as string), "clen", true);
  if (source === "us") return mention(surnameFirst(meta.judge as string), "clen", true);
  if (source === "justice") {
    const solver = (meta.document as { solver?: { firstName?: string; lastName?: string; function?: string } } | undefined)?.solver;
    const words = nameWords(`${solver?.firstName ?? ""} ${solver?.lastName ?? ""}`);
    const fn = (solver?.function ?? "").toLowerCase();
    // An asistent or a vyšší soudní úředník prepared the decision; they are not its judge.
    if (/asistent|úředn|tajemn/.test(fn)) return [];
    const role: JudgeRole = /předsed/.test(fn) ? "predseda" : /samosoud/.test(fn) ? "samosoudce" : "clen";
    return mention(words, role, false);
  }
  return [];
}

// ---------------------------------------------------------------------------
// Reconciliation.

/** Names known in the nominative beyond this decision. */
export interface JudgeDictionary {
  /** The name a folded form (nominative, genitive, instrumental; surname first) belongs to; null when none or not clearly one. */
  lookup(form: string): string[] | null;
}

/** A form two names share goes to the one seen this many times more often than the other. */
const DOMINANCE = 10;

/**
 * A dictionary from names in the nominative and how often each was seen.
 * Signatures carry slips — "Lenka Kaniov" once beside "Lenka Kaniová" 445
 * times, a signature left in the genitive — so a form two names claim goes
 * to the far more frequent one; where neither clearly prevails, to none.
 */
export function buildDictionary(names: Iterable<{ words: string[]; count: number }>): JudgeDictionary {
  const byForm = new Map<string, Array<{ words: string[]; key: string; count: number }>>();
  const merged = new Map<string, { words: string[]; key: string; count: number }>();
  for (const { words, count } of names) {
    const key = keyOf(words);
    const seen = merged.get(key);
    if (seen) {
      // The same folded name in two spellings ("Simon", "Šimon"): the more frequent one is kept.
      if (count > seen.count) seen.words = words;
      seen.count += count;
    } else merged.set(key, { words, key, count });
  }
  for (const entry of merged.values()) {
    for (const form of declinedKeys(entry.words)) {
      const claims = byForm.get(form);
      if (claims) claims.push(entry);
      else byForm.set(form, [entry]);
    }
  }
  return {
    lookup(form) {
      const claims = byForm.get(form);
      if (!claims) return null;
      if (claims.length === 1) return claims[0].words;
      const [first, second] = [...claims].sort((a, b) => b.count - a.count);
      return first.count >= DOMINANCE * second.count ? first.words : null;
    },
  };
}

const ROLE_RANK: Record<JudgeRole, number> = { predseda: 0, samosoudce: 1, clen: 2 };
/** A slip in a name is one or two letters; shorter keys than this are too alike to tell slips from people. */
const SLIP_MIN_LENGTH = 9;

/**
 * The judges of a decision. `head`: its záhlaví; `mainEnd`: where the
 * decision proper ends (before the odlišná stanoviska).
 *
 * The záhlaví says who sat and in what role; the signature and the court's
 * record say how the names read in the nominative, and name the judge where
 * the záhlaví names none. Within one decision a signature a letter or two off
 * a bench member is that member ("Jirmannová" under a bench with
 * "Jirmanové"). Pure.
 */
export function judgesOf(input: {
  source: MirrorSource;
  body: string;
  head?: string;
  mainEnd?: number;
  meta?: Record<string, unknown> | null;
  dictionary?: JudgeDictionary;
}): JudgesResult {
  const signed = signatureJudges(input.body, input.mainEnd);
  const recorded = metadataJudges(input.source, input.meta);
  const bench = benchMentions(input.head ?? input.body.slice(0, HEAD_WINDOW));

  const nominatives: Array<{ words: string[]; mention: NameMention; via: JudgeVia; forms: Set<string> }> = [];
  for (const m of signed) {
    let words = m.raw.split(" ");
    // A signature's slip ("Vlasty Formánkové, předsedkyně senátu") is the known name it is a form of.
    const known = input.dictionary?.lookup(keyOf(words));
    if (known && (!m.gender || genderOf(known) === "?" || genderOf(known) === m.gender)) words = known;
    nominatives.push({ words, mention: m, via: "podpis", forms: declinedKeys(words) });
  }
  for (const m of recorded) {
    const words = m.raw.split(" ");
    nominatives.push({ words, mention: m, via: "metadata", forms: declinedKeys(words) });
  }
  /** The name of this decision's own signature or record that a declined form belongs to; `slip`: one letter off. */
  const ownName = (form: string, slip: boolean) =>
    (slip
      ? form.length >= SLIP_MIN_LENGTH && nominatives.find((n) => [...n.forms].some((f) => distance(f, form, 1) <= 1))
      : nominatives.find((n) => n.forms.has(form))) || null;

  const byKey = new Map<string, Judge>();
  for (const m of bench) {
    const written = m.raw.split(" ");
    const form = keyOf(written);
    // The decision's own signature first, then every name the mirror knows, then the signature a letter off.
    const exact = ownName(form, false);
    const known = exact ? null : (input.dictionary?.lookup(form) ?? null);
    const own = exact ?? (known ? null : ownName(form, true));
    const words = own?.words ?? known;
    const key = words ? keyOf(words) : form;
    if (byKey.has(key)) continue;
    byKey.set(key, { name: (words ?? written).join(" "), key, role: m.role, rapporteur: m.rapporteur, via: own?.via ?? "zahlavi", resolved: !!words });
  }
  const benchPresides = [...byKey.values()].some((j) => j.role === "predseda");
  const several = bench.length > 1;
  // The záhlaví names a whole senate and every name in it is known: whoever else the record names did not sit.
  const benchComplete = bench.length >= 3 && [...byKey.values()].every((j) => j.resolved);
  for (const n of nominatives) {
    const key = keyOf(n.words);
    const seated =
      byKey.get(key) ??
      (key.length >= SLIP_MIN_LENGTH ? [...byKey.values()].find((j) => j.resolved && distance(j.key, key, 2) <= 2) : undefined);
    // The court's record names the zpravodaj of the case. Where the text names another as the one who
    // reported on this decision (a judge standing in; a decision on podjatost, whose record names the
    // judge objected to), the text decides, and the record's judge stays only as the member they sat as.
    if (n.via === "metadata" && n.mention.rapporteur) {
      const reported = [...byKey.values()].find((j) => j.rapporteur && j.resolved);
      if (reported && reported !== seated) continue;
      // The NSS's record names the zpravodaj of the case, also on a decision of the rozšířený senát, where
      // that is the judge of the senate that referred it: 4 Afs 210/2014-57 listed eight judges of a bench
      // of seven, the eighth "zpravodaj" (12/2026). Likewise a senate of three whose zpravodaj had changed.
      if (input.source === "nss" && !seated && benchComplete) continue;
    }
    let role = n.mention.role;
    // A bench of several: the one who signs alone is its member, not a samosoudce.
    if (several && role === "samosoudce") role = "clen";
    // justice.cz names one judge per decision; with no bench in the text, that judge decided it.
    if (n.via === "metadata" && input.source === "justice" && !several && role === "clen") role = "samosoudce";
    if (seated) {
      seated.rapporteur ||= n.mention.rapporteur;
      // The záhlaví's word on who presides stands over the signature's.
      if (!benchPresides && ROLE_RANK[role] < ROLE_RANK[seated.role]) seated.role = role;
      continue;
    }
    byKey.set(key, { name: n.words.join(" "), key, role, rapporteur: n.mention.rapporteur, via: n.via, resolved: true });
  }
  return { judges: [...byKey.values()].sort((a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role]) };
}

// ---------------------------------------------------------------------------
// Asking for a judge.

export interface JudgeQuery {
  /** A surname alone ("Šimáčková"): compare surname keys; otherwise whole-name keys. */
  surnameOnly: boolean;
  /** Keys of the name in the nominative. */
  keys: string[];
  /** Keys of its declined forms — what an unresolved row carries ("vokrinkove marie"). */
  declined: string[];
}

/**
 * What a reader's "Kateřina Šimáčková", "Šimáčková Kateřina", "JUDr.
 * Šimáčková" or "šimáčková" is compared with. A full name is taken in both
 * orders. Null when nothing of a name is left. Pure.
 */
export function judgeQuery(text: string): JudgeQuery | null {
  // One space for every run and a name's length at most: the title patterns below cannot backtrack far then.
  const words = text
    .replace(/\s+/g, " ")
    .slice(0, 200)
    .replace(new RegExp(`(?<![${L}])${TITLE_BEFORE}`, "giu"), " ")
    .replace(new RegExp(`,?\\s*${TITLE_AFTER}`, "gu"), " ")
    .split(/[\s,]+/)
    .map((w) => stripEdges(w, LETTER))
    .filter((w) => w.length > 1 && !TITLE_SCRAP.test(w))
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .slice(0, 4);
  if (!words.length) return null;
  if (words.length === 1) {
    const forms = new Set([...declineMale(words[0]), ...declineFemale(words[0])].map(fold));
    const key = fold(words[0]);
    forms.delete(key);
    return { surnameOnly: true, keys: [key], declined: [...forms] };
  }
  const orders = [words, [...words.slice(1), words[0]]];
  const keys = new Set(orders.map(keyOf));
  const declined = new Set(orders.flatMap((order) => [...declinedKeys(order)]));
  for (const key of keys) declined.delete(key);
  return { surnameOnly: false, keys: [...keys], declined: [...declined] };
}
