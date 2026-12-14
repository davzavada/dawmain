import "server-only";
import { withScope } from "@/src/files/db/client";
import { callTimeline, dailyTimeline, type CallTimeline } from "@/src/files/db/usage";
import { effectiveMode } from "@/src/files/guards";
import { rangeStart, rangeSpec, type UsageRange } from "./usage-model";

/**
 * Server side of the Využití tab: one range of the tool-call timeline. The
 * counters live in the files database and follow its switches — with it
 * off, unconfigured or turned off by the guards there is nothing to read.
 */

export type UsageResult = { ok: true; range: UsageRange; now: number; timeline: CallTimeline } | { ok: false; error: string };

const READ_TIMEOUT_MS = 10_000;

export async function loadUsage(range: UsageRange, now = Date.now()): Promise<UsageResult> {
  const spec = rangeSpec(range);
  try {
    const mode = await effectiveMode();
    if (mode === "off" || mode === "unconfigured") return { ok: false, error: "Počítadla nejsou dostupná: databáze Vlastních souborů je vypnutá." };
    const timeline = await withScope(
      [],
      (db) => (spec.daily ? dailyTimeline(db, spec.slots) : callTimeline(db, rangeStart(spec, now), spec.stepMinutes)),
      { statementTimeoutMs: READ_TIMEOUT_MS },
    );
    return { ok: true, range: spec.id, now, timeline };
  } catch (error) {
    console.warn("usage: read failed —", error instanceof Error ? error.message : String(error));
    return { ok: false, error: "Počítadla se nepodařilo načíst. Zkus to za chvíli." };
  }
}
