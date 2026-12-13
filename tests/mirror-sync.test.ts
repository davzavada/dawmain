import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { Db } from "@/src/mirror/db/client";
import { readCursor, writeCursor } from "@/src/mirror/db/store";
import { backfillNss } from "@/src/mirror/crawl/nss";
import { Pacer } from "@/src/mirror/http";
import { daysAgo, nssBackfillDone, SYNC_DAYS } from "@/src/mirror/sync";
import { mapUs, usTextExtras } from "@/src/mirror/map/us";
import { parseNalusDecision } from "@/src/sources/nalus";
import { createMirrorTestDb } from "./helpers/mirror-db";

let pg: PGlite;
let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ pg, db, close } = await createMirrorTestDb());
});
afterAll(async () => {
  await close();
});

describe("sync windows", () => {
  it("counts days back from now; justice looks twice as far (v1-plan: 14 days)", () => {
    expect(daysAgo(7, new Date("2026-10-26T03:30:00Z"))).toBe("2026-10-19");
    expect(daysAgo(1, new Date("2026-03-01T01:00:00Z"))).toBe("2026-02-28");
    expect(SYNC_DAYS).toEqual({ us: 7, ns: 7, nss: 7, justice: 14 });
  });

  it("syncs NSS only once its backfill has finished, also in the months after", async () => {
    const ctx = { db, pacer: new Pacer(0), log: () => undefined };
    expect(await nssBackfillDone(ctx)).toBe(false); // no cursor yet
    await writeCursor(db, "nss", { next: "2008-06" });
    expect(await nssBackfillDone(ctx)).toBe(false);
    // Nothing left to fetch: the backfill says it has finished, and the cursor stays where it was.
    await writeCursor(db, "nss", { next: "2099-01" });
    await backfillNss(ctx, {}, { fetched: 0, changed: 0, failed: 0 });
    expect(await nssBackfillDone(ctx)).toBe(true);
    expect(await readCursor(db, "nss")).toEqual({ next: "2099-01", done: true });
    await pg.query("DELETE FROM mirror.sync_cursor WHERE source = 'nss'");
  });
});

describe("ÚS retry without a stored row", () => {
  it("takes case number and date from the page's registry sign", () => {
    const html = readFileSync(path.join(__dirname, "fixtures", "mirror", "us-gettext-1-1169-26_1.html"), "utf8");
    const record = mapUs({ sz: "1-1169-26_1", caseNumber: "", url: null }, parseNalusDecision(html, "1-1169-26_1"), null, usTextExtras(html));
    expect(record).toMatchObject({ caseNumber: "I. ÚS 1169/26", caseNumbers: ["I. ÚS 1169/26"], decidedOn: "2026-07-07" });
  });
});

describe("NS sync", () => {
  it("asks the court from the first hit of the window on (Domino Start=1), so none is skipped", async () => {
    const { syncSource } = await import("@/src/mirror/sync");
    const { vi } = await import("vitest");
    const page = readFileSync(path.join(__dirname, "fixtures", "ns-search-results.html"), "utf8");
    const starts: string[] = [];
    const documents: string[] = [];
    const logs: string[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (/WebSearch\/[0-9A-F]{32}/i.test(url.pathname)) {
        documents.push(url.pathname.split("/").pop()!);
        return new Response("gone", { status: 404 });
      }
      starts.push(url.searchParams.get("Start") ?? new URLSearchParams(url.search.replace(/^\?[^&]*&?/, "")).get("Start") ?? url.search);
      return new Response(page, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    });
    try {
      const counts = { fetched: 0, changed: 0, failed: 0 };
      await syncSource({ db, pacer: new Pacer(0), log: (line) => void logs.push(line), sleep: async () => undefined }, "ns", { concurrency: 1, now: new Date("2026-12-13T02:30:00Z") }, counts);
      // Domino's Start is 1-based: the window is read from its first hit (the old loop began at Start=2).
      expect(starts[0]).toBe("1");
      expect(logs.join("\n")).toContain("5 rozhodnutí předaných na web");
    } finally {
      fetchMock.mockRestore();
    }
  });
});
