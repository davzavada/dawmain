import { describe, expect, it } from "vitest";
import { GUIDE_TO_HIDE, HIDDEN_FROM_CHATGPT, MODEL_INSTRUCTIONS, isSearchTool, withoutProbeHints, plainDescription, readsOfficialSource, withOfficialNote, type DescriptionStyle } from "@/src/mcp/guide-hint";
import { isChatGpt } from "@/src/mcp/server";
import { registerAllTools, withoutProbeHintsIn } from "@/src/mcp/tools";
import { registerGuide } from "@/src/mcp/tools/guide";
import type { McpServer } from "@modelcontextprotocol/server";

/**
 * ChatGPT reads its manual from the plugin's skill: dawmain_guide is not in
 * its tool list and no description sends it there. What its descriptions add
 * instead is that a tool reads the official database itself. Pinned on the
 * real registrations.
 */

function registered(zotero: boolean, style: DescriptionStyle = "hinted"): Array<{ name: string; description: string }> {
  const seen: Array<{ name: string; description: string }> = [];
  const server = {
    registerTool(name: string, config: { description?: string }) {
      seen.push({ name, description: config.description ?? "" });
    },
  } as unknown as McpServer;
  registerAllTools(server, { zotero, style });
  return seen;
}

/** dawmain_guide's description as its file writes it (ChatGPT's list does not carry it). */
function guideSource(): string {
  let description = "";
  registerGuide({
    registerTool(_name: string, config: { description?: string }) {
      description = config.description ?? "";
    },
  } as unknown as McpServer);
  return description;
}

const NOTE = "so it needs no second check through web search.";

describe("ChatGPT's tool list", () => {
  it("points no tool at dawmain_guide; the tool itself leaves the list once the skill is live", () => {
    const hinted = registered(true);
    const plain = registered(true, "plain");
    // Two steps (HIDDEN_FROM_CHATGPT in src/mcp/guide-hint.ts): listed until plugin 1.2.0 is live, then hidden.
    expect(GUIDE_TO_HIDE).toEqual(["dawmain_probe_sources", "dawmain_guide"]);
    expect(HIDDEN_FROM_CHATGPT).toContain("dawmain_probe_sources");
    for (const name of HIDDEN_FROM_CHATGPT) expect(GUIDE_TO_HIDE).toContain(name);
    expect(hinted.map((t) => t.name)).toEqual(plain.map((t) => t.name).filter((name) => !HIDDEN_FROM_CHATGPT.includes(name)));
    expect(plain.map((t) => t.name)).toContain("dawmain_guide");
    for (const t of hinted.filter((t) => t.name !== "dawmain_guide")) expect(t.description, t.name).not.toMatch(/dawmain_guide/);
    // While it is listed, its description no longer asks to be called at the start of every research.
    const guide = hinted.find((t) => t.name === "dawmain_guide");
    if (guide) {
      expect(guide.description).toBe(plainDescription(guideSource()));
      expect(guide.description).not.toMatch(/Call it ONCE/);
    }
  });

  it("says of every tool that reads an official database that it does, and of no other", () => {
    const tools = registered(true);
    const official = tools.filter((t) => readsOfficialSource(t.name));
    expect(official.length).toBeGreaterThan(25);
    for (const t of official) expect(t.description.endsWith(NOTE), t.name).toBe(true);
    const others = tools.filter((t) => !readsOfficialSource(t.name) && t.name !== "dawmain_guide");
    expect(others.map((t) => t.name).sort()).toEqual(
      ["dawmain_ping", "doctrine_get_record", "doctrine_search", "files_get_document", "files_list", "files_search", "zotero_cite", "zotero_get_item", "zotero_get_text", "zotero_list", "zotero_save", "zotero_search"].sort(),
    );
    for (const t of others) expect(t.description.includes(NOTE), t.name).toBe(false);
  });

  it("the note is added once and leaves other tools and descriptions alone", () => {
    const once = withOfficialNote("ns_search", { description: "Search NS." });
    expect(once.description.endsWith(NOTE)).toBe(true);
    expect(withOfficialNote("ns_search", once)).toBe(once);
    const own = { description: "Search the user's documents." };
    expect(withOfficialNote("files_search", own)).toBe(own);
    const noText = {};
    expect(withOfficialNote("ns_search", noText)).toBe(noText);
  });

  it("search tools are told apart by their name", () => {
    expect(isSearchTool("caselaw_search")).toBe(true);
    expect(isSearchTool("caselaw_get_decision")).toBe(false);
  });
});

