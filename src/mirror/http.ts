import { fetchUpstream, type UpstreamOptions } from "@/src/sources/shared/http";
import type { RawDocument } from "./types";

/**
 * Upstream access of the crawler: fetchUpstream (timeout, UA, one retry on
 * 5xx / network) behind a per-source pacer — one request start per interval
 * (v1-plan: 1 req/s per source). A 429 is the source asking for a pause:
 * the whole pacer waits what Retry-After says (RETRY_AFTER_DEFAULT_MS when it
 * says nothing, RETRY_AFTER_MAX_MS at most) and the request is sent once
 * more. A second 429, or any 403, stops the whole source (SourceStopped),
 * the run records why, and a human looks.
 */

/** The pause after a 429 without a readable Retry-After. */
export const RETRY_AFTER_DEFAULT_MS = 60_000;
/** Never wait longer than this, whatever the header says: a longer pause is a stop. */
export const RETRY_AFTER_MAX_MS = 300_000;

/** Retry-After (delta-seconds or an HTTP date) → ms to wait, within [0, RETRY_AFTER_MAX_MS]. Pure. */
export function retryAfterMs(value: string | null, now = Date.now()): number {
  const text = value?.trim();
  let ms = RETRY_AFTER_DEFAULT_MS;
  if (text && /^\d{1,9}$/.test(text)) ms = Number(text) * 1000;
  else if (text && Number.isFinite(Date.parse(text))) ms = Date.parse(text) - now;
  return Math.max(0, Math.min(ms, RETRY_AFTER_MAX_MS));
}

export class Pacer {
  private next = 0;

  constructor(private readonly intervalMs: number) {}

  /** Resolve when the next request may start. */
  async wait(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.intervalMs;
    if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
  }

  /** No request starts for the next `ms` — every worker of the source waits, not only the one that was refused. */
  pause(ms: number): void {
    this.next = Math.max(this.next, Date.now() + ms);
  }
}

/** The source refused us (429/403): stop it, do not try the next document. */
export class SourceStopped extends Error {
  constructor(
    public readonly status: number,
    url: string,
  ) {
    super(`HTTP ${status} from ${url} — source stopped`);
    this.name = "SourceStopped";
  }
}

export async function pacedFetch(label: string, pacer: Pacer, url: string, options: UpstreamOptions = {}): Promise<Response> {
  const attempt = async () => {
    await pacer.wait();
    return fetchUpstream(label, url, { ...options, passStatus: (s) => s === 429 });
  };
  let response = await attempt();
  if (response.status === 429) {
    const waitMs = retryAfterMs(response.headers.get("retry-after"));
    await response.body?.cancel().catch(() => undefined);
    console.log(`${new Date().toISOString().slice(11, 19)} ${label}: HTTP 429 — pauza ${Math.ceil(waitMs / 1000)} s, pak jeden další pokus`);
    pacer.pause(waitMs);
    response = await attempt();
  }
  if (response.status === 429 || response.status === 403) {
    await response.body?.cancel().catch(() => undefined);
    throw new SourceStopped(response.status, url);
  }
  return response;
}

/** Read a response once: its bytes kept as the source's document, and a fresh Response to decode as before. */
export async function keepRaw(response: Response, url: string): Promise<{ raw: RawDocument; response: Response }> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    raw: { url, status: response.status, contentType: response.headers.get("content-type"), bytes },
    response: new Response(bytes, { status: response.status, headers: response.headers }),
  };
}
