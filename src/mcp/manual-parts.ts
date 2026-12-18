/**
 * The parts of the research manual (skills/dawmain-reserse/SKILL.md) that
 * need nothing from the server: its body, the sections served apart and the
 * sections only some accounts get. Apart from ./tools/guide.ts so that the
 * build of the plugin's skill (./skill-package.ts, run by a script) can read
 * them without loading the database and Clerk.
 */

/** The skill's body without its YAML front matter (name and description are the installer's, not the reader's). Pure — unit-tested. */
export function skillBody(markdown: string): string {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(markdown);
  return (m ? markdown.slice(m[0].length) : markdown).trim();
}


/** The gated sources of the manual: the heading its section starts with, and what the note calls it. */
export const GATED_SECTIONS = {
  files: { heading: "## Vlastní soubory (files_*)", label: "Vlastní soubory (files_*)" },
  zotero: { heading: "## Zotero (zotero_*)", label: "Zotero (zotero_*)" },
  ukaz: { heading: "## Doktrína (literatura)", label: "doktrína — UKAŽ (doctrine_*)" },
} as const;
export type GatedSource = keyof typeof GATED_SECTIONS;


/**
 * The source references of the manual: a section each, served apart as
 * `dawmain_guide {topics: [...]}`. They are field tables and operators of one
 * source — needed only once the model digs into that source, and half of the
 * manual. Serving them up front made the first answer ~16k tokens the model
 * read and weighed before its first search; the core alone is what every
 * research needs. Headings are pinned to SKILL.md in tests/guide.test.ts.
 */
export const TOPICS = {
  esbirka: { heading: "## e-Sbírka", label: "e-Sbírka — finding an act, its versions and wording" },
  psp: { heading: "## Poslanecká sněmovna", label: "sněmovní tisky, důvodová zpráva, the legislative process, the government's stage before it (ODok / eKLEP)" },
  ns: { heading: "## Nejvyšší soud", label: "Nejvyšší soud — fields, categories and search operators" },
  nss: { heading: "## NSS: pole", label: "NSS — fields, the applied-provision citator, rozšířený senát, krajské soudy" },
  us: { heading: "## ÚS (NALUS)", label: "Ústavní soud — fields, nálezy, abstract review" },
  justice: { heading: "## Obecné soudy", label: "obecné soudy (rozhodnuti.justice.cz) — fields, court codes, appeals" },
  infosoud: { heading: "## infoSoud", label: "infoSoud — the course of a case: právní moc, appeals, how to read the record" },
  sdeu: { heading: "## SDEU (InfoCuria)", label: "SDEU — fields, languages, judgments vs opinions" },
  sk: { heading: "## Slovensko", label: "Slovak law (slov-lex.sk) — only when the user names Slovakia" },
} as const;
export type Topic = keyof typeof TOPICS;

/**
 * Manuals of their own: a job that is not a legal research (what an
 * authority's guidance says; later a trade mark lookup) gets a short text of
 * its own in skills/<skill>/SKILL.md, apart from the research manual — that
 * one is at its size cap, and a question about a guideline should not cost
 * its ten thousand tokens. One text, two carriers, like the research manual:
 * `dawmain_guide {topics: ["metodiky"]}` serves it alone, and the ChatGPT
 * plugin ships it as a skill of that name (scripts/build-openai-plugin.sh).
 */
export const STANDALONE = {
  metodiky: {
    skill: "dawmain-metodiky",
    label: "guidance of the authorities (guidance_*) — its own manual, enough alone for a question only about guidance",
  },
} as const;
export type StandaloneTopic = keyof typeof STANDALONE;
