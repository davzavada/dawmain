import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pacedFetch, type Pacer } from "../http";
import type { GuidanceBytes, GuidanceContext } from "./types";

/**
 * GET for the guidance crawlers: through the source's pacer, with the
 * service's own User-Agent (fetchUpstream). With a cache directory every
 * answer is kept on disk under the hash of its address and read from there
 * next time — a pilot run, a parser fix or the first load of another
 * database then asks the source nothing twice. The cache never expires: it
 * is for one-off runs, not for the scheduled sync.
 */

export const MAX_FILE_BYTES = 80 * 1024 * 1024;

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export class GuidanceHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly url: string,
  ) {
    super(`HTTP ${status} from ${url}`);
    this.name = "GuidanceHttpError";
  }
}

export interface FetcherOptions {
  label: string;
  pacer: Pacer;
  cacheDir?: string | null;
  /** Never ask the source: what the cache lacks is an error (loading another database from a finished run). */
  offline?: boolean;
  /** Pause before reading a dropped file again, times the attempt (tests set 0). */
  retryPauseMs?: number;
}

/** How many times a file whose connection broke is asked for. */
const BODY_ATTEMPTS = 3;

export function createFetcher(options: FetcherOptions): GuidanceContext["fetch"] {
  const dir = options.cacheDir ?? null;
  if (dir) mkdirSync(dir, { recursive: true });
  return async (url, request = {}) => {
    const name = dir ? path.join(dir, sha256Hex(url)) : null;
    if (name && existsSync(`${name}.json`)) {
      const meta = JSON.parse(readFileSync(`${name}.json`, "utf8")) as { url: string; contentType: string | null };
      return { url, contentType: meta.contentType, bytes: new Uint8Array(readFileSync(`${name}.bin`)) };
    }
    if (options.offline) throw new Error(`not in the cache: ${url}`);
    // A connection the source drops in the middle of a file ("terminated") is tried again, slowly:
    // EDPB did it to one PDF in twenty-five. A refusal (4xx, 429/403) is never retried here.
    let response: Response;
    let bytes: Uint8Array;
    for (let attempt = 1; ; attempt++) {
      response = await pacedFetch(options.label, options.pacer, url, {
        headers: request.accept ? { accept: request.accept } : undefined,
        maxBytes: request.maxBytes ?? MAX_FILE_BYTES,
        timeoutMs: request.timeoutMs ?? 60_000,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new GuidanceHttpError(response.status, url);
      }
      try {
        bytes = new Uint8Array(await response.arrayBuffer());
        break;
      } catch (error) {
        if (attempt >= BODY_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, (options.retryPauseMs ?? 3_000) * attempt));
      }
    }
    const contentType = response.headers.get("content-type");
    if (name) {
      // The body first, the note last: a run killed in between leaves no half entry behind.
      writeFileSync(`${name}.tmp`, bytes);
      renameSync(`${name}.tmp`, `${name}.bin`);
      writeFileSync(`${name}.json`, JSON.stringify({ url, contentType }));
    }
    return { url, contentType, bytes };
  };
}
