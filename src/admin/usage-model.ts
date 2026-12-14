/**
 * The Využití tab of the admin area (app/sprava/vyuziti): ranges, and how a
 * timeline of tool calls (src/files/db/usage.ts, callTimeline and
 * dailyTimeline) becomes the chart's slots and the table of callers. Pure,
 * no server-only imports, so the client component uses it too.
 *
 * Every range but 30 days reads the 5-minute buckets (usage_calls); 30 days
 * reads the per-day totals (usage_daily, UTC days), which reach back further.
 */

import type { CallTimeline, TimelineCount } from "@/src/files/db/usage";

export type UsageRange = "6h" | "24h" | "7d" | "30d";

export interface RangeSpec {
  id: UsageRange;
  label: string;
  /** Minutes per slot of the chart; 1440 with `daily` = one UTC day. */
  stepMinutes: number;
  slots: number;
  daily: boolean;
  /** Refreshed on its own while the page is open. */
  live: boolean;
}

export const USAGE_RANGES: readonly RangeSpec[] = [
  { id: "6h", label: "6 h", stepMinutes: 5, slots: 72, daily: false, live: true },
  { id: "24h", label: "24 h", stepMinutes: 15, slots: 96, daily: false, live: true },
  { id: "7d", label: "7 dní", stepMinutes: 60, slots: 168, daily: false, live: false },
  { id: "30d", label: "30 dní", stepMinutes: 1440, slots: 30, daily: true, live: false },
];

export const DEFAULT_RANGE: UsageRange = "24h";

export function rangeSpec(id: unknown): RangeSpec {
  return USAGE_RANGES.find((r) => r.id === id) ?? USAGE_RANGES.find((r) => r.id === DEFAULT_RANGE)!;
}

/** Start of each slot (epoch ms), oldest first; the last one holds `now`. */
export function slotStarts(spec: RangeSpec, now: number): number[] {
  const step = spec.stepMinutes * 60_000;
  const last = Math.floor(now / step) * step; // UTC-aligned: whole UTC days, whole hours, 5/15-minute marks
  return Array.from({ length: spec.slots }, (_, i) => last - (spec.slots - 1 - i) * step);
}

/** Where the window of a range starts (the first slot). */
export function rangeStart(spec: RangeSpec, now: number): number {
  return slotStarts(spec, now)[0];
}

/** Callers with a colour of their own in the stacked chart; the rest fold into "Ostatní". */
export const MAX_SERIES = 4;
export const OTHER = "__other";

export interface CallerRow {
  who: string;
  calls: number;
  /** Busiest 5-minute bucket in the window (null for 30 days). */
  peak: { t: number; calls: number } | null;
  /** Start of the last bucket with a call (5 minutes, or a UTC day for 30 days) — across the whole retention. */
  lastT: number | null;
  tools: Array<{ tool: string; calls: number }>;
}

/** Callers active in the window, busiest first. */
export function callerRows(timeline: CallTimeline): CallerRow[] {
  const rows = new Map<string, CallerRow>();
  const row = (who: string) => {
    let r = rows.get(who);
    if (!r) rows.set(who, (r = { who, calls: 0, peak: null, lastT: null, tools: [] }));
    return r;
  };
  for (const c of timeline.counts) row(c.who).calls += c.calls;
  for (const p of timeline.peaks ?? []) if (rows.has(p.who)) row(p.who).peak = { t: p.t, calls: p.calls };
  for (const k of timeline.tools) if (rows.has(k.who)) row(k.who).tools.push({ tool: k.tool, calls: k.calls });
  for (const l of timeline.last) if (rows.has(l.who)) row(l.who).lastT = l.t;
  for (const r of rows.values()) r.tools.sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  return [...rows.values()].filter((r) => r.calls > 0).sort((a, b) => b.calls - a.calls || a.who.localeCompare(b.who));
}

/** The callers that get a colour: the busiest MAX_SERIES of the window, in that order. */
export function seriesKeys(rows: CallerRow[]): string[] {
  return rows.slice(0, MAX_SERIES).map((r) => r.who);
}

export interface Slot {
  t: number;
  total: number;
  /** Calls per series key (a caller of `keys`, or OTHER). */
  parts: Record<string, number>;
}

/**
 * The chart's slots. With `focus` only that caller's calls count (one
 * series, under its own key); otherwise callers outside `keys` add to OTHER.
 * Counts outside the window are dropped.
 */
