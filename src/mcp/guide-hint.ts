/**
 * What ChatGPT is told in the tools' own descriptions, and what it is not shown.
 *
 * ChatGPT reads the research manual from the plugin's skill (dawmain-reserse,
 * built by ./skill-package.ts), not from dawmain_guide: the tool is to be left
 * out of its tool list (HIDDEN_FROM_CHATGPT — in two steps, see there), and the search tools no longer open
 * with "FIRST call dawmain_guide" — a second manual on top of the skill, 33
 * thousand characters at the start of every research (12/2026). A call by an
 * old tool list still answers (mcpHandler in ./server.ts).
 *
 * A tool's description is what ChatGPT has in front of it when it decides
 * its first step, before it read any manual — and in that first step it ran
 * its own web search next to the Dawmain tools and then showed only the web
 * pages as sources (zakonyprolidi.cz for a statute Dawmain had read from
 * e-Sbírka). So the one fact that bears on that decision sits there: the tool
 * reads the official database itself. It says what the tool is, not which
 * other tool to use — OpenAI's guidelines do not let a plugin steer the
 * model away from other tools.
 *
 * Applied once, at the registration boundary (textOnly in ./tools/index.ts).
 */

/**
 * The source diagnostics: a tool for whoever runs the server, not for a
 * research. OpenAI held it back as a new tool needing review (12/2026), and a
 * deleted tool leaves the published list at the next scan, so ChatGPT goes
 * without it. The error hints that name it are rewritten for ChatGPT
 * (withoutProbeHints).
 */
export const PROBE_TOOL = "dawmain_probe_sources";

/**
 * Tools ChatGPT's tool list leaves out.
 *
 * dawmain_probe_sources (PROBE_TOOL) now; dawmain_guide goes here (GUIDE_TO_HIDE) once the plugin
 * version whose skill carries the manual (1.2.0) is live in ChatGPT. OpenAI
 * publishes the tool list its own daily scan read, and treats the two
 * changes differently (developers.openai.com/plugins/deploy/app-review): a
 * deleted tool is "removed from the published tool list as soon as a scan
 * detects the deletion", while of a changed one "the previous definition
 * stays live until the updated definition passes automated checks" — and a
 * new ZIP has a review of its own, of unknown length. Hidden at once, the
 * tool would be gone from ChatGPT at the next scan while the old
 * descriptions ("FIRST call dawmain_guide") and the old skill (which has no
 * manual of its own) still sent the model to it: a ChatGPT with no manual at
 * all. caselaw_get_decision had been waiting in that queue for weeks when
 * this was written (12/2026).
 */
export const HIDDEN_FROM_CHATGPT: readonly string[] = [PROBE_TOOL];
/** What HIDDEN_FROM_CHATGPT becomes when plugin 1.2.0 is live. */
export const GUIDE_TO_HIDE: readonly string[] = [PROBE_TOOL, "dawmain_guide"];

/**
 * A tool's answer with the advice to run dawmain_probe_sources taken out, for
 * a client whose list does not have it: "Try again in a minute; if it
 * persists, run dawmain_probe_sources." becomes "Try again in a minute." Pure.
 */
export function withoutProbeHints(text: string): string {
  if (!text.includes(PROBE_TOOL)) return text;
  return text
    .split("\n")
    .map((line) => (line.includes(PROBE_TOOL) ? withoutProbeHint(line) : line))
    .join("\n");
}

