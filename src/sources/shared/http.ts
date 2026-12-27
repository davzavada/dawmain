import { SourceError, asSourceError } from "./errors";
import { recordSourceResult } from "./health";
import { assertNotPaused } from "./pause";
import { acquireSlot, outcomeOfError, outcomeOfStatus, pauseAfterRefusal, recordUpstream } from "./limits";

/**
 * All upstream I/O goes through here: per-request timeout, an honest UA that
 * names the service and where to reach its operator (the default undici UA is
 * rejected by several court sites; e-Sbírka's llms.txt asks for a contact;
 * verified 2026-11 that every source answers it), and one bounded retry
 * for transient failures. Sources add their own headers on top. Each request
 * (a retry too) first takes a slot of its source's concurrency limit and is
 * counted for the measurements (./limits.ts); the slot is held until the
 * response headers arrive, not across the pause before a retry. A 429 from
 * a paced source pauses that whole source there, so its retry waits in the
 * same queue as everything else instead of on a timer of its own.
 */

export const USER_AGENT = "dawmain-mcp/0.2 (+https://dawmain.davidzavada.cz)";

const DEFAULT_TIMEOUT_MS = 15_000;
/** Nothing legitimate here is bigger; a runaway body would exhaust the heap. */
const DEFAULT_MAX_BYTES = 12 * 1024 * 1024;

export interface UpstreamOptions {
  method?: "GET" | "POST" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** "manual" is required whenever Set-Cookie on a redirect matters (NALUS). */
  redirect?: RequestRedirect;
  /** Retry once on 429/5xx/network. Defaults to true for GET, false for POST. */
  retry?: boolean;
  /** Reject bodies larger than this (default 12 MB). */
  maxBytes?: number;
  /**
   * Statuses (429/5xx) the caller reads itself: returned at once — no retry,
   * no throw, and not recorded as the source being down. For upstreams whose
   * error body names the cause: a Virtuoso HTTP 500 says whether the query
   * was refused (the caller's fault) or the store hiccupped.
   */
  passStatus?: (status: number) => boolean;
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchUpstream(
  source: string,
  url: string,
  options: UpstreamOptions = {},
): Promise<Response> {
  assertNotPaused(source, url);
  const method = options.method ?? "GET";
  const retry = options.retry ?? method === "GET";
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  /** A paced source's last 429 already holds its queue back (pauseAfterRefusal): the retry needs no delay of its own. */
  let paused = false;
  const attempt = async (): Promise<Response> => {
    // Throws a SourceError ("busy") when the queue does not move: rethrown below as is, never retried.
    const release = await acquireSlot(source);
    const started = performance.now();
    try {
      const response = await fetch(url, {
        method,
        headers: { "user-agent": USER_AGENT, ...options.headers },
        body: options.body,
        redirect: options.redirect ?? "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
      recordUpstream(source, outcomeOfStatus(response.status), performance.now() - started);
      paused = response.status === 429 && pauseAfterRefusal(source);
      return response;
    } catch (error) {
      recordUpstream(source, outcomeOfError(error), performance.now() - started);
      throw error;
    } finally {
      release();
    }
  };

  let response: Response;
  // One retry in total: a network failure followed by a 429/5xx must not
  // buy a third attempt — the bound callers budget for is two.
  let retried = false;
  try {
    response = await attempt();
  } catch (error) {
    // Busy here, not down there: no retry (it would wait the queue out again) and no outage recorded.
    if (error instanceof SourceError) throw error;
    if (!retry) {
      recordSourceResult(source, false, errorLabel(error));
      throw asSourceError(source, error);
    }
    await delay(500 + Math.random() * 1000);
    retried = true;
    try {
      response = await attempt();
    } catch (secondError) {
      if (secondError instanceof SourceError) throw secondError;
      recordSourceResult(source, false, errorLabel(secondError));
      throw asSourceError(source, secondError);
    }
  }

  // The caller reads this status's body itself (see passStatus): the source
  // answered, so it counts as up.
  if (options.passStatus?.(response.status)) {
    recordSourceResult(source, true);
    return response;
  }

  if (retry && !retried && (response.status === 429 || response.status >= 500)) {
    if (response.status !== 429) await delay(500 + Math.random() * 1000);
    else if (!paused) await delay(2000);
    retried = true;
    try {
      response = await attempt();
    } catch (error) {
      if (error instanceof SourceError) throw error;
      recordSourceResult(source, false, errorLabel(error));
      throw asSourceError(source, error);
    }
    if (options.passStatus?.(response.status)) {
      recordSourceResult(source, true);
      return response;
    }
  }

  if (response.status === 429 || response.status >= 500) {
    recordSourceResult(source, false, `HTTP ${response.status}`);
    throw new SourceError(
      source,
      "UPSTREAM_ERROR",
      `${source} answered HTTP ${response.status}${retried ? " even after a retry" : ""}.`,
      "The service is overloaded or down. Wait a minute and try again with a narrower query.",
    );
  }

  // Refuse oversized bodies BEFORE any caller reads them into memory: every
  // reader here (.text(), .arrayBuffer(), PDF extraction) is unbounded, so one
  // runaway response would exhaust the function's heap.
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    // The source answered - this is our own size guard, not an outage.
    recordSourceResult(source, true);
    throw new SourceError(
      source,
      "UPSTREAM_ERROR",
      `${source} returned ${Math.round(declared / 1024 / 1024)} MB, over the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`,
      "Narrow the request - this server does not download whole datasets.",
    );
  }

  recordSourceResult(source, response.ok, response.ok ? undefined : `HTTP ${response.status}`);
  return response;
}

/** Short, log-safe label for what went wrong - an error name, not its text. */
function errorLabel(error: unknown): string {
  if (error instanceof Error) return error.name === "TimeoutError" ? "timeout" : error.name;
  return "chyba spojení";
}

/**
 * Minimal cookie jar for multi-step flows (NALUS viewstate dance, NSS
 * antiforgery handshake). Lives only for the duration of
 * one tool invocation unless a source deliberately caches it in module scope.
 */
export class CookieSession {
  private readonly cookies = new Map<string, string>();

  absorb(response: Response): void {
    for (const raw of response.headers.getSetCookie()) {
      const [pair] = raw.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  get size(): number {
    return this.cookies.size;
  }
}