export function buildSlots(counts: TimelineCount[], spec: RangeSpec, now: number, keys: string[], focus: string | null = null): Slot[] {
  const starts = slotStarts(spec, now);
  const step = spec.stepMinutes * 60_000;
  const first = starts[0];
  const slots: Slot[] = starts.map((t) => ({ t, total: 0, parts: {} }));
  const own = new Set(keys);
  for (const c of counts) {
    if (focus && c.who !== focus) continue;
    const i = Math.floor((c.t - first) / step);
    if (i < 0 || i >= slots.length) continue;
    const key = focus ? focus : own.has(c.who) ? c.who : OTHER;
    const s = slots[i];
    s.total += c.calls;
    s.parts[key] = (s.parts[key] ?? 0) + c.calls;
  }
  return slots;
}

/** The busiest slot (latest of equals), or null when nothing was called. */
export function busiestSlot(slots: Slot[]): Slot | null {
  let best: Slot | null = null;
  for (const s of slots) if (s.total > 0 && (!best || s.total >= best.total)) best = s;
  return best;
}

/**
 * A slot well above the usual: at least 3× the median of the active slots
 * and at least 10 calls. Marked in the chart so a burst stands out.
 */
export function spikeThreshold(slots: Slot[]): number {
  const active = slots.map((s) => s.total).filter((n) => n > 0).sort((a, b) => a - b);
  if (active.length === 0) return Infinity;
  const median = active[Math.floor((active.length - 1) / 2)];
  return Math.max(10, median * 3);
}

/** Every caller key of the counters as a label: "shared" and "anon" have no account. */
export function callerLabel(who: string, names: Record<string, { name: string; email: string }>): { name: string; email: string } {
  if (who === "shared") return { name: "Sdílený přístupový kód", email: "bez účtu" };
  if (who === "anon") return { name: "Bez přihlášení", email: "lokální vývoj" };
  if (who === OTHER) return { name: "Ostatní", email: "" };
  return names[who] ?? { name: "Smazaný účet", email: who };
}

const PRAGUE = "Europe/Prague";

/** "14:35" in Prague. */
export function formatTime(t: number): string {
  return new Intl.DateTimeFormat("cs-CZ", { timeZone: PRAGUE, hour: "2-digit", minute: "2-digit" }).format(t);
}

/** "14. 12." in Prague. */
export function formatDate(t: number): string {
  return new Intl.DateTimeFormat("cs-CZ", { timeZone: PRAGUE, day: "numeric", month: "numeric" }).format(t);
}

/** "14. 12. 14:35" in Prague, or "14. 12." for a per-day value (UTC day). */
export function formatMoment(t: number, daily = false): string {
  if (daily) return new Intl.DateTimeFormat("cs-CZ", { timeZone: "UTC", day: "numeric", month: "numeric" }).format(t);
  return new Intl.DateTimeFormat("cs-CZ", { timeZone: PRAGUE, day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" }).format(t);
}

/** The label of one slot in a tooltip: "14:30–14:45", "14. 12. 13:00–14:00", "14. 12.". */
export function slotLabel(t: number, spec: RangeSpec): string {
  if (spec.daily) return formatMoment(t, true);
  const end = t + spec.stepMinutes * 60_000;
  return spec.stepMinutes >= 60 ? `${formatMoment(t)}–${formatTime(end)}` : `${formatTime(t)}–${formatTime(end)}`;
}

function pragueParts(t: number): { hour: number; minute: number; day: number; month: number } {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: PRAGUE, hour: "numeric", minute: "numeric", day: "numeric", month: "numeric", hourCycle: "h23" }).formatToParts(t);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { hour: get("hour"), minute: get("minute"), day: get("day"), month: get("month") };
}

/** Indexes of the slots that get an axis label, with the label. */
export function axisTicks(slots: Slot[], spec: RangeSpec): Array<{ i: number; label: string }> {
  const ticks: Array<{ i: number; label: string }> = [];
  slots.forEach((s, i) => {
    if (spec.daily) {
      if ((slots.length - 1 - i) % 7 === 0) ticks.push({ i, label: formatMoment(s.t, true) });
      return;
    }
    const p = pragueParts(s.t);
    if (p.minute !== 0) return;
    if (spec.id === "6h" && p.hour % 1 === 0) ticks.push({ i, label: `${p.hour}:00` });
    else if (spec.id === "24h" && p.hour % 3 === 0) ticks.push({ i, label: `${p.hour}:00` });
    else if (spec.id === "7d" && p.hour === 0) ticks.push({ i, label: `${p.day}. ${p.month}.` });
  });
  return ticks;
}
