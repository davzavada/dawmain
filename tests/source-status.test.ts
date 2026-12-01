import { afterEach, describe, expect, it, vi } from "vitest";
import { allDatabaseStatuses, DATABASES } from "@/src/mcp/status";
import { revalidate } from "@/app/api/status/route";

/**
 * GET /api/status (app/api/status/route.ts): every listed database, one
 * canary each, regenerated at most every 14 minutes. Red only when the source
 * answered wrong; a request that died is "neověřeno" (ok: null).
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("allDatabaseStatuses", () => {
  it("answers every listed database in order: green, red on HTTP error, unknown when the request dies", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes("nssoud.cz")) return new Response("down", { status: 503 });
        if (url.includes("usoud.cz")) throw new TypeError("fetch failed");
        // A body carrying every canary's marker.
        return new Response(
          'Výsledky lblRegistrySign "rok" totalHits "nazev" results "totalResultsLocal" __RequestVerificationToken historie.sqw tiskt.sqw "numFound" "legMaterialList" "rozhodnutieList"',
        );
      }),
    );
    const statuses = await allDatabaseStatuses();
    expect(statuses.map((s) => s.id)).toEqual(DATABASES.map((d) => d.canaryId));
    const by = Object.fromEntries(statuses.map((s) => [s.id, s]));
    expect(by.ns).toMatchObject({ ok: true, via: "kontrola" });
    expect(by.nss).toMatchObject({ ok: false, detail: "HTTP 503" });
    expect(by.nalus).toMatchObject({ ok: null, at: null, via: null });
  });

  it("lights a row read from two sites by both: green when both answer, red naming the one that failed, unverified when one was not observed", async () => {
    const good = '"rozhodnutieList" "numFound": 54284';
    const light = async (ustavny: () => Response) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => (String(input).includes("ustavnysud.sk") ? ustavny() : new Response(good))),
      );
      return (await allDatabaseStatuses()).find((status) => status.id === "slovlex-sudy");
    };
    expect(DATABASES.find((db) => db.canaryId === "slovlex-sudy")?.alsoCanaryIds).toEqual(["ussr"]);
    expect(DATABASES.some((db) => db.canaryId === "ussr")).toBe(false);
    expect(await light(() => new Response(good))).toMatchObject({ ok: true, via: "kontrola" });
    expect(await light(() => new Response("down", { status: 500 }))).toMatchObject({ ok: false, detail: "ussr: HTTP 500" });
    expect(await light(() => new Response('{"numFound":0}'))).toMatchObject({ ok: false, detail: "ussr: neočekávaná odpověď" });
    expect(
      await light(() => {
        throw new TypeError("fetch failed");
      }),
    ).toMatchObject({ ok: null, at: null, via: null });
  });

  it("is regenerated at most every 14 minutes (the daytime timer pings every 15)", () => {
    expect(revalidate).toBe(840);
  });
});
