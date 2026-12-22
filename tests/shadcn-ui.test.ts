// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The parts of the site's frame and home page (app/_ui) that depend on who is
 * looking: the account control in the header, the note above the setup
 * guide and the Pro cards of the home page — each for a deployment without
 * Clerk, a visitor, the moment before Clerk loads and a signed-in account —
 * and the demo's switch between its conversations.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
/** One function for every render, as Clerk gives it: the menu's effect depends on it. */
const getToken = async () => "token";
vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({ getToken }),
  useUser: () => ({
    isLoaded: true,
    user: { id: "user_jana", fullName: "Jana Nováková", username: null, imageUrl: "", primaryEmailAddress: { emailAddress: "jana@example.cz" }, publicMetadata: {} },
  }),
}));

const store = await import("@/app/_zdroje/store");
const { AccountControl } = await import("@/app/_ui/account");
const { AccountNote } = await import("@/app/_ui/account-note");
const { ProSources } = await import("@/app/_ui/pro-sources");
const { Demo } = await import("@/app/_ui/demo");

const library = (pro: boolean) => ({
  id: "user_jana",
  kind: "user",
  name: "Jana",
  role: "owner",
  pro,
  canUpload: pro,
  canManageAll: pro,
  handle: "osobni",
  logoUrl: null,
  quotaBytes: 104_857_600,
  bytesUsed: pro ? 1024 : null,
  counts: pro ? { total: 2, ready: 2, review: 0, processing: 0, error: 0, searchable: 2 } : null,
});
const summary = (pro: boolean, ukaz = false) => ({ state: "ok", mode: "on", termsAccepted: true, libraries: [library(pro)], ukaz, maxFileBytes: 104_857_600 });
const ZOTERO_OK = { state: "ok", configured: true, pro: true, connection: null, revoked: null, unreadable: null };

let answers: Record<string, unknown> = {};
let calls: string[] = [];
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  answers = {};
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?.*$/, "");
      calls.push(url);
      const body = answers[url];
      return new Response(JSON.stringify(body ?? { error: "Nenalezeno." }), { status: body ? 200 : 404, headers: { "content-type": "application/json" } });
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

async function render(auth: "none" | "loading" | "signed_out" | "signed_in", node: ReactNode): Promise<void> {
  store.setAuth(auth);
  await act(async () => root.render(node));
  await settle();
}

const TEXTS = { files: "Vaše soubory.", zotero: "Vaše knihovna.", ukaz: "Doktrína." };
const card = (title: string) => [...host.querySelectorAll<HTMLElement>("a, div")].find((el) => el.className.includes("rounded-xl") && el.textContent?.includes(title));

