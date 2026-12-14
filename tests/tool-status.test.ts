import { describe, expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAllTools } from "@/src/mcp/tools";
import { mcpHandler } from "@/src/mcp/server";
import type { DescriptionStyle } from "@/src/mcp/guide-hint";
import { STATUS_MAX_CHARS, STATUS_PREFIX, TOOL_STATUS, withInvocationStatus } from "@/src/mcp/tool-status";

/**
 * The two lines ChatGPT shows while a tool runs and after it finished. Pinned
 * on the real registrations: a new tool without its lines fails here, and so
 * does a line ChatGPT would refuse for its length.
 */

const INVOKING = "openai/toolInvocation/invoking";
const INVOKED = "openai/toolInvocation/invoked";

function registered(style: DescriptionStyle): Array<{ name: string; meta: Record<string, unknown> | undefined }> {
  const seen: Array<{ name: string; meta: Record<string, unknown> | undefined }> = [];
  const server = {
    registerTool(name: string, config: { _meta?: Record<string, unknown> }) {
      seen.push({ name, meta: config._meta });
    },
  } as unknown as McpServer;
  registerAllTools(server, { zotero: true, style });
  return seen;
}

describe("tool status lines for ChatGPT", () => {
  it("every tool ChatGPT is shown has both, and the list names no tool that is gone", () => {
    const tools = registered("hinted");
    expect(tools.length).toBeGreaterThan(30);
    for (const t of tools) {
      expect(typeof t.meta?.[INVOKING], t.name).toBe("string");
      expect(typeof t.meta?.[INVOKED], t.name).toBe("string");
    }
    // The list covers every registered tool — dawmain_guide too, whether ChatGPT's list still shows it or not.
    expect(Object.keys(TOOL_STATUS).sort()).toEqual(registered("plain").map((t) => t.name).sort());
  });

  it("each line fits ChatGPT's limit and reads as a status", () => {
    for (const [name, [invoking, invoked]] of Object.entries(TOOL_STATUS)) {
      for (const line of [invoking, invoked]) {
        expect((STATUS_PREFIX + line).length, `${name}: ${line}`).toBeLessThanOrEqual(STATUS_MAX_CHARS);
        expect(line.trim(), name).toBe(line);
        expect(line.length, name).toBeGreaterThan(8);
        // No „·“ between pieces of information, here as anywhere in the product.
        expect(line.includes("·"), name).toBe(false);
      }
      expect(invoking.endsWith("…"), `${name}: ${invoking}`).toBe(true);
      expect(/[.…!]$/.test(invoked), `${name}: ${invoked}`).toBe(false);
    }
  });

  it("is sent to ChatGPT only: every other client's tool list carries no _meta", () => {
    for (const t of registered("plain")) expect(t.meta, t.name).toBeUndefined();
  });

  it("keeps what a tool already has in _meta and leaves an unknown tool alone", () => {
    const merged = withInvocationStatus("ns_search", { _meta: { other: 1 } });
    expect(merged._meta).toMatchObject({ other: 1, [INVOKING]: STATUS_PREFIX + TOOL_STATUS.ns_search[0], [INVOKED]: STATUS_PREFIX + TOOL_STATUS.ns_search[1] });
    const unknown: { title: string; _meta?: unknown } = { title: "x" };
    expect(withInvocationStatus("no_such_tool", unknown)).toBe(unknown);
  });
});

/** tools/list as a client with this User-Agent reads it off the wire. */
async function listedTools(userAgent: string): Promise<Array<{ name: string; _meta?: Record<string, unknown> }>> {
  const res = await mcpHandler(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        "user-agent": userAgent,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  const text = await res.text();
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)).result.tools;
}

describe("tool status lines on the wire", () => {
  it("reach ChatGPT in tools/list", async () => {
    const tools = await listedTools("openai-mcp/1.0.0");
    expect(tools.length).toBeGreaterThan(30);
    for (const tool of tools) {
      expect(tool._meta?.[INVOKING], tool.name).toBe(STATUS_PREFIX + TOOL_STATUS[tool.name][0]);
      expect(tool._meta?.[INVOKED], tool.name).toBe(STATUS_PREFIX + TOOL_STATUS[tool.name][1]);
    }
  });

  it("stay out of every other client's tools/list", async () => {
    const tools = await listedTools("Claude-User");
    expect(tools.length).toBeGreaterThan(30);
    for (const tool of tools) expect(tool._meta, tool.name).toBeUndefined();
  });
});
