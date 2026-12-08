import { afterEach, describe, expect, it, vi } from "vitest";
import { createMirrorApi, databaseUnavailable, READ_DEADLINE_MS, SEARCH_DEADLINE_MS, SEARCH_TIMEOUT_MS, STUCK_MS } from "@/src/mirror/api/server";
import { READER_STATEMENT_TIMEOUT_MS, READER_WAIT_MS } from "@/src/mirror/db/client";
import { MIRROR_READ_TIMEOUT_MS, MIRROR_SEARCH_TIMEOUT_MS } from "@/src/sources/mirror";

/**
 * The web's mirror client pauses the mirror for every account for a minute
 * when a request fails as a whole (no answer in time, a 503), and takes a
 * 400, 500 or 504 as the fault of that one query (src/sources/mirror.ts). So
 * the API must answer a slow query or a full connection pool with a 504
 * before the client gives up, and a database it cannot reach with a 503
 * (the 12/2026 security review: one slow search per minute paused the
 * mirror for everyone).
 */

const TOKEN = "t".repeat(40);
const auth = { authorization: `Bearer ${TOKEN}` };

function api(query: () => Promise<{ rows: unknown[] }>) {
  return createMirrorApi({ db: { query: query as never }, token: TOKEN });
}

const coded = (code: string, message = code) => Object.assign(new Error(message), { code });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("mirror API limits", () => {
  it("answers every route before the web's client gives up on it", () => {
    // A search: a wait for a connection, then its statement (12 s) — cut at the deadline in any case.
    expect(SEARCH_DEADLINE_MS).toBeLessThan(MIRROR_SEARCH_TIMEOUT_MS);
    expect(SEARCH_DEADLINE_MS).toBeGreaterThan(SEARCH_TIMEOUT_MS);
    // Glass waits 15 s for a search.
    expect(SEARCH_DEADLINE_MS).toBeLessThan(15_000);
    expect(READ_DEADLINE_MS).toBeLessThan(MIRROR_READ_TIMEOUT_MS);
    expect(READ_DEADLINE_MS).toBeGreaterThanOrEqual(READER_WAIT_MS + READER_STATEMENT_TIMEOUT_MS);
  });

  it("answers a read that hangs with 504 at the deadline", async () => {
    vi.useFakeTimers();
    const app = api(() => new Promise(() => {}));
    const pending = app.request("/v1/decisions/ns/x", { headers: auth });
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS + 10);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ error: "query timed out" });
  });

  it("answers a search that hangs with 504 at its own deadline, not the read's", async () => {
    vi.useFakeTimers();
    const app = api(() => new Promise(() => {}));
    let settled = false;
    const pending = Promise.resolve(app.request("/v1/search?q=n%C3%A1jem", { headers: auth })).then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS + 10);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(SEARCH_DEADLINE_MS - READ_DEADLINE_MS);
    expect((await pending).status).toBe(504);
  });

  it("answers a wait for a busy pool with 504: the query's fault, not the mirror's", async () => {
    const app = api(async () => {
      throw new Error("timeout exceeded when trying to connect");
    });
    const response = await app.request("/v1/decisions/ns/x", { headers: auth });
    expect(response.status).toBe(504);
  });

  it("answers a wait for a connection with 503 only when the pool has not moved for 15 s and Postgres does not answer outside it", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const listeners = new Map<string, () => void>();
    const db = {
      query: async () => {
        throw new Error("timeout exceeded when trying to connect");
      },
      on: (event: string, listener: () => void) => listeners.set(event, listener),
    };
    let answers = true;
    const probe = vi.fn(async () => answers);
    const app = createMirrorApi({ db: db as never, token: TOKEN, databaseAnswers: probe });
    const status = async () => (await app.request("/v1/decisions/ns/x", { headers: auth })).status;
    // A busy pool that moved lately: 504, and Postgres is not even asked.
    expect(await status()).toBe(504);
    expect(probe).not.toHaveBeenCalled();
    // A quiet worker whose first burst fills the pool: Postgres answers, so still 504.
    vi.advanceTimersByTime(STUCK_MS + 1);
    expect(await status()).toBe(504);
    // Postgres gives no answer outside the pool either: 503 (asked again at most every 5 s).
    answers = false;
    vi.advanceTimersByTime(5_001);
    expect(await status()).toBe(503);
    expect(probe).toHaveBeenCalledTimes(2);
    // A connection handed out counts as the pool moving.
    listeners.get("acquire")?.();
    expect(await status()).toBe(504);
  });

  it("answers a database it cannot reach with 503, so the client pauses the mirror", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const error of [coded("ECONNREFUSED"), coded("57P01", "terminating connection due to administrator command"), coded("53300"), new Error("Connection terminated unexpectedly")]) {
      const app = api(async () => {
        throw error;
      });
      const response = await app.request("/v1/decisions/ns/x", { headers: auth });
      expect(response.status, error.message).toBe(503);
      expect(await response.json()).toEqual({ error: "database unavailable" });
    }
  });

  it("tells a database that is down from a query that failed", () => {
    expect(databaseUnavailable(coded("ECONNREFUSED"))).toBe(true);
    expect(databaseUnavailable(coded("08006"))).toBe(true);
    expect(databaseUnavailable(coded("57P03"))).toBe(true);
    expect(databaseUnavailable(new Error("Connection terminated due to connection timeout"))).toBe(true);
    expect(databaseUnavailable(coded("42P01", "relation does not exist"))).toBe(false);
    expect(databaseUnavailable(coded("57014"))).toBe(false);
    expect(databaseUnavailable(new Error("boom"))).toBe(false);
    expect(databaseUnavailable(null)).toBe(false);
  });
});
