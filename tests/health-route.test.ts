import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/src/files/db/client", () => ({ withScope: vi.fn(async () => ({ rows: [{ "?column?": 1 }] })) }));
vi.mock("@/src/sources/mirror", () => ({ mirrorConfigured: vi.fn(() => true), mirrorApiStatus: vi.fn() }));

import { withScope } from "@/src/files/db/client";
import { mirrorApiStatus, mirrorConfigured } from "@/src/sources/mirror";
import { GET } from "@/app/api/status/health/route";
import { GUIDANCE_MAX_AGE_HOURS, SYNC_MAX_AGE_HOURS, checkHealth, resetHealthCache } from "@/src/mcp/health";

/**
 * GET /api/status/health — what an uptime monitor asks. The nightly mirror
 * sync failed and nobody knew (pre-release audit, 11/2026): /api/status only
 * reports the courts' own sites.
 */

const NOW = Date.parse("2026-11-25T10:00:00Z");
const run = (hoursAgo: number, error: string | null = null) => ({ mode: "daily", finishedAt: new Date(NOW - hoursAgo * 3_600_000).toISOString(), error });
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const status = (sources: Array<{ source: string; lastRun: unknown; lastSync?: unknown }>) => ({ asOf: new Date(NOW).toISOString(), sources });

beforeEach(() => {
  // The route asks the clock itself: the runs above are "last night" only at NOW.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  resetHealthCache();
  vi.mocked(withScope).mockResolvedValue({ rows: [] } as never);
  vi.mocked(mirrorConfigured).mockReturnValue(true);
  vi.mocked(mirrorApiStatus).mockResolvedValue(status([{ source: "ns", lastRun: run(7) }, { source: "nss", lastRun: run(7) }]) as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("GET /api/status/health", () => {
  it("is 200 with ok: true when the database answers and every court synced last night without an error", async () => {
    const health = await checkHealth(NOW);
    expect(health).toMatchObject({ ok: true, database: "ok", mirror: "ok", failing: [] });
    expect(health.sync.ns).toEqual({ ageHours: 7, failed: false, stale: false });
    expect((await GET()).status).toBe(200);
  });

  it("is 503 naming the court not copied whole for two nights — one refused night is reported, not failing — and no error text", async () => {
    vi.mocked(mirrorApiStatus).mockResolvedValue(
      status([
        { source: "ns", lastRun: run(7) },
        // Refused last night, whole the night before; the reindex after it was fine and must not hide it.
        { source: "nss", lastRun: run(7), lastSync: { finishedAt: ago(7), error: "HTTP 403 from court", completeAt: ago(31) } },
        // Refused for days: every reindex since is fine.
        { source: "us", lastRun: run(7), lastSync: { finishedAt: ago(7), error: "HTTP 403 from court", completeAt: ago(SYNC_MAX_AGE_HOURS + 12) } },
        { source: "justice", lastRun: null },
      ]) as never,
    );
    const health = await checkHealth(NOW);
    expect(health.ok).toBe(false);
    expect(health.failing).toEqual(["sync:us", "sync:justice"]);
    expect(health.sync.nss).toEqual({ ageHours: 31, failed: true, stale: false });
    expect(health.sync.us).toMatchObject({ failed: true, stale: true });
    expect(JSON.stringify(health)).not.toContain("403");
    const response = await GET();
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("watches e-Sbírka, the tisky and ODok the same way; a mirror that does not report them is not failing for it", async () => {
    vi.mocked(mirrorApiStatus).mockResolvedValue({
      ...status([{ source: "ns", lastRun: run(7) }]),
      esbirka: { lastRun: { finishedAt: ago(4), error: null }, completeAt: ago(4) },
      psp: { lastRun: { finishedAt: ago(5), error: "psp.cz: fetch failed" }, completeAt: ago(29) },
      odok: { lastRun: { finishedAt: ago(9), error: "HTTP 500" }, completeAt: ago(SYNC_MAX_AGE_HOURS + 1) },
    } as never);
    const health = await checkHealth(NOW);
    expect(health.sync.esbirka).toEqual({ ageHours: 4, failed: false, stale: false });
    expect(health.sync.psp).toEqual({ ageHours: 29, failed: true, stale: false });
    expect(health.failing).toEqual(["sync:odok"]);
    vi.mocked(mirrorApiStatus).mockResolvedValue({ ...status([]), psp: { lastRun: null } } as never);
    expect(await checkHealth(NOW)).toMatchObject({ ok: true, sync: {} });
  });

  it("names the guidance source whose weekly reading failed or was missed; a few unread files are not a failure", async () => {
    const courts = [{ source: "ns", lastRun: run(7) }];
    const weekly = (hoursAgo: number, over: Record<string, unknown> = {}) => ({ finishedAt: new Date(NOW - hoursAgo * 3_600_000).toISOString(), docs: 560, changed: 3, failed: 0, complete: true, error: null, ...over });
    vi.mocked(mirrorApiStatus).mockResolvedValue({
      ...status(courts),
      guidance: [
        { source: "edpb", docs: 560, lastRun: weekly(78, { failed: 2 }) },
        { source: "uoou", docs: 57, lastRun: weekly(78, { error: "ÚOOÚ: the sitemap lists no pages — the site changed" }) },
        { source: "euipo", docs: 4, lastRun: weekly(GUIDANCE_MAX_AGE_HOURS + 30) },
        { source: "nukib", docs: 148, lastRun: null },
        { source: "nbu_sk", docs: 102, lastRun: weekly(78) },
      ],
    } as never);
    const health = await checkHealth(NOW);
    expect(health.failing).toEqual(["guidance:uoou", "guidance:euipo", "guidance:nukib"]);
    expect(health.guidance.edpb).toEqual({ ageHours: 78, failed: false, stale: false });
    expect(health.guidance.uoou).toEqual({ ageHours: 78, failed: true, stale: false });
    expect(health.guidance.euipo.stale).toBe(true);
    expect(health.guidance.nukib).toEqual({ ageHours: null, failed: false, stale: true });
    expect(JSON.stringify(health)).not.toContain("sitemap");
    expect((await GET()).status).toBe(503);
    // A mirror that does not report the guidance runs yet (an older API) is not failing for it.
    vi.mocked(mirrorApiStatus).mockResolvedValue(status(courts) as never);
    expect(await checkHealth(NOW)).toMatchObject({ ok: true, guidance: {}, failing: [] });
  });

  it("names the database and the mirror when they do not answer; a deployment without a mirror is not failing", async () => {
    vi.mocked(withScope).mockRejectedValue(new Error("ECONNREFUSED 10.10.10.2:5432"));
    vi.mocked(mirrorApiStatus).mockRejectedValue(new Error("timeout"));
    const down = await checkHealth(NOW);
    expect(down).toMatchObject({ ok: false, database: "down", mirror: "down", failing: ["database", "mirror"] });
    expect(JSON.stringify(down)).not.toContain("10.10.10.2");
    vi.mocked(withScope).mockResolvedValue({ rows: [] } as never);
    vi.mocked(mirrorConfigured).mockReturnValue(false);
    expect(await checkHealth(NOW)).toMatchObject({ ok: true, mirror: "off", sync: {} });
  });

  it("one real check a minute: polling it does not query the database each time", async () => {
    await GET();
    await GET();
    await GET();
    expect(withScope).toHaveBeenCalledTimes(1);
  });
});