describe("the account control", () => {
  it("is absent without Clerk", async () => {
    await render("none", createElement(AccountControl, { zotero: true }));
    expect(host.innerHTML).toBe("");
  });

  it("offers the sign-in to a visitor", async () => {
    const signIn = vi.fn();
    store.registerClerkActions({ signIn, signUp: vi.fn(), manageAccount: vi.fn(), signOut: vi.fn() });
    await render("signed_out", createElement(AccountControl, { zotero: true }));
    const button = host.querySelector("button")!;
    expect(button.textContent).toBe("Přihlásit se");
    await act(async () => button.click());
    expect(signIn).toHaveBeenCalledOnce();
  });

  it("draws both variants until Clerk loads, for the sign-in hint to choose from", async () => {
    await render("loading", createElement(AccountControl, { zotero: true }));
    expect(host.querySelector("button.hint-out")?.textContent).toBe("Přihlásit se");
    expect(host.querySelector(".hint-in.hint-avatar")).not.toBeNull();
  });

  it("shows the avatar with the initials, and the crown with Pro", async () => {
    answers["/api/files/summary"] = summary(true);
    await render("signed_in", createElement(AccountControl, { zotero: true }));
    const trigger = host.querySelector("button")!;
    expect(trigger.getAttribute("aria-label")).toBe("Účet (Pro)");
    expect(trigger.textContent).toBe("JN");
  });

  /** The open menu's items (Radix draws the menu in a portal, outside the host). */
  async function menuItems(zotero: boolean): Promise<HTMLElement[]> {
    await render("signed_in", createElement(AccountControl, { zotero }));
    await act(async () => host.querySelector("button")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    return [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  }

  it("the menu leads to Vlastní soubory and Zotero, before Spravovat účet, as links", async () => {
    const items = await menuItems(true);
    expect(items.slice(0, 3).map((e) => e.textContent?.trim())).toEqual(["Vlastní soubory", "Zotero", "Spravovat účet"]);
    expect(items[0].getAttribute("href")).toBe("/soubory");
    expect(items[1].getAttribute("href")).toBe("/zotero");
  });

  it("the menu offers no Zotero item where the deployment cannot connect one", async () => {
    const labels = (await menuItems(false)).map((e) => e.textContent?.trim());
    expect(labels).toContain("Spravovat účet");
    expect(labels).not.toContain("Zotero");
  });
});

describe("the note above the setup guide", () => {
  it("asks a visitor to register and greets a signed-in account", async () => {
    const signUp = vi.fn();
    store.registerClerkActions({ signIn: vi.fn(), signUp, manageAccount: vi.fn(), signOut: vi.fn() });
    await render("signed_out", createElement(AccountNote));
    await act(async () => host.querySelector("button")!.click());
    expect(signUp).toHaveBeenCalledOnce();

    await render("signed_in", createElement(AccountNote));
    expect(host.textContent).toContain("Účet máte, přihlášeni jako Jana Nováková.");
  });

  it("is absent without Clerk", async () => {
    await render("none", createElement(AccountNote));
    expect(host.innerHTML).toBe("");
  });
});

describe("the Pro cards", () => {
  it("are locked and lead nowhere for a visitor, who never asks for the Zotero status", async () => {
    await render("signed_out", createElement(ProSources, { zotero: true, texts: TEXTS }));
    expect(host.querySelectorAll("a")).toHaveLength(0);
    expect(host.querySelectorAll('[aria-label="Jen s Pro"]')).toHaveLength(2);
    expect(calls).not.toContain("/api/zotero/status");
  });

  it("lead to their pages for an account with Pro, without locks", async () => {
    answers["/api/files/summary"] = summary(true);
    answers["/api/zotero/status"] = ZOTERO_OK;
    await render("signed_in", createElement(ProSources, { zotero: true, texts: TEXTS }));
    expect(card("Vlastní soubory")?.getAttribute("href")).toBe("/soubory");
    expect(card("Zotero")?.getAttribute("href")).toBe("/zotero");
    expect(host.querySelectorAll('[aria-label="Jen s Pro"]')).toHaveLength(0);
    expect(host.textContent).not.toContain("UKAŽ");
  });

  it("keep the lock for an account without Pro", async () => {
    answers["/api/files/summary"] = summary(false);
    answers["/api/zotero/status"] = { ...ZOTERO_OK, pro: false };
    await render("signed_in", createElement(ProSources, { zotero: true, texts: TEXTS }));
    expect(card("Vlastní soubory")?.getAttribute("href")).toBe("/soubory");
    expect(host.querySelectorAll('[aria-label="Jen s Pro"]')).toHaveLength(2);
  });

  it("keep Zotero locked and unlinked where the deployment cannot connect it", async () => {
    answers["/api/files/summary"] = summary(true);
    await render("signed_in", createElement(ProSources, { zotero: false, texts: TEXTS }));
    expect(card("Zotero")?.tagName).toBe("DIV");
    expect(calls).not.toContain("/api/zotero/status");
  });

  it("list UKAŽ only for an account it is switched on for", async () => {
    answers["/api/files/summary"] = summary(true, true);
    answers["/api/zotero/status"] = ZOTERO_OK;
    await render("signed_in", createElement(ProSources, { zotero: true, texts: TEXTS }));
    expect(card("UKAŽ")?.getAttribute("target")).toBe("_blank");
  });
});

describe("the demo", () => {
  it("switches between its conversations", async () => {
    await act(async () => root.render(createElement(Demo)));
    expect(host.textContent).toContain("Odpovídá majitel psa za škodu");
    const tab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "Právo EU")!;
    await act(async () => tab.click());
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(host.textContent).toContain("čl. 17 GDPR");
    expect(host.querySelector('a[href*="docid=323684"]')).not.toBeNull();
  });
});
