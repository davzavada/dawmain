import { describe, expect, it, vi } from "vitest";
import { Pacer, RETRY_AFTER_DEFAULT_MS, RETRY_AFTER_MAX_MS, SourceStopped, pacedFetch, retryAfterMs } from "@/src/mirror/http";
import { newUsPacer } from "@/src/mirror/crawl/us";

describe("Pacer", () => {
  it("spaces request starts by the interval, also for concurrent callers", async () => {
    const pacer = new Pacer(40);
    const starts: number[] = [];
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 5 }, async () => {
      await pacer.wait();
      starts.push(Date.now() - t0);
    }));
    // Timers fire late under load, never early: only the lower bound is firm.
    starts.sort((a, b) => a - b);
    expect(starts.at(-1)!).toBeGreaterThanOrEqual(4 * 40 - 5);
  });

  it("refuses a rate outside (0, 10] requests per second", () => {
    expect(() => newUsPacer(0)).toThrow();
    expect(() => newUsPacer(20)).toThrow();
    expect(newUsPacer(4)).toBeInstanceOf(Pacer);
  });
});

describe("retryAfterMs", () => {
  it("reads delta-seconds and HTTP dates, bounded by the maximum", () => {
    const now = Date.parse("2026-11-21T10:00:00Z");
    expect(retryAfterMs("7")).toBe(7_000);
    expect(retryAfterMs("0")).toBe(0);
    expect(retryAfterMs("Sat, 21 Nov 2026 10:00:30 GMT", now)).toBe(30_000);
    expect(retryAfterMs("Sat, 21 Nov 2026 09:00:00 GMT", now)).toBe(0);
    expect(retryAfterMs("86400")).toBe(RETRY_AFTER_MAX_MS);
  });

  it("falls back to the default when the header is absent or unreadable", () => {
    expect(retryAfterMs(null)).toBe(RETRY_AFTER_DEFAULT_MS);
    expect(retryAfterMs("soon")).toBe(RETRY_AFTER_DEFAULT_MS);
  });
});

describe("pacedFetch", () => {
  const answer = (status: number, headers: Record<string, string> = {}) => new Response(status === 200 ? "ok" : "", { status, headers });
  const withFetch = async (answers: Response[], run: (calls: () => number) => Promise<void>) => {
    let calls = 0;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => answers[calls++]);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await run(() => calls);
    } finally {
      spy.mockRestore();
      vi.restoreAllMocks();
    }
  };

  it("waits what a 429 asks and sends the request once more", async () => {
    await withFetch([answer(429, { "retry-after": "0" }), answer(200)], async (calls) => {
      const response = await pacedFetch("test", new Pacer(1), "https://example.test/a");
      expect(response.status).toBe(200);
      expect(calls()).toBe(2);
    });
  });

  it("stops the source on a second 429", async () => {
    await withFetch([answer(429, { "retry-after": "0" }), answer(429, { "retry-after": "0" })], async (calls) => {
      await expect(pacedFetch("test", new Pacer(1), "https://example.test/a")).rejects.toBeInstanceOf(SourceStopped);
      expect(calls()).toBe(2);
    });
  });

  it("stops the source on a 403 at once", async () => {
    await withFetch([answer(403)], async (calls) => {
      await expect(pacedFetch("test", new Pacer(1), "https://example.test/a")).rejects.toMatchObject({ status: 403 });
      expect(calls()).toBe(1);
    });
  });

  it("holds every caller of the pacer while it is paused", async () => {
    const pacer = new Pacer(1);
    pacer.pause(60);
    const t0 = Date.now();
    await pacer.wait();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
  });
});
