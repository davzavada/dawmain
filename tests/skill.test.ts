import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { registerAllTools } from "@/src/mcp/tools";
import { instanceLines } from "@/src/mcp/tools/mirror-route";
import { JUSTICE_COURT_CODES } from "@/src/sources/justice";

/**
 * skills/dawmain-reserse/SKILL.md is the research manual handed to the model,
 * and it is the one file nothing else references — so it rots silently. A tool
 * renamed or a parameter dropped leaves the skill teaching a call that fails,
 * and the failure surfaces mid-rešerše in front of a user. This pins the skill
 * to the surface the server actually registers.
 */

interface ToolShape {
  params: Set<string>;
  enums: Record<string, string[]>;
}

const tools: Record<string, ToolShape> = {};
registerAllTools({
  registerTool(name: string, config: Record<string, unknown>) {
    const input = config.inputSchema as z.ZodType | undefined;
    const schema = input
      ? (z.toJSONSchema(input, { io: "input" }) as { properties?: Record<string, Record<string, unknown>> })
      : undefined;
    const properties = schema?.properties ?? {};
    const enums: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(properties)) {
      const items = value.items as { enum?: string[] } | undefined;
      const candidate = (value.enum as string[] | undefined) ?? items?.enum;
      if (candidate?.length) enums[key] = candidate;
    }
    tools[name] = { params: new Set(Object.keys(properties)), enums };
  },
} as never, { zotero: true }); // the skill documents zotero_* for deployments that offer them

const SKILL = readFileSync(
  path.join(path.dirname(__dirname), "skills", "dawmain-reserse", "SKILL.md"),
  "utf8",
);

/** Every parameter name any registered tool accepts. */
const everyParam = new Set(Object.values(tools).flatMap((tool) => [...tool.params]));

/**
 * affectedTypes values, verbatim from the SPA's own `affectedTypeNonNullUrl`
 * filter (HAR, 2026-09) and seen on live hits. The server does not filter on
 * them, so there is no constant to import — this list is the record, and what
 * keeps the skill from inventing a seventh.
 */
const AFFECTED_TYPES = ["CHANGE", "COMPLETE", "CONFIRM", "CORRECT", "REPLACE", "CANCEL"];

