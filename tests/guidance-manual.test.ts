import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { STANDALONE } from "@/src/mcp/manual-parts";
import { referencesIndex, standalonePackage } from "@/src/mcp/skill-package";
import { registerAllTools } from "@/src/mcp/tools";
import { coreManual, loadSkill, loadStandalone, registerGuide, resetSkillCache, skillBody, SKILL_MAX_CHARS } from "@/src/mcp/tools/guide";

/**
 * skills/dawmain-metodiky/SKILL.md — the manual of the guidance tools, apart
 * from the research manual. One text, two carriers: dawmain_guide serves it
 * alone as the topic `metodiky` (Claude and every client but ChatGPT), and
 * the ChatGPT plugin ships it as a skill of its own. Pinned here to the
 * registered tools, like the research manual in tests/skill.test.ts.
 */

const ROOT = path.dirname(__dirname);
const MANUAL = readFileSync(path.join(ROOT, "skills", "dawmain-metodiky", "SKILL.md"), "utf8");
const STUB = readFileSync(path.join(ROOT, "plugin", "dawmain", "skills", "dawmain-metodiky", "SKILL.md"), "utf8");

const tools: Record<string, { params: Set<string>; enums: Record<string, string[]> }> = {};
registerAllTools(
  {
    registerTool(name: string, config: Record<string, unknown>) {
      const input = config.inputSchema as z.ZodType | undefined;
      const properties = (input ? (z.toJSONSchema(input, { io: "input" }) as { properties?: Record<string, Record<string, unknown>> }).properties : undefined) ?? {};
      const enums: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(properties)) {
        const candidate = (value.enum as string[] | undefined) ?? (value.items as { enum?: string[] } | undefined)?.enum;
        if (candidate?.length) enums[key] = candidate;
      }
      tools[name] = { params: new Set(Object.keys(properties)), enums };
    },
  } as never,
  { zotero: true },
);

afterEach(() => resetSkillCache());

describe("the manual of the guidance tools", () => {
  it("names only tools that exist and only parameters the guidance tools accept", () => {
    const named = [...MANUAL.matchAll(/\b((?:dawmain|esbirka|caselaw|sdeu|eurlex|guidance|files|zotero)_[a-z_]+)\b/g)].map((m) => m[1]);
    expect(named).toContain("guidance_search");
    expect(named).toContain("guidance_get_document");
    expect([...new Set(named)].filter((name) => !(name in tools) && !name.endsWith("_"))).toEqual([]);
    const params = new Set([...tools.guidance_search.params, ...tools.guidance_get_document.params]);
    const used = [...MANUAL.matchAll(/`([^`\n]+)`/g)].flatMap((span) => [...span[1].matchAll(/(?:^|[\s,{(])([a-z][a-z_]{2,}):\s/g)].map((m) => m[1]));
    expect(used.length).toBeGreaterThan(2);
    expect([...new Set(used)].filter((param) => !params.has(param))).toEqual([]);
    for (const param of ["source", "area", "lang", "date_from", "date_to", "doc_type", "query"]) expect(tools.guidance_search.params.has(param), param).toBe(true);
    for (const param of ["id", "part", "section", "pages", "outline", "page"]) expect(tools.guidance_get_document.params.has(param), param).toBe(true);
  });

  it("lists exactly the sources and areas guidance_search accepts", () => {
    const { source, area } = tools.guidance_search.enums;
    const rows = [...MANUAL.matchAll(/^\| [^|]+ \| `([a-z_]+)` \| `([a-z-]+)` \|/gm)].map((m) => [m[1], m[2]]).filter((r) => r[0] !== "source");
    expect(rows.map((r) => r[0]).sort()).toEqual([...source].sort());
    expect([...new Set(rows.map((r) => r[1]))].sort()).toEqual([...area].sort());
  });

  it("is short, and names neither dawmain_guide nor a middle dot", () => {
    expect(skillBody(MANUAL).length).toBeLessThan(6_000);
    expect(MANUAL).not.toContain("dawmain_guide");
    expect(MANUAL).not.toContain("·");
  });

  it("dawmain_guide serves it alone as the topic metodiky, and the core manual names the topic", async () => {
    let handler: ((args: unknown, ctx?: unknown) => Promise<{ content: Array<{ text: string }> }>) | undefined;
    let description = "";
    let schema: z.ZodType | undefined;
    registerGuide({
      registerTool: (_name: string, config: { description: string; inputSchema: z.ZodType }, h: typeof handler) => {
        handler = h;
        description = config.description;
        schema = config.inputSchema;
      },
    } as never);
    const text = (await handler!(schema!.parse({ topics: ["metodiky"] }))).content[0].text;
    expect(text).toBe(await loadStandalone("metodiky", ROOT));
    expect(text.startsWith("# Guidance of the authorities")).toBe(true);
    expect(text).not.toContain("## The brief");
    // With a source's reference: both, the research section first.
    const both = (await handler!(schema!.parse({ topics: "metodiky, esbirka" }))).content[0].text;
    expect(both.startsWith("## e-Sbírka")).toBe(true);
    expect(both.endsWith(text)).toBe(true);
    expect(description).toContain('topics: ["metodiky"] alone');
    const core = coreManual(await loadSkill(ROOT));
    expect(core).toContain(`- \`metodiky\` — ${STANDALONE.metodiky.label}`);
    expect(core).toContain("`guidance_search` → `guidance_get_document`");
    // The research manual stays under its cap with the new row.
    expect((await loadSkill(ROOT)).length).toBeLessThan(SKILL_MAX_CHARS);
  });

  it("the ChatGPT plugin gets it as a skill of its own, named in the research skill", () => {
    expect(standalonePackage("metodiky", MANUAL)).toEqual({ "SKILL.md": MANUAL });
    expect(referencesIndex()).toContain("the skill `dawmain-metodiky` — guidance of the authorities (guidance_*)");
    expect(() => standalonePackage("metodiky", MANUAL.replace("guidance_search {query}", "dawmain_guide"))).toThrow("dawmain_guide");
    expect(() => standalonePackage("metodiky", MANUAL.replace("name: dawmain-metodiky", "name: jiny"))).toThrow("front matter");
  });

  it("the Claude plugin's skill has the same trigger and sends the model to the server's manual", () => {
    const description = (text: string) => /^description: (.*)$/m.exec(text)?.[1].replace(/ (Needs|Works through) the Dawmain connector.*$/, "");
    expect(description(STUB)).toBe(description(MANUAL));
    expect(STUB).toContain('dawmain_guide {topics: ["metodiky"]}');
    const named = [...STUB.matchAll(/\b((?:dawmain|esbirka|caselaw|sdeu|eurlex|guidance)_[a-z_]+)\b/g)].map((m) => m[1]);
    expect([...new Set(named)].filter((name) => !(name in tools))).toEqual([]);
  });
});