/**
 * Every other client (Claude) gets descriptions without instructions about
 * model behaviour or which tool to call first — a Claude connector directory
 * requirement. The guidance stays in the server instructions.
 */
describe("plain descriptions", () => {
  const BANNED = /web search|without asking|never ask the user|Call it ONCE|in the same turn as your first/i;

  it("carry no model instructions, while the hinted ones keep them", () => {
    const plain = registered(true, "plain");
    expect(plain.length).toBeGreaterThan(30);
    for (const t of plain) expect(BANNED.test(t.description), `${t.name}: ${t.description.match(BANNED)?.[0]}`).toBe(false);
    const hinted = registered(true, "hinted");
    expect(hinted.some((t) => BANNED.test(t.description))).toBe(true);
  });

  it("every replaced sentence still occurs in the sources", () => {
    const all = [...registered(true, "hinted").map((t) => t.description), guideSource()].join("\n");
    for (const [from] of MODEL_INSTRUCTIONS) expect(all.includes(from), from.slice(0, 60)).toBe(true);
  });

  it("only the instructions change: plain = hinted without the note, minus those sentences", () => {
    const plain = new Map(registered(true, "plain").map((t) => [t.name, t.description]));
    for (const t of registered(true, "hinted").filter((t) => t.name !== "dawmain_guide")) {
      const source = t.description.endsWith(NOTE) ? t.description.slice(0, t.description.lastIndexOf(" The text comes from the official database itself")) : t.description;
      expect(plain.get(t.name), t.name).toBe(plainDescription(source));
    }
    expect(plain.get("dawmain_guide")).toBe(plainDescription(guideSource()));
  });

  it("ChatGPT is told apart by its User-Agent", () => {
    const req = (ua?: string) => new Request("http://x/api/mcp", { headers: ua ? { "user-agent": ua } : {} });
    expect(isChatGpt(req("openai-mcp/1.0.0"))).toBe(true);
    expect(isChatGpt(req("Mozilla/5.0 ChatGPT-User/1.0"))).toBe(true);
    expect(isChatGpt(req("Claude-User"))).toBe(false);
    expect(isChatGpt(req("node"))).toBe(false);
    expect(isChatGpt(req())).toBe(false);
  });
});

describe("withoutProbeHints (ChatGPT has no dawmain_probe_sources)", () => {
  it("takes the advice out and keeps the rest", () => {
    const cases: [string, string][] = [
      ["Try again in a minute; if it persists, run dawmain_probe_sources (canary 'nss').", "Try again in a minute."],
      ["The API changed shape — run dawmain_probe_sources; retrying will not help.", "The API changed shape; retrying will not help."],
      ["The layout may have changed — run dawmain_probe_sources with include_raw.", "The layout may have changed."],
      ["Run dawmain_probe_sources.", ""],
      ["The API has probably changed — run dawmain_probe_sources and check the case by hand on infosoud.gov.cz.", "The API has probably changed — check the case by hand on infosoud.gov.cz."],
      ["Try again in a minute; dawmain_probe_sources (canary psp) tells whether the site is up.", "Try again in a minute."],
      ["The search form changed. Run dawmain_probe_sources with discover:true and update the field mapping in src/sources/nss.ts; date-range search may still work.", "The search form changed. Date-range search may still work."],
      ["psp.cz may have changed tisky.sqw — run dawmain_probe_sources {discover: true} and compare the form with src/sources/psp.ts.", "psp.cz may have changed tisky.sqw."],
    ];
    for (const [text, expected] of cases) expect(withoutProbeHints(text)).toBe(expected);
  });

  it("leaves other lines and other results alone", () => {
    const text = "Failed.\n\nTry again; if it persists, run dawmain_probe_sources.\n  - kept   as is";
    expect(withoutProbeHints(text)).toBe("Failed.\n\nTry again.\n  - kept   as is");
    const untouched = { content: [{ type: "text", text: "no advice here  " }] };
    expect(withoutProbeHintsIn(untouched)).toBe(untouched);
    expect(withoutProbeHintsIn({ isError: true, content: [{ type: "text", text: "Failed.\n\nRun dawmain_probe_sources." }] })).toEqual({ isError: true, content: [{ type: "text", text: "Failed." }] });
  });
});
