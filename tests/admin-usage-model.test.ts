import { describe, expect, it } from "vitest";
import { OTHER, axisTicks, buildSlots, busiestSlot, callerRows, rangeSpec, seriesKeys, slotStarts, spikeThreshold } from "@/src/admin/usage-model";

const NOW = Date.parse("2026-12-14T13:07:30Z");
const min = 60_000;

describe("usage model", () => {
  it("lays the slots of a range out to now, UTC-aligned", () => {
    const spec = rangeSpec("6h");
    const starts = slotStarts(spec, NOW);
    expect(starts).toHaveLength(72);
    expect(new Date(starts[71]).toISOString()).toBe("2026-12-14T13:05:00.000Z");
    expect(starts[71] - starts[0]).toBe(71 * 5 * min);
    expect(rangeSpec("nonsense").id).toBe("24h");
    expect(new Date(slotStarts(rangeSpec("30d"), NOW)[29]).toISOString()).toBe("2026-12-14T00:00:00.000Z");
  });

  it("stacks the busiest callers and folds the rest into Ostatní", () => {
    const spec = rangeSpec("24h");
    const t = Date.parse("2026-12-14T12:45:00Z");
    const counts = [
      { t, who: "user_a", calls: 10 },
      { t, who: "user_b", calls: 5 },
      { t: t + 5 * min, who: "user_c", calls: 1 },
      { t: Date.parse("2026-12-12T00:00:00Z"), who: "user_a", calls: 99 }, // before the window
    ];
    const timeline = { counts, peaks: [{ t, who: "user_a", calls: 10 }], tools: [{ who: "user_a", tool: "ns_search", calls: 10 }], last: [{ who: "user_a", t }] };
    const rows = callerRows(timeline);
    expect(rows.map((r) => r.who)).toEqual(["user_a", "user_b", "user_c"]);
    expect(rows[0].peak).toEqual({ t, calls: 10 });
    const slots = buildSlots(counts, spec, NOW, ["user_a"]);
    const s = slots.find((x) => x.t === t)!;
    expect(s.total).toBe(16);
    expect(s.parts).toEqual({ user_a: 10, [OTHER]: 6 });
    expect(slots.reduce((a, x) => a + x.total, 0)).toBe(16);
    expect(busiestSlot(slots)?.t).toBe(t);
    const one = buildSlots(counts, spec, NOW, ["user_a"], "user_b");
    expect(one.reduce((a, x) => a + x.total, 0)).toBe(5);
    expect(seriesKeys(rows)).toEqual(["user_a", "user_b", "user_c"]);
  });

  it("marks a burst only well above the usual", () => {
    const spec = rangeSpec("6h");
    const slots = slotStarts(spec, NOW).map((t, i) => ({ t, total: i === 10 ? 60 : i % 2 ? 4 : 0, parts: {} }));
    expect(spikeThreshold(slots)).toBe(12);
    expect(slots.filter((s) => s.total >= spikeThreshold(slots))).toHaveLength(1);
    expect(spikeThreshold([])).toBe(Infinity);
  });

  it("labels the axis on whole Prague hours", () => {
    const spec = rangeSpec("24h");
    const slots = slotStarts(spec, NOW).map((t) => ({ t, total: 0, parts: {} }));
    const ticks = axisTicks(slots, spec);
    expect(ticks.length).toBe(8);
    for (const tick of ticks) expect(Number(tick.label.split(":")[0]) % 3).toBe(0);
  });
});
