import { afterEach, describe, expect, it, vi } from "vitest";
import { ClerkBusy } from "@/src/mcp/clerk-budget";

/**
 * When the Clerk budget refuses a check (ClerkBusy), app/api/mcp/route.ts
 * answers 503 with Retry-After: a 401 invalid_token would make the MCP
 * client drop a token that may be valid and send its user through the OAuth
 * login again (the 12/2026 security review).
 */

const verdict = vi.hoisted(() => ({ next: "busy" as "busy" | "rejected" }));

vi.mock("@/src/mcp/auth", async (original) => ({
  ...(await original<typeof import("@/src/mcp/auth")>()),
  authRequired: () => true,
  verifyRequestAuth: async () => {
    if (verdict.next === "busy") throw new ClerkBusy();
    return undefined;
  },
}));

afterEach(() => {
  vi.resetModules();
});

function call(): Request {
  return new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer oat_whatever" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

describe("the MCP route when Clerk may not be asked now", () => {
  it("answers 503 with Retry-After, not 401", async () => {
    verdict.next = "busy";
    const { POST } = await import("@/app/api/mcp/route");
    const response = await POST(call());
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(response.headers.get("www-authenticate")).toBeNull();
    expect((await response.json()).error.code).toBe(-32000);
  });

  it("still answers a token Clerk rejected with 401", async () => {
    verdict.next = "rejected";
    const { POST } = await import("@/app/api/mcp/route");
    const response = await POST(call());
    expect(response.status).toBe(401);
  });
});