describe("SKILL.md is pinned to the registered tool surface", () => {
  it("names only tools that exist", () => {
    const named = [
      // Retired prefixes (nalus_, curia_, cz_) stay in the pattern, so a
      // pre-rename name left in the skill fails here instead of mid-rešerše.
      ...SKILL.matchAll(/\b((?:dawmain|esbirka|ns|nss|us|nalus|caselaw|cz|justice|sdeu|curia|eurlex|psp|doctrine|files|zotero|sk|guidance)_[a-z_]+)\b/g),
    ].map((match) => match[1]);
    expect(named.length).toBeGreaterThan(20);
    expect([...new Set(named)].filter((name) => !(name in tools))).toEqual([]);
  });

  it("names only parameters some tool accepts", () => {
    // Every `param: value` inside a backtick span — including the second and
    // third of a multi-parameter call, which is where a stale name hides.
    const used = [...SKILL.matchAll(/`([^`\n]+)`/g)].flatMap((span) =>
      [...span[1].matchAll(/(?:^|[\s,{(])([a-z][a-z_]{2,}):\s/g)].map((match) => match[1]),
    );
    expect(used.length).toBeGreaterThan(40);
    expect([...new Set(used)].filter((param) => !everyParam.has(param))).toEqual([]);
  });

  it("quotes only enum values the schemas accept", () => {
    // Checked where the skill spells a vocabulary out; a wrong value here is a
    // failed call, not a worse one.
    const cases: Array<[string, string, string[]]> = [
      ["justice_search", "types", ["JUDGEMENT", "RESOLUTION", "ORDER_T"]],
      ["justice_search", "match", ["all_words", "any_word", "phrase"]],
      ["justice_search", "sort", ["published", "decided"]],
      ["nss_search", "court", ["rozsireny-senat", "krajske"]],
      ["us_search", "types", ["nález"]],
      ["us_search", "outcome", ["vyhoveno", "zamitnuto", "odmitnuto", "zastaveno", "zruseno"]],
      ["justice_search", "outcome", ["potvrzeno", "zmeneno", "zruseno", "zamitnuto"]],
      ["ns_search", "judge_role", ["predseda", "zpravodaj"]],
      ["justice_search", "judge_role", ["samosoudce"]],
      ["sdeu_search", "doc_type", ["judgment", "opinion", "avis"]],
      ["esbirka_search", "match", ["phrase", "all_words"]],
      ["sk_judikatura_search", "database", ["sudy", "judikaty"]],
    ];
    for (const [tool, param, values] of cases) {
      const accepted = tools[tool].enums[param] ?? [];
      for (const value of values) {
        expect(accepted, `${tool}.${param}`).toContain(value);
        expect(SKILL, `${tool}.${param} = ${value}`).toContain(value);
      }
    }
  });

  it("lists only court codes justice_search accepts", () => {
    const section = SKILL.slice(SKILL.indexOf("## Obecné soudy"), SKILL.indexOf("## SDEU"));
    const known = new Set<string>(JUSTICE_COURT_CODES as readonly string[]);
    const quoted = [...section.matchAll(/`([A-Z]{2}[A-Z0-9]{1,6})`/g)]
      .map((match) => match[1])
      // The same section quotes the affectedTypes vocabulary in caps; those are
      // checked below, against their own source.
      .filter((token) => !AFFECTED_TYPES.includes(token));
    expect(quoted.length).toBeGreaterThan(10);
    expect(quoted.filter((code) => !known.has(code))).toEqual([]);
  });

  it("every rešerše searches the user's own documents first and closes with UKAŽ works to go through", () => {
    expect(SKILL).not.toMatch(/once per conversation/i);
    expect(SKILL).toContain("Every research question starts in the user's own documents.");
    // Own sources are searched only where the connection has them: most accounts have none, and three
    // refused calls opened every research (pre-release audit, 11/2026).
    expect(SKILL).toContain("**Own sources — only those this connection has**");
    expect(SKILL).toContain("never call the others");
    expect(SKILL).not.toContain("Always add `files_search`");
    expect(SKILL).toContain("`doctrine_search` — UKAŽ gives the works for");
    expect(SKILL).toContain("**Answered \"není zapnutá\"? Stop.**");
    expect(SKILL).toMatch(/\*\*Další zdroje\*\* — "Bylo by dobré projít i tyto zdroje:"/);
    expect(SKILL).toContain("never summarise what they say from an abstract");
  });

  it("teaches the judge and outcome filters in every court's reference, and no longer says the ÚS cannot be asked", () => {
    const sections: Array<[string, string]> = [
      ["## Nejvyšší soud", "## NSS: pole"],
      ["## NSS: pole", "## ÚS (NALUS)"],
      ["## ÚS (NALUS)", "## Obecné soudy"],
      ["## Obecné soudy", "## infoSoud"],
    ];
    for (const [from, to] of sections) {
      const section = SKILL.slice(SKILL.indexOf(from), SKILL.indexOf(to));
      expect(section, from).toMatch(/`judge: "/);
      expect(section, from).toMatch(/outcome: \["/);
    }
    for (const tool of ["ns_search", "nss_search", "us_search", "justice_search"]) {
      for (const param of ["judge", "judge_role", "outcome"]) expect(tools[tool].params, `${tool}.${param}`).toContain(param);
    }
    // The filters NALUS really ignores are the ones the schema marks unsupported, and only those.
    const us = SKILL.slice(SKILL.indexOf("## ÚS (NALUS)"), SKILL.indexOf("## Obecné soudy"));
    for (const param of ["dissenting_judge", "petitioner", "contested_organ_type", "contested_act_kind"]) expect(us).toContain(`\`${param}\``);
    expect(us).not.toMatch(/For outcomes, judge each hit/);
    expect(us).not.toMatch(/soudce zpravodaj, disentující soudce,\s+výrok/);
  });

  it("names the header lines of the chain of instances as the tool prints them", () => {
    const lines = instanceLines({
      contested: [{ reference: "27 C 88/2020-66", court: "Okresní soud v Ostravě", date: "2021-09-22", kind: "rozsudek", relation: "prezkum", decisions: [] }],
      reviewedBy: [
        { source: "ns", id: "AB", caseNumber: "26 Cdo 2748/2022", court: "Nejvyšší soud", date: "2023-02-08", form: "usneseni", url: "https://x.test", outcome: ["odmitnuto"], relation: "prezkum" },
        { source: "justice", id: "u-2", caseNumber: "27 C 88/2020", court: "Okresní soud v Ostravě", date: "2021-10-01", form: "usneseni", url: "https://x.test", outcome: null, relation: "oprava" },
      ],
    });
    expect(lines).toEqual([
      "Napadené rozhodnutí: rozsudek, Okresní soud v Ostravě, 2021-09-22, č. j. 27 C 88/2020-66 (v zrcadle není)",
      "Přezkoumáno: [NS] 26 Cdo 2748/2022 (usnesení, 2023-02-08), výsledek: odmítnuto → caselaw_get_decision source: ns, id: AB",
      "Opraveno: [JUSTICE] 27 C 88/2020 (usnesení, 2021-10-01) — Okresní soud v Ostravě → caselaw_get_decision source: justice, id: u-2",
    ]);
    const law = SKILL.slice(SKILL.indexOf("## Is it still good law?"), SKILL.indexOf("## When to stop"));
    for (const label of ["Napadené rozhodnutí:", "Přezkoumáno:", "Opraveno:"]) {
      expect(lines.some((line) => line.startsWith(label)), label).toBe(true);
      expect(law).toContain(`\`${label}\``);
    }
    expect(SKILL.slice(SKILL.indexOf("## Obecné soudy"), SKILL.indexOf("## infoSoud"))).toContain("`Přezkoumáno:`");
  });

  it("reads the affects vocabulary the API actually returns", () => {
    const section = SKILL.slice(SKILL.indexOf("## Obecné soudy"), SKILL.indexOf("## SDEU"));
    for (const value of AFFECTED_TYPES) expect(section).toContain(value);
  });
});
