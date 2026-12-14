import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { databaseAnswers } from "@/src/mirror/db/client";

/**
 * The mirror API's probe (databaseAnswers) opens its own connection when the
 * pool looks stuck. Postgres dropping that connection mid-query (a crash
 * restart) must read as "does not answer", not end the worker with an
 * unheard 'error' event (the 12/2026 security review).
 */

const AUTH_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
const READY = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

/** A server that greets like Postgres and drops the connection at the first query. */
function dropsAtQuery(): Promise<{ port: number; close: () => void }> {
  const server = net.createServer((socket) => {
    let started = false;
    socket.on("error", () => undefined);
    socket.on("data", (data) => {
      if (!started) {
        started = true;
        socket.write(Buffer.concat([AUTH_OK, READY]));
      } else if (data[0] === 0x51) socket.end();
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ port: (server.address() as net.AddressInfo).port, close: () => server.close() })),
  );
}

afterEach(() => vi.unstubAllEnvs());

describe("the mirror's database probe", () => {
  it("answers false when Postgres drops the connection during the query, and nothing is left unhandled", async () => {
    const server = await dropsAtQuery();
    const unhandled = vi.fn();
    process.on("uncaughtException", unhandled);
    try {
      vi.stubEnv("MIRROR_READER_URL", `postgres://probe:x@127.0.0.1:${server.port}/mirror`);
      expect(await databaseAnswers("reader")).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", unhandled);
      server.close();
    }
  });
});