function withoutProbeHint(text: string): string {
  const args = String.raw`(?:\s*\([^)]*\)|\s*\{[^}]*\}|\s+with\s+(?:include_raw|discover:\s*true|fetch_url on that address)(?:\s+to\s+[^.;"]*)?|\s+to\s+(?:check|see|capture)\b[^.;"]*)*`;
  const name = PROBE_TOOL;
  const capital = /^\W*[A-Z]/.test(text);
  const cut = (
    text
      // "…; dawmain_probe_sources (canary psp) tells whether the site is up."
      .replace(new RegExp(String.raw`[;,]?\s*(?:or\s+)?${name}${args}\s+tells whether[^.;"]*`, "g"), "")
      // "run dawmain_probe_sources and update the mapping in …" goes whole; "… and check the case by hand…" keeps what follows "and".
      .replace(new RegExp(String.raw`\brun\s+${name}${args}\s+and\s+(?:compare|update)\b(?:[^.;"]|\.(?=[\w/]))*`, "gi"), "")
      .replace(new RegExp(String.raw`\brun\s+${name}${args}\s+and\s+`, "gi"), "")
      // "if it persists, run dawmain_probe_sources (canary 'nss')" and the like, with what leads into it.
      .replace(new RegExp(String.raw`(?:[;,]\s*|\s+—\s+|\s*:\s*)?(?:(?:if|when)\b[^.;:"—]*?,?\s+)?\brun\s+${name}${args}`, "gi"), "")
      .replace(new RegExp(String.raw`[^.;"]*\b${name}\b[^.;"]*[.;]?`, "g"), "")
      // What the cuts leave behind.
      .replace(/\s*—\s*;\s*/g, "; ")
      .replace(/\s*—\s*(?=[.;]|$)/g, "")
      .replace(/^\s*;\s*/g, "")
      .replace(/\s*;\s*(?=\.|$)/g, "")
      .replace(/\s+([.;])/g, "$1")
      .replace(/\.\s*\./g, ".")
      .replace(/\.;\s*([a-z])/g, (_m, c: string) => ". " + c.toUpperCase())
      .replace(/ {2,}/g, " ")
      .trim()
  );
  if (/^\W*$/.test(cut)) return "";
  return capital ? cut.replace(/^(\W*)([a-z])/, (_m, lead: string, c: string) => lead + c.toUpperCase()) : cut;
}

const OFFICIAL_NOTE =
  " The text comes from the official database itself (read live, or from Dawmain's nightly copy of it), so it needs no second check through web search.";

/** Whether `name` is a tool that starts a search. */
export function isSearchTool(name: string): boolean {
  return /_search$/.test(name);
}

/** Whether `name` reads an official database — not the user's own documents or library, a library catalogue, or the server itself. */
export function readsOfficialSource(name: string): boolean {
  return !/^(dawmain|files|zotero|doctrine)_/.test(name);
}

/** The config with the note closing its description, for a tool that reads an official database; anything else is returned as it is. Pure. */
export function withOfficialNote<T extends { description?: unknown }>(name: string, config: T): T {
  if (!readsOfficialSource(name) || typeof config.description !== "string" || config.description.endsWith(OFFICIAL_NOTE)) return config;
  return { ...config, description: config.description + OFFICIAL_NOTE };
}

/**
 * Which wording of the tool descriptions a client gets.
 *
 * "plain" — every client but ChatGPT, Claude among them: the descriptions
 * say what a tool does and nothing about how the model should behave or
 * which other tool to call first. The Claude connector directory requires
 * exactly that ("Tool descriptions contain no instructions about model
 * behavior, other tools, or external instruction sources"); that guidance
 * lives in the server instructions, which Claude follows.
 *
 * "hinted" — ChatGPT, which follows the server instructions far less
 * reliably: the descriptions as the tool files write them, and the note that
 * a tool reads the official database itself (withOfficialNote).
 */
export type DescriptionStyle = "plain" | "hinted";

/**
 * The sentences that tell the model how to behave, as the tool files write
 * them, and what the plain wording puts in their place. Each one must occur
 * in some description (a test checks it), so a reworded source cannot slip
 * past this list unnoticed.
 */