/**
 * plugin/dawmain/skills/dawmain-dohledani/SKILL.md — the short skill for one
 * known thing (a § by number, a decision by its značka), written by hand and
 * shipped in both plugins. Each call it shows must be one the tools accept.
 */
describe("the lookup skill", () => {
  const LOOKUP = readFileSync(path.join(ROOT, "plugin", "dawmain", "skills", "dawmain-dohledani", "SKILL.md"), "utf8");

  it("has its own name, stays short and sends research to dawmain-reserse", () => {
    expect(LOOKUP).toMatch(/^---\nname: dawmain-dohledani\ndescription: .+\n---\n/);
    expect(skillBody(LOOKUP).length).toBeLessThan(3_500);
    expect(LOOKUP).toContain("dawmain-reserse");
    expect(LOOKUP).not.toContain("dawmain_guide");
    expect(LOOKUP).not.toContain("·");
  });

  it("shows only calls the tools accept", () => {
    const calls = [...skillBody(LOOKUP).matchAll(/`([a-z_]+)(?: \{([^}`]*)\})?`/g)].filter((m) => m[1].includes("_") && !/^(?:case_number|doc_type)$/.test(m[1]));
    expect(calls.length).toBeGreaterThan(6);
    for (const [, name, args] of calls) {
      expect(name in tools, name).toBe(true);
      for (const arg of (args ?? "").split(",").map((a) => a.split(":")[0].trim()).filter(Boolean)) expect(tools[name].params.has(arg), `${name}.${arg}`).toBe(true);
    }
    for (const param of ["date", "section"]) expect(tools.esbirka_get_text.params.has(param), param).toBe(true);
    expect(tools.caselaw_get_decision.enums.source).toEqual(expect.arrayContaining(["ns", "nss", "us", "justice"]));
    expect(tools.sdeu_get_document.enums.doc_type).toContain("opinion");
    expect(tools.infosoud_get_case.params.has("court")).toBe(true);
  });
});
