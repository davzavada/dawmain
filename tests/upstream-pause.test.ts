import { afterEach, describe, expect, it, vi } from "vitest";
import { syncOdok } from "@/src/mirror/odok/sync";
import type { Db } from "@/src/mirror/db/client";
import { getOdokVersions } from "@/src/sources/odok";
import { fetchUpstream } from "@/src/sources/shared/http";
import { pausedUntil } from "@/src/sources/shared/pause";
import { canaries, runCanary } from "@/src/mcp/tools/probe";

const SETTING = "nalus.usoud.cz=2027-01-04T03:30:00+01:00";
const MAINTENANCE = "<!doctype html>\n<html><head><title>Plánovaná údržba | Úřad vlády České republiky</title></head></html>";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("UPSTREAM_PAUSED", () => {
  it("ends by itself, holds only the named host, and a bad time is an error", () => {
    expect(pausedUntil("nalus.usoud.cz", Date.parse("2027-01-04T02:29:59Z"), SETTING)).not.toBeNull();
    expect(pausedUntil("nalus.usoud.cz", Date.parse("2027-01-04T02:30:00Z"), SETTING)).toBeNull();
    expect(pausedUntil("rozhodnuti.nsoud.cz", 0, SETTING)).toBeNull();
    expect(pausedUntil("nalus.usoud.cz", 0, "")).toBeNull();
    expect(() => pausedUntil("nalus.usoud.cz", 0, "nalus.usoud.cz=pondělí")).toThrow("not a time");
  });

  it("sends nothing to a paused host, neither from a tool nor from the status check", async () => {
    vi.stubEnv("UPSTREAM_PAUSED", "nalus.usoud.cz=2999-01-01T00:00:00Z");
    const fetched = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetched);
    await expect(fetchUpstream("NALUS", "https://nalus.usoud.cz/Search/Search.aspx")).rejects.toThrow("paused");
    expect((await runCanary(canaries().find((c) => c.id === "nalus")!)).ok).toBe(false);
    expect(fetched).not.toHaveBeenCalled();
    expect((await fetchUpstream("NS", "https://rozhodnuti.nsoud.cz/")).status).toBe(200);
  });
});

describe("ODok in maintenance (HTTP 200 with a web page)", () => {
  it("is said as such by the sync and by the portal reads", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(MAINTENANCE)));
    const db = { query: async () => ({ rows: [{ id: 1, n: 1, count: 1 }], rowCount: 1 }) } as unknown as Db;
    await expect(syncOdok(db)).rejects.toThrow("Plánovaná údržba");
    await expect(getOdokVersions("KORND34KYGTD")).rejects.toMatchObject({ kind: "UPSTREAM_UNREACHABLE" });
  });
});
