import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/server";

/**
 * Every tool call runs with its account on record (textOnly in
 * src/mcp/tools/index.ts), so a tool outside the mirror routing that still
 * reads the mirror — caselaw_citations — counts against the account's
 * MIRROR_ACCOUNT_SLOTS like caselaw_search does (the 12/2026 security
 * review: 30 parallel caselaw_citations calls opened 30 mirror requests).
 */

type Handler = (...args: unknown[]) => Promise<Record<string, unknown>>;
type Register = (name: string, config: unknown, handler: Handler) => void;

const state = vi.hoisted(() => ({ started: 0, answers: [] as Array<(response: Response) => void> }));
vi.mock("@/src/admin/server", () => ({ requireAdmin: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
// A stand-in for caselaw_citations that sends twelve requests to the mirror at once.
vi.mock("@/src/mcp/tools/citations", () => ({
  registerCitations: (server: { registerTool: Register }) =>
    server.registerTool("caselaw_citations", { description: "x", inputSchema: {} }, async () => {
      const { mirrorApiStatus } = await import("@/src/sources/mirror");
      const requests = Array.from({ length: 12 }, () => mirrorApiStatus().catch(() => null));
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      state.started = state.answers.length;
      for (const answer of state.answers) answer(new Response("{}", { headers: { "content-type": "application/json" } }));
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      for (const answer of state.answers) answer(new Response("{}", { headers: { "content-type": "application/json" } }));
      await Promise.all(requests);
      return { content: [{ type: "text", text: "ok" }] };
    }),
}));

const answers = state.answers;
const { registerAllTools } = await import("@/src/mcp/tools");
const { MIRROR_ACCOUNT_SLOTS, resetMirrorBreaker } = await import("@/src/sources/mirror");

const tools = new Map<string, Handler>();
registerAllTools({ registerTool: (name: string, _config: unknown, handler: Handler) => void tools.set(name, handler) } as unknown as McpServer, {
  zotero: false,
});
const ctxOf = (userId: string) => ({ http: { authInfo: { token: "t", clientId: "client_1", scopes: [], extra: { userId } } } });

beforeEach(() => {
  vi.stubEnv("MIRROR_API_URL", "https://mirror.test/");
  vi.stubEnv("MIRROR_API_TOKEN", "t0ken");
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => answers.push(resolve))));
  delete process.env.FILES_DATABASE_URL;
  resetMirrorBreaker();
  answers.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("mirror slots for every tool", () => {
  it("caps caselaw_citations' requests to the mirror at the account's slots", async () => {
    const result = await tools.get("caselaw_citations")!({}, ctxOf("user_citer1"));
    expect(JSON.stringify(result)).toContain("ok");
    expect(state.started).toBe(MIRROR_ACCOUNT_SLOTS);
  });
});
