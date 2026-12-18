import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Sources that read the Dawmain database's copy first, read by read (the
 * e-Sbírka and psp.cz tools), and go live only for what the copy does not
 * hold or while it does not answer. Each reason a read went live is noted for
 * the tool call (withMirrorRoute) and said in front of its answer
 * (src/mcp/tools/index.ts).
 */
export interface MirrorRoute {
  /** Why the live source was asked, once per reason. */
  fallbacks: Array<{ reason: string; why: "missing" | "outage" }>;
}
const mirrorRoute = new AsyncLocalStorage<MirrorRoute>();

/** Run a tool call, collecting why any of its reads went live. */
export async function withMirrorRoute<T>(fn: () => Promise<T>): Promise<{ result: T; route: MirrorRoute }> {
  const route: MirrorRoute = { fallbacks: [] };
  const result = await mirrorRoute.run(route, fn);
  return { result, route };
}

/** Note why a read went live; outside withMirrorRoute (a script, a test) nothing is noted. */
export function noteMirrorFallback(reason: string, why: "missing" | "outage"): void {
  const route = mirrorRoute.getStore();
  if (route && !route.fallbacks.some((f) => f.reason === reason)) route.fallbacks.push({ reason, why });
}
