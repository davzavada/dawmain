import { GATED_SECTIONS, STANDALONE, TOPICS, skillBody, type GatedSource, type StandaloneTopic, type Topic } from "./manual-parts";

/**
 * The research manual as a skill folder for the ChatGPT plugin.
 *
 * ChatGPT gets the manual from the plugin's skill, not from dawmain_guide
 * (12/2026): the tool is not in its tool list at all. A skill may carry
 * files next to SKILL.md (developers.openai.com/plugins/build/skills: "Use
 * references/ for policies, schemas, examples, and background material",
 * "Keep SKILL.md concise"), so the manual is cut the way dawmain_guide
 * serves it — the core every research needs, and one reference file per
 * source — plus three parts of the core a research needs only at one of its
 * steps (the tool table, the filters, the checks before the memo).
 *
 * One text, two carriers: this is generated from skills/dawmain-reserse/SKILL.md,
 * the same file dawmain_guide serves to every other client, when the plugin
 * ZIP is built (scripts/build-openai-plugin.sh). Nothing here is written by
 * hand twice; tests/skill-package.test.ts pins the headings and the rewrites
 * to the manual, so a reworded manual cannot leave the skill behind unnoticed.
 */

/** A part of the manual that becomes a reference file: where it starts, the file, and when to read it. */
interface Reference {
  heading: string;
  file: string;
  when: string;
}

/** Parts of the core a research needs at one step only. */
export const STEP_REFERENCES: readonly Reference[] = [
  { heading: "## Tools", file: "tools.md", when: "which tool answers which need, and what Dawmain does not cover" },
  { heading: "## Filters that narrow a search", file: "filters.md", when: "before narrowing a search that returned too much: dates, courts, forms, the applied provision" },
  {
    heading: "## Is it still good law?",
    file: "good-law.md",
    when: "before the memo, for everything it rests on: the wording in time, an amendment on its way, whether a decision was reversed, právní moc",
  },
];

/** Each source's fields and operators — the topics dawmain_guide serves apart. */
export const SOURCE_REFERENCES: readonly Reference[] = (Object.keys(TOPICS) as Topic[]).map((topic) => ({
  heading: TOPICS[topic].heading,
  file: `${topic}.md`,
  when: TOPICS[topic].label,
}));

const OWN_FILES: Record<GatedSource, string> = { files: "files.md", zotero: "zotero.md", ukaz: "doctrine.md" };

/** The user's own sources — only some accounts have them. */
export const OWN_REFERENCES: readonly Reference[] = (Object.keys(GATED_SECTIONS) as GatedSource[]).map((source) => ({
  heading: GATED_SECTIONS[source].heading,
  file: OWN_FILES[source],
  when: GATED_SECTIONS[source].label,
}));

/**
 * What the manual says about dawmain_guide and its note, and what the skill
 * says instead. Each `from` must occur in the manual exactly once (a test
 * checks it), so a reworded manual fails the build of the skill instead of
 * shipping a sentence about a tool ChatGPT does not have.
 */
export const SKILL_REWRITES: ReadonlyArray<readonly [from: string, to: string]> = [
  [
    "If you do not have this manual yet, `dawmain_guide` goes\n   into this same turn — not into a round of its own. Then `caselaw_search` with",
    "`caselaw_search` with",
  ],
  [
    "**Own sources — only those this connection has** (the\n   note under the title says which; never call the others):",
    "**Own sources — only those this account has** (the answer of your first search\n   names them in its last line; call none it did not name, unless the user asks for their\n   own documents or library):",
  ],
  ["Send\n   them with this turn when you already have the manual, else with the next one.", "Send\n   them with the turn after that answer, next to your reading."],
  [
    "with that court's reference (`dawmain_guide {topics: [...]}`)\n   in the same turn, if you have only the core manual.",
    "with that court's reference file\n   (`references/ns.md`, `references/justice.md` …) read in the same turn.",
  ],
];

/** The front matter of the skill: when ChatGPT should take it up. */
export const SKILL_FRONT_MATTER = `---
name: dawmain-reserse
description: Legal research in Czech and EU law through the Dawmain tools (statutes, case law, explanatory reports, case status), every decision cited with its link. Use it for any question whose answer turns on Czech or EU law, including everyday ones that name no statute ("je to platné?", "smím…?", "co mi hrozí, když…", "jak postupovat" about smlouva, výpověď, nájem, lhůta, GDPR, dědictví), for "najdi judikaturu k § X", "co říká zákon o", "důvodová zpráva", "je to pravomocné", and for Slovak law when the user names Slovakia. Not for the law of other countries, and not for translating, proofreading or formatting a text the user supplied.
---
`;

