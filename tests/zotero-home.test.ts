// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ZoteroStatus } from "@/src/zotero/web-types";

/**
 * The Zotero card among the home page's Pro sources (ProSources in
 * app/_ui/pro-sources.tsx, with `zotero` only where the deployment can
 * connect Zotero): its one line, the lock, and the way to the /zotero page
 * — nothing to click for a visitor, who never makes the status request.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(window.location.search), usePathname: () => "/" }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) => createElement("a", { href, ...rest }, children),
}));

const store = await import("@/app/_zdroje/store");
const { ProSources } = await import("@/app/_ui/pro-sources");
const { notifyZoteroChanged } = await import("@/app/_zdroje/zotero-status");

const NOT_CONNECTED: ZoteroStatus = { state: "ok", configured: true, pro: true, connection: null, revoked: null, unreadable: null };
const CONNECTED: ZoteroStatus = {
  ...NOT_CONNECTED,
  connection: { username: "jnovakova", userID: 12345, connectedAt: "2026-09-12T10:00:00Z", mode: "read", notes: true, groups: "all" },
};

let status: { code: number; body: unknown } = { code: 200, body: NOT_CONNECTED };
let calls: string[] = [];

function json(body: unknown, code = 200): Response {
  return new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  status = { code: 200, body: NOT_CONNECTED };
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === "/api/zotero/status") return json(status.body, status.code);
      return json({ error: "Nenalezeno." }, 404);
    }),
  );
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  store.setAuth("loading");
  store.registerClerkActions(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
}

const PRO_SUMMARY = {
  state: "ok",
  mode: "on",
  termsAccepted: true,
  libraries: [
    {
      id: "user_jana",
      kind: "user",
      name: "Jana",
      role: "owner",
      pro: true,
      canUpload: true,
      canManageAll: true,
      handle: "osobni",
      logoUrl: null,
      quotaBytes: 104_857_600,
      bytesUsed: 10 * 1024 * 1024,
      counts: { total: 2, ready: 2, review: 0, processing: 0, error: 0, searchable: 2 },
    },
  ],
  maxFileBytes: 104_857_600,
};

/** The cards' lines as the home page hands them over (editable texts). */
const TEXTS = { files: "Nahrané knihy a dokumenty.", zotero: "Vaše knihovna na zotero.org.", ukaz: "Doktrína." };

async function render(auth: "signed_in" | "signed_out" = "signed_in", zotero = true): Promise<void> {
  store.setAuth(auth);
  await act(async () => root.render(createElement(ProSources, { zotero, texts: TEXTS })));
  await settle();
}

/** The Zotero card (a link where it leads somewhere), with whether it shows the lock. */
function group(): (HTMLElement & { locked: boolean }) | null {
  const card = [...host.querySelectorAll<HTMLElement>("a, div")].find(
    (el) => el.className.includes("rounded-xl") && el.querySelector(".font-semibold")?.textContent?.trim() === "Zotero",
  );
  if (!card) return null;
  return Object.assign(card, { locked: card.querySelector('[aria-label="Jen s Pro"]') !== null });
}

function statusCalls(): number {
  return calls.filter((c) => c === "/api/zotero/status").length;
}

describe("the Zotero card on the home page", () => {
  it("shows a visitor the card locked and not clickable, without asking the server", async () => {
    await render("signed_out");
    const g = group()!;
    expect(g).not.toBeNull();
    expect(g.locked).toBe(true);
    expect(g.textContent).toContain("Vaše knihovna");
    expect(statusCalls()).toBe(0);
    expect(g.tagName).toBe("DIV");
    expect(host.querySelector("a, button")).toBeNull();
  });

  it("stays among the cards, locked and leading nowhere, where the deployment cannot connect Zotero", async () => {
    await render("signed_in", false);
    const g = group()!;
    expect(g).not.toBeNull();
    expect(g.locked).toBe(true);
    expect(g.textContent).toContain("Vaše knihovna");
    expect(g.tagName).toBe("DIV");
    expect(statusCalls()).toBe(0);
  });

  it("signed in with Pro: the same line as for visitors, no lock, the card links to /zotero", async () => {
    await render();
    const g = group()!;
    expect(g.locked).toBe(false);
    expect(g.textContent).toContain("Vaše knihovna");
    expect(g.tagName).toBe("A");
    expect(g.getAttribute("href")).toBe("/zotero");
  });

  it("never shows the connected account: that lives on /zotero", async () => {
    status = { code: 200, body: CONNECTED };
    await render();
    const g = group()!;
    expect(g.locked).toBe(false);
    expect(g.textContent).toContain("Vaše knihovna");
    expect(g.textContent).not.toContain("jnovakova");
  });

  it("asks for the status once, and the Vlastní soubory card shows no counts", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === "/api/zotero/status") return json(CONNECTED);
        if (url.startsWith("/api/files/summary")) return json(PRO_SUMMARY);
        return json({ error: "Nenalezeno." }, 404);
      }),
    );
    await render();
    expect(host.textContent).not.toContain("2 dokumenty");
    expect(host.textContent).not.toContain("Spravovat");
    expect(statusCalls()).toBe(1);
  });

  it("without Pro the card is locked, with the same line", async () => {
    status = { code: 200, body: { ...CONNECTED, pro: false } };
    await render();
    const g = group()!;
    expect(g.locked).toBe(true);
    expect(g.textContent).toContain("Vaše knihovna");
  });

  it("only a broken key changes the line; a server error keeps the usual one", async () => {
    const cases: Array<[unknown, number, string]> = [
      [{ ...NOT_CONNECTED, pro: false }, 200, "Vaše knihovna"],
      [{ ...NOT_CONNECTED, revoked: { username: "jnovakova", revokedAt: "2026-09-20T10:00:00Z" } }, 200, "Klíč přestal platit"],
      [{ ...NOT_CONNECTED, unreadable: { username: "jnovakova" } }, 200, "Připojení je potřeba obnovit"],
      [{ error: "Stav připojení Zotera se teď nepodařilo zjistit." }, 503, "Vaše knihovna"],
      [{ state: "signed_out" }, 200, "Vaše knihovna"],
    ];
    for (const [body, code, text] of cases) {
      await act(async () => root.unmount());
      root = createRoot(host);
      status = { code, body };
      await render();
      expect(group()!.textContent).toContain(text);
    }
  });

  it("reloads the status when the Zotero page reports a change", async () => {
    status = { code: 200, body: CONNECTED };
    await render();
    expect(group()!.textContent).toContain("Vaše knihovna");
    status = { code: 200, body: { ...NOT_CONNECTED, revoked: { username: "jnovakova", revokedAt: "2026-09-20T10:00:00Z" } } };
    await act(async () => notifyZoteroChanged());
    await settle();
    expect(group()!.textContent).toContain("Klíč přestal platit");
  });
});
