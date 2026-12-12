import { describe, expect, it } from "vitest";
import { SKILL_INSTRUCTIONS, buildInstructions, callsHiddenTool, mcpHandler } from "@/src/mcp/server";
import { GUIDE_TO_HIDE, HIDDEN_FROM_CHATGPT } from "@/src/mcp/guide-hint";
import { carriesOwnSourcesLine, ownSourcesLine, withOwnSources } from "@/src/mcp/tools";

/**
 * ChatGPT reads the manual from the plugin's skill. What the server does for
 * that: its instructions name the skill instead of dawmain_guide, a call of
 * the tool by an old tool list is still answered, and the searches say which
 * own sources the account has.
 */

function post(body: unknown, userAgent: string): Request {
  return new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      "user-agent": userAgent,
    },
    body: JSON.stringify(body),
  });
}

async function rpc(body: unknown, userAgent: string): Promise<{ result?: Record<string, unknown>; error?: unknown }> {
  const text = await (await mcpHandler(post(body, userAgent))).text();
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

describe("the instructions ChatGPT gets", () => {
  it.each([true, false])("name the skill, never dawmain_guide (zotero: %s)", (zotero) => {
    const text = buildInstructions(zotero, "hinted");
    expect(text).not.toMatch(/dawmain_guide/);
    expect(text).toContain("3. MANUAL — the research manual is the dawmain-reserse skill of the Dawmain plugin");
    expect(text).toContain("The last line of a search answer says which this account has");
    expect(text).toContain("call none that no answer named, unless the user asks for their own documents or library.");
  });

  it.each([true, false])("every replaced sentence still occurs in the plain instructions (zotero: %s)", (zotero) => {
    const plain = buildInstructions(zotero);
    for (const [from] of SKILL_INSTRUCTIONS) expect(plain.split(from).length - 1, from.slice(0, 60)).toBe(1);
    expect(buildInstructions(zotero, "plain")).toBe(plain);
    expect(plain).toContain("call dawmain_guide ONCE per legal research");
  });

  it("keep what must hold without the manual in front, as the plain ones do", () => {
    const head = buildInstructions(true, "hinted").slice(0, 2_000);
    expect(head).toContain("ALWAYS — cite only what a tool returned in this conversation");
    expect(head).toContain("JURISDICTION —");
    expect(head).toContain("can skip it.");
    expect(buildInstructions(true, "hinted").slice(0, 4_096)).toContain("OFFICIAL TEXT — the tools read the official databases themselves");
  });

  it("reach ChatGPT on initialize, and only ChatGPT", async () => {
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
    const chatGpt = await rpc(init, "openai-mcp/1.0.0");
    expect(String(chatGpt.result?.instructions)).toContain("the dawmain-reserse skill of the Dawmain plugin");
    const claude = await rpc(init, "Claude-User");
    expect(String(claude.result?.instructions)).toContain("call dawmain_guide ONCE per legal research");
  });
});

describe("dawmain_guide for ChatGPT", () => {
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "dawmain_guide", arguments: {} } };

  it("is in its tool list only until the skill is live (HIDDEN_FROM_CHATGPT)", async () => {
    const tools = (await rpc(list, "openai-mcp/1.0.0")).result?.tools as Array<{ name: string; description: string }>;
    expect(tools.length).toBeGreaterThan(30);
    expect(tools.map((t) => t.name).includes("dawmain_guide")).toBe(!HIDDEN_FROM_CHATGPT.includes("dawmain_guide"));
    expect(tools.find((t) => t.name === "dawmain_guide")?.description ?? "").not.toMatch(/Call it ONCE/);
    const forClaude = (await rpc(list, "Claude-User")).result?.tools as Array<{ name: string }>;
    expect(forClaude.map((t) => t.name)).toContain("dawmain_guide");
  });

  it("still answers a call by a tool list from before", async () => {
    const answer = await rpc(call, "openai-mcp/1.0.0");
    expect(answer.error).toBeUndefined();
    const content = answer.result?.content as Array<{ text: string }>;
    expect(answer.result?.isError).toBeFalsy();
    expect(content[0].text).toContain("# Rešerše přes Dawmain");
  });

  it("a call is told from everything else by its body", () => {
    expect(callsHiddenTool(JSON.stringify(call), GUIDE_TO_HIDE)).toBe(true);
    expect(callsHiddenTool(JSON.stringify([list, call]), GUIDE_TO_HIDE)).toBe(true);
    expect(callsHiddenTool(JSON.stringify(list), GUIDE_TO_HIDE)).toBe(false);
    expect(callsHiddenTool(JSON.stringify({ ...call, params: { name: "ns_search", arguments: { query: "dawmain_guide" } } }), GUIDE_TO_HIDE)).toBe(false);
    expect(callsHiddenTool("not json", GUIDE_TO_HIDE)).toBe(false);
    expect(callsHiddenTool("", GUIDE_TO_HIDE)).toBe(false);
    expect(callsHiddenTool("null", GUIDE_TO_HIDE)).toBe(false);
    expect(callsHiddenTool(JSON.stringify(call), [])).toBe(false);
  });
});

describe("the own-sources line of a search answer", () => {
  it("names what the account has, with the tool that searches it", () => {
    expect(ownSourcesLine([])).toBe(
      "[Own sources on this account: Vlastní soubory (files_search), Zotero (zotero_search), doktrína — UKAŽ (doctrine_search) — search them too, in your next turn.]",
    );
    expect(ownSourcesLine(["zotero", "ukaz"])).toBe("[Own sources on this account: Vlastní soubory (files_search) — search it too, in your next turn.]");
    expect(ownSourcesLine(["files"])).toContain("Zotero (zotero_search), doktrína — UKAŽ (doctrine_search)");
  });

  it("is absent for an account that has none", () => {
    expect(ownSourcesLine(["files", "zotero", "ukaz"])).toBeNull();
  });

  it("closes the searches of the official Czech and EU sources, and nothing else", () => {
    for (const name of ["caselaw_search", "ns_search", "nss_search", "us_search", "justice_search", "sdeu_search", "esbirka_search", "eurlex_search", "psp_search"]) {
      expect(carriesOwnSourcesLine(name), name).toBe(true);
    }
    for (const name of ["files_search", "zotero_search", "doctrine_search", "sk_predpis_search", "sk_judikatura_search", "caselaw_get_decision", "esbirka_get_text", "dawmain_ping"]) {
      expect(carriesOwnSourcesLine(name), name).toBe(false);
    }
  });

  it("is the last text of the answer, and leaves an error or an account without own sources alone", async () => {
    const answer = { content: [{ type: "text", text: "3 hits" }] };
    const line = ownSourcesLine(["zotero", "ukaz"]);
    expect(await withOwnSources(answer, Promise.resolve(line))).toEqual({ content: [{ type: "text", text: "3 hits" }, { type: "text", text: line }] });
    expect(await withOwnSources(answer, Promise.resolve(null))).toBe(answer);
    expect(await withOwnSources(answer, null)).toBe(answer);
    const failed = { isError: true, content: [{ type: "text", text: "down" }] };
    expect(await withOwnSources(failed, Promise.resolve(line))).toBe(failed);
  });
});