export const MODEL_INSTRUCTIONS: ReadonlyArray<readonly [string, string]> = [
  [" A decision you rely on (quote it, cite it as authority) you read WHOLE: page 1, then every page to the last. Continue on your own — never ask the user whether to keep reading.", ""],
  [" — follow it without asking, and it stops where the requested range ends.", "; it stops where the requested range ends."],
  ["follow the continuation line without asking the user; ", ""],
  [
    " Call it ONCE at the start of every legal research — whenever the user asks what the law, the courts or the doctrine say ('právní rešerše', 'rešerše k', 'co na to judikatura', 'najdi judikaturu k § X', 'jak to soudy vykládají', 'je na to nějaký rozsudek', 'platí ještě', 'co říká zákon o', 'najdi mi rozhodnutí', 'co na to doktrína', 'najdi důvodovou zprávu', 'co chtěl zákonodárce') or describes a legal problem expecting an answer grounded in statute, case law and literature, including everyday practical questions that name no statute ('je možné / lze / smím / musím…', 'je to platné' about a smlouva, podpis, výpověď, lhůta…), questions about Slovak law ('na Slovensku', 'slovenský zákon', 'Z. z.', 'NS SR', CZ/SK comparison) and EU transposition ('který zákon transponuje směrnici 2004/48') — in the SAME turn as your first searches, not as a step before them.",
    " It covers Czech and EU law, and Slovak law on request.",
  ],
  [" — ask for it in the same turn as your first in-depth search of that source", ""],
  // Found by the pre-release audit (11/2026): sentences that tell the model what to do or which tool to
  // prefer, in descriptions written before or after the list above. What a tool IS stays; how to behave goes.
  ["; keep them unless the user asked for NS only", ""],
  [
    " For deeper digging use nss_search/ns_search/us_search/sdeu_search; fetch full texts with the *_get_* tool named in each hit.",
    " Each court's own filters are in nss_search/ns_search/us_search/sdeu_search.",
  ],
  [" — cite that link, never a search URL (for ns", " (for ns"],
  [" Use it to check a decision is still good law —", " It shows whether a decision is still good law —"],
  [" — open it with find: the cited spisová značka to see what it did with the decision", ""],
  [" For NS/NSS/ÚS case law prefer caselaw_search, whose indexes are richer.", " NS/NSS/ÚS case law has richer indexes in caselaw_search."],
  [" For a known act number, prefer esbirka_get_act.", " A known act number is read by esbirka_get_act."],
  [", never the default for Czech research", ""],
  [" Cite the literature by author, title, year and the record link.", ""],
  [" This is how you tell whether a monograph, commentary or article is on point before citing it.", ""],
  [
    " Own documents have no public URL: cite them as „vlastní dokument“ with the pinpoint, quote only from a files_get_document read, and cite a decision found in them from its official text. If the answer says the account has no library, do not call files_* again.",
    " Own documents have no public URL.",
  ],
  [" — in bounded parts, never whole.", " — in bounded parts."],
  [" — take it first, then read what you cite:", " — and its parts:"],
  [
    ": this is NOT an official source — cite it as „vlastní dokument“ with the pinpoint (§, m. č., s., pozn.), quote only text you read here, and cite any decision it mentions from the official text.",
    ": this is NOT an official source.",
  ],
  [
    " — cite the decision from there, never from Zotero. If the answer says Zotero is not connected or needs a personal sign-in, do not call zotero_* again.",
    ".",
  ],
  [": cite the work itself (zotero_cite formats it), a decision from its official text — never a zotero.org link.", "."],
  [": quote and cite it from its official text.", "."],
  [" If it says Zotero is read-only or not connected, tell the user (the answer has the Czech sentence) and do not call zotero_save again.", ""],
];

/** The plain wording of one description: the model instructions taken out. Pure. */
export function plainDescription(description: string): string {
  let text = description;
  for (const [from, to] of MODEL_INSTRUCTIONS) text = text.split(from).join(to);
  return text;
}

/** The config in the given style. Pure. */
export function styled<T extends { description?: unknown }>(name: string, config: T, style: DescriptionStyle): T {
  // dawmain_guide, while ChatGPT's list still has it: without "call it once at the start of every research" — its manual is the skill.
  if (style === "hinted" && !GUIDE_TO_HIDE.includes(name)) return withOfficialNote(name, config);
  if (typeof config.description !== "string") return config;
  return { ...config, description: plainDescription(config.description) };
}
