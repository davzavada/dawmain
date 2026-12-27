import { SourceError } from "./errors";

/**
 * A source left alone until a set moment: UPSTREAM_PAUSED in the environment,
 * "host=ISO time" pairs separated by commas
 * (nalus.usoud.cz=2027-01-04T03:30:00+01:00). Until then no request goes to
 * that host, from the tools, the status checks or the nightly sync; after it
 * the pause ends by itself. For a source that keeps refusing this server
 * (NALUS, HTTP 403 since 2026-12-21), where more attempts only add to it.
 * What the mirror holds is served as ever.
 */
export function pausedUntil(host: string, now = Date.now(), setting = process.env.UPSTREAM_PAUSED): Date | null {
  for (const pair of (setting ?? "").split(",")) {
    const [name, at] = pair.split("=", 2).map((part) => part.trim());
    if (name !== host) continue;
    const until = Date.parse(at ?? "");
    if (Number.isNaN(until)) throw new Error(`UPSTREAM_PAUSED: "${at ?? ""}" is not a time (${host})`);
    if (until > now) return new Date(until);
  }
  return null;
}

/** Throws when the URL's host is paused; nothing has been sent then. */
export function assertNotPaused(source: string, url: string): void {
  const host = new URL(url).hostname;
  const until = pausedUntil(host);
  if (!until) return;
  throw new SourceError(
    source,
    "UPSTREAM_ERROR",
    `${source} is not being queried until ${until.toISOString().slice(0, 16)}Z: its server was refusing requests from this one, so live requests are paused.`,
    "This is not the query, and a retry will not help. The Dawmain database still searches and reads the decisions it holds; what only the court's own search answers, and its newest decisions, are unavailable meanwhile. Say so in the answer.",
  );
}
