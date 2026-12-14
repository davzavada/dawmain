import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { OWN_REFERENCES, SKILL_REWRITES, SOURCE_REFERENCES, STEP_REFERENCES, skillPackage } from "@/src/mcp/skill-package";
import { coreManual, skillBody } from "@/src/mcp/tools/guide";

/**
 * The skill of the ChatGPT plugin is generated from the manual dawmain_guide
 * serves. These pin the cut to the manual: nothing of it is lost, nothing in
 * it sends ChatGPT to a tool it does not have, and SKILL.md stays the short
 * part.
 */

const MANUAL = readFileSync(path.join(path.dirname(__dirname), "skills", "dawmain-reserse", "SKILL.md"), "utf8");
const files = skillPackage(MANUAL);
const skill = files["SKILL.md"];

describe("the skill folder of the ChatGPT plugin", () => {
  it("is SKILL.md and one reference file per part", () => {
    const expected = [...STEP_REFERENCES, ...SOURCE_REFERENCES, ...OWN_REFERENCES].map((r) => `references/${r.file}`);
    expect(Object.keys(files)).toEqual(["SKILL.md", ...expected]);
    expect(new Set(expected).size).toBe(expected.length);
    for (const file of expected) expect(file).toMatch(/^references\/[a-z-]+\.md$/);
  });

  it("opens with the front matter that names the skill and says when to use it", () => {
    const front = /^---\nname: dawmain-reserse\ndescription: (.+)\n---\n/.exec(skill);
    expect(front).not.toBeNull();
    expect(front![1].length).toBeGreaterThan(200);
    expect(front![1].length).toBeLessThan(1024);
  });

  it("names every reference file in SKILL.md, and no file that does not exist", () => {
    const named = [...skill.matchAll(/`(references\/[a-z-]+\.md)`/g)].map((m) => m[1]);
    for (const file of Object.keys(files).filter((f) => f !== "SKILL.md")) expect(named, file).toContain(file);
    for (const file of named) expect(Object.keys(files), file).toContain(file);
  });

  it("loses nothing of the manual: every section is in SKILL.md or in exactly one reference", () => {
    const body = skillBody(MANUAL);
    const sections = body.split(/\n(?=## )/).slice(1);
    expect(sections.length).toBeGreaterThan(20);
    for (const section of sections) {
      const heading = section.split("\n", 1)[0];
      const holders = Object.entries(files).filter(([, text]) => text.includes(`${heading}\n`));
      expect(holders.map(([file]) => file), heading).toHaveLength(1);
      // Compared by its last line, which no rewrite touches.
      const last = section.trim().split("\n").at(-1)!;
      expect(holders[0][1].includes(last), heading).toBe(true);
    }
  });

  it("never names dawmain_guide or the note under its title", () => {
    for (const [file, text] of Object.entries(files)) {
      expect(text, file).not.toMatch(/dawmain_guide/);
      expect(text, file).not.toMatch(/note under the title/);
      expect(text, file).not.toMatch(/if you have only the core manual|when you already have the manual/);
    }
  });

  it("every rewrite still finds its sentence in the manual, once", () => {
    for (const [from] of SKILL_REWRITES) expect(MANUAL.split(from).length - 1, from.slice(0, 60)).toBe(1);
    expect(() => skillPackage(MANUAL.replace("If you do not have this manual yet", "If the manual is missing"))).toThrow(/expected one/);
    expect(() => skillPackage(MANUAL.replace("\n## Is it still good law?", "\n## Still good law"))).toThrow(/no section/);
  });

  it("SKILL.md is the short part: well under the core dawmain_guide serves", () => {
    const core = coreManual(skillBody(MANUAL));
    console.info(`skill of the ChatGPT plugin: SKILL.md ${skill.length}, dawmain_guide core ${core.length}`);
    expect(skill.length).toBeLessThan(core.length * 0.8);
    expect(skill.length).toBeLessThan(26_000);
  });

  it("says what to do about a tool the platform has not released yet", () => {
    expect(skill).toContain("may be missing from your tool list");
    expect(skill).toContain("reconnecting does not bring it");
    expect(skill).not.toMatch(/tell the user once to reconnect/);
  });

  it("tells the model the own sources come from the search answer", () => {
    expect(skill).toContain("the answer of your first search\n   names them in its last line");
    expect(skill).toContain("The answer of a search names the ones this account has in its last line");
  });

  it("keeps the rules every answer needs in SKILL.md itself", () => {
    for (const heading of ["## The brief", "## Ground rules", "## Query craft", "## Reading: screen, locate, then read whole", "## When to stop", "## Workflow", "## The memo"]) {
      expect(skill, heading).toContain(`\n${heading}`);
    }
    expect(skill).toContain("**The official text, not a copy of it.**");
  });
});