/** Where the `## ` section starting with `heading` runs in `text`: [start, end), or null. Pure. */
function sectionBounds(text: string, heading: string): [number, number] | null {
  const start = text.indexOf(`\n${heading}`);
  if (start < 0) return null;
  const next = text.indexOf("\n## ", start + 1);
  return [start, next < 0 ? text.length : next];
}

function indexOf(references: readonly Reference[]): string {
  return references.map((r) => `- \`references/${r.file}\` — ${r.when}`).join("\n");
}

/** The section of SKILL.md that names the reference files and says when each is read. Pure. */
export function referencesIndex(): string {
  return (
    "\n## References — the rest of this manual\n\n" +
    "This file is what every research needs. The rest sits in `references/`, next to this file: read a file in the same turn as the step that needs it, " +
    "together with that step's tool calls — never as a round of its own, and never all of them. " +
    "Where the text below points to a section „above“ or „below“ that is not in this file, it is the reference of that name.\n\n" +
    "At a step of the research:\n\n" +
    indexOf(STEP_REFERENCES) +
    "\n\nOne source in depth — its fields, filters and operators (the tools' own descriptions carry their parameters too, so a first wide search needs none of these):\n\n" +
    indexOf(SOURCE_REFERENCES) +
    "\n\nThe user's own sources — most accounts have none of them. The answer of a search names the ones this account has in its last line; " +
    "read the file of a source and call its tools only then, or when the user asks for their own documents or library:\n\n" +
    indexOf(OWN_REFERENCES) +
    "\n\nNot part of this skill: " +
    (Object.keys(STANDALONE) as StandaloneTopic[]).map((topic) => `the skill \`${STANDALONE[topic].skill}\` — ${STANDALONE[topic].label.replace(/ — its own manual.*$/, "")}`).join("; ") +
    ". A question only about that needs that skill alone, not this manual; in a research, read it when you turn to that source." +
    "\n\nA tool or a parameter this manual names may be missing from your tool list: a new one waits for the platform's review, and reconnecting does not bring it. " +
    "Work with the tools you have, never invent a call, and say in the answer what could not be searched or read because of it.\n"
  );
}

/**
 * The skill folder: path → content, SKILL.md first. `manual` is
 * skills/dawmain-reserse/SKILL.md as it is in the repository. Throws when a
 * heading or a rewrite no longer matches the manual. Pure.
 */
export function skillPackage(manual: string): Record<string, string> {
  const body = `\n${skillBody(manual)}\n`;
  const files: Record<string, string> = {};
  let core = body;
  let at = -1;
  for (const reference of [...STEP_REFERENCES, ...SOURCE_REFERENCES, ...OWN_REFERENCES]) {
    const whole = sectionBounds(body, reference.heading);
    if (!whole) throw new Error(`skill package: the manual has no section "${reference.heading}"`);
    files[`references/${reference.file}`] = `${body.slice(whole[0], whole[1]).trim()}\n`;
    const bounds = sectionBounds(core, reference.heading);
    if (!bounds) throw new Error(`skill package: section "${reference.heading}" overlaps another reference`);
    if (at < 0 || bounds[0] < at) at = bounds[0];
    core = core.slice(0, bounds[0]) + core.slice(bounds[1]);
  }
  core = core.slice(0, at) + referencesIndex() + core.slice(at);
  for (const [from, to] of SKILL_REWRITES) {
    const parts = core.split(from);
    if (parts.length !== 2) throw new Error(`skill package: expected one "${from.slice(0, 50)}…" in the core manual, found ${parts.length - 1}`);
    core = parts.join(to);
  }
  if (/dawmain_guide/.test(core)) throw new Error("skill package: the core still names dawmain_guide");
  for (const [file, text] of Object.entries(files)) {
    if (/dawmain_guide/.test(text)) throw new Error(`skill package: ${file} names dawmain_guide`);
  }
  return { "SKILL.md": `${SKILL_FRONT_MATTER}\n${core.trim()}\n`, ...files };
}

/**
 * A manual of its own as a skill folder of the ChatGPT plugin: the file as it
 * is in the repository — its front matter is the skill's (name, when to take
 * it up). Throws when it names dawmain_guide, which ChatGPT does not have, or
 * when the front matter is not the skill's own. Pure.
 */
export function standalonePackage(topic: StandaloneTopic, manual: string): Record<string, string> {
  const skill = STANDALONE[topic].skill;
  if (!new RegExp(`^---\\r?\\nname: ${skill}\\r?\\ndescription: .{100,1024}\\r?\\n---\\r?\\n`).test(manual)) {
    throw new Error(`skill package: skills/${skill}/SKILL.md must open with the front matter of ${skill} (name, then a description of 100–1024 characters)`);
  }
  if (manual.includes("dawmain_guide")) throw new Error(`skill package: skills/${skill}/SKILL.md names dawmain_guide, which ChatGPT does not have`);
  return { "SKILL.md": manual.endsWith("\n") ? manual : `${manual}\n` };
}
