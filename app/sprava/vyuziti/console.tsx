"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { formatCount, plural } from "@/app/_zdroje/format";
import type { UsageResult } from "@/src/admin/usage";
import {
  OTHER,
  USAGE_RANGES,
  axisTicks,
  buildSlots,
  busiestSlot,
  callerLabel,
  callerRows,
  formatDate,
  formatMoment,
  formatTime,
  rangeSpec,
  seriesKeys,
  slotLabel,
  spikeThreshold,
  type CallerRow,
  type RangeSpec,
  type Slot,
  type UsageRange,
} from "@/src/admin/usage-model";
import { usageAction } from "./actions";

/**
 * The interactive part of the Využití tab: range chips, the stacked chart of
 * calls per slot (the busiest four accounts in colour, the rest as Ostatní),
 * and the table of accounts. A click on an account shows only its calls; the
 * short ranges refresh themselves every minute while the tab is visible.
 */

type Names = Record<string, { name: string; email: string }>;

const REFRESH_MS = 60_000;

/** Series colours by slot (fixed order; Ostatní is neutral). CSS variables with a light and a dark step, app.css .adm-usage. */
const SERIES_VARS = ["var(--u-s1)", "var(--u-s2)", "var(--u-s3)", "var(--u-s4)"];
const OTHER_VAR = "var(--u-other)";

export function UsageConsole({ initial, names, initialFocus }: { initial: UsageResult; names: Names; initialFocus: string | null }) {
  const [data, setData] = useState(initial);
  const [range, setRange] = useState<UsageRange>(initial.ok ? initial.range : "24h");
  const [focus, setFocus] = useState<string | null>(initialFocus);
  const [live, setLive] = useState(true);
  const [pending, startTransition] = useTransition();
  const spec = rangeSpec(range);

  const load = useCallback(
    (next: UsageRange) => {
      startTransition(async () => {
        const result = await usageAction(next);
        setData(result);
        if (result.ok) setRange(result.range);
      });
    },
    [startTransition],
  );

  // Keep the address in step, so a reload or a shared link shows the same view.
  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set("rozsah", range);
    if (focus) url.searchParams.set("ucet", focus);
    else url.searchParams.delete("ucet");
    window.history.replaceState(null, "", url);
  }, [range, focus]);

  // The short ranges refresh on their own while the tab is visible.
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);
  useEffect(() => {
    if (!spec.live || !live) return;
    const tick = () => {
      if (document.visibilityState === "visible") loadRef.current(range);
    };
    const id = window.setInterval(tick, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") loadRef.current(range);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [spec.live, live, range]);

  const rows = useMemo(() => (data.ok ? callerRows(data.timeline) : []), [data]);
  const keys = useMemo(() => seriesKeys(rows), [rows]);
  const slots = useMemo(() => (data.ok ? buildSlots(data.timeline.counts, spec, data.now, keys, focus) : []), [data, spec, keys, focus]);
  const focusRow = focus ? (rows.find((r) => r.who === focus) ?? null) : null;

  const colorOf = (key: string): string => {
    if (key === OTHER) return OTHER_VAR;
    const i = keys.indexOf(key);
    return i >= 0 ? SERIES_VARS[i] : SERIES_VARS[0];
  };
  const order = focus ? [focus] : [...keys, OTHER];

  const total = slots.reduce((a, s) => a + s.total, 0);
  const busiest = busiestSlot(slots);
  const peakRow = (focusRow ? [focusRow] : rows).filter((r) => r.peak).sort((a, b) => b.peak!.calls - a.peak!.calls || b.peak!.t - a.peak!.t)[0] ?? null;
  const lastT = Math.max(0, ...(focusRow ? [focusRow] : rows).map((r) => r.lastT ?? 0));
  const label = (who: string) => callerLabel(who, names);

  return (
    <div className="adm-usage">
      <div className="adm-usage-bar">
        <div className="adm-chips" role="group" aria-label="Rozsah">
          {USAGE_RANGES.map((r) => (
            <button key={r.id} type="button" className="adm-chip" aria-pressed={range === r.id} disabled={pending} onClick={() => load(r.id)}>
              {r.label}
            </button>
          ))}
        </div>
        {focus ? (
          <button type="button" className="adm-chip adm-usage-focus" onClick={() => setFocus(null)} aria-label="Zrušit výběr účtu">
            {label(focus).name} ×
          </button>
        ) : null}
        <span className="adm-usage-status">
          {spec.live ? (
            <label>
              <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> Obnovovat každou minutu
            </label>
          ) : null}
          <span className="adm-dim">{pending ? "Načítám…" : data.ok ? `Načteno ${formatMoment(data.now)}` : ""}</span>
          <button type="button" className="zd-btn" disabled={pending} onClick={() => load(range)}>
            Obnovit
          </button>
        </span>
      </div>

      {!data.ok ? (
        <p className="zd-error" role="alert">
          {data.error}
        </p>
      ) : (
        <>
          <section className="adm-summary" aria-label="Přehled">
            <Stat label={`Volání za ${spec.label}`} value={formatCount(total)} note={focus ? label(focus).name : `${formatCount(rows.length)} ${plural(rows.length, "účet", "účty", "účtů")}`} />
            <Stat
              label={spec.daily ? "Nejrušnější den" : `Nejrušnějších ${spec.stepMinutes} min`}
              value={busiest ? formatCount(busiest.total) : "0"}
              note={busiest ? slotLabel(busiest.t, spec) : "žádné volání"}
            />
            <Stat
              label="Špička za 5 min"
              value={peakRow?.peak ? formatCount(peakRow.peak.calls) : "—"}
              note={peakRow?.peak ? `${focus ? "" : `${label(peakRow.who).name}, `}${formatMoment(peakRow.peak.t)}` : spec.daily ? "jen u kratších rozsahů" : "žádné volání"}
            />
            <Stat label="Poslední volání" value={lastT ? (spec.daily ? formatMoment(lastT, true) : formatTime(lastT)) : "—"} note={lastT ? (spec.daily ? "den v UTC" : `${formatDate(lastT)}, v 5minutovém okně`) : "nikdy"} />
          </section>

          <section className="adm-panel" aria-label="Průběh">
            <div className="adm-panel-head">
              <h2>
                Průběh <span className="adm-count">{spec.daily ? "po dnech (UTC)" : `po ${spec.stepMinutes < 60 ? `${spec.stepMinutes} min` : "hodinách"}`}</span>
              </h2>
              <Legend order={order} colorOf={colorOf} label={(k) => label(k).name} />
            </div>
            <Chart slots={slots} spec={spec} order={order} colorOf={colorOf} label={(k) => label(k).name} />
          </section>

          <section className="adm-panel" aria-label="Účty">
            <div className="adm-panel-head">
              <h2>
                Účty <span className="adm-count">{rows.length}</span>
              </h2>
              <span className="adm-dim">Klepnutím zobrazíš jen jeden účet.</span>
            </div>
            <CallerTable rows={rows} spec={spec} focus={focus} keys={keys} colorOf={colorOf} label={label} onFocus={(who) => setFocus(focus === who ? null : who)} />
          </section>
        </>
      )}
    </div>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="adm-stat">
      <div className="adm-stat-label">{label}</div>
      <div className="adm-stat-value">{value}</div>
      <div className="adm-stat-note">{note}</div>
    </div>
  );
}

function Legend({ order, colorOf, label }: { order: string[]; colorOf: (k: string) => string; label: (k: string) => string }) {
  if (order.length < 2) return null;
  return (
    <ul className="adm-usage-legend" aria-label="Legenda">
      {order.map((k) => (
        <li key={k}>
          <i style={{ background: colorOf(k) }} aria-hidden="true" />
          {label(k)}
        </li>
      ))}
    </ul>
  );
}

/** A round step above `max` for the y axis: 1, 2, 5 × 10^n. */
function niceTop(max: number): number {
  if (max <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(max));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * pow >= max) return m * pow;
  return 10 * pow;
}

function Chart({ slots, spec, order, colorOf, label }: { slots: Slot[]; spec: RangeSpec; order: string[]; colorOf: (k: string) => string; label: (k: string) => string }) {
  const [active, setActive] = useState<number | null>(null);
  // Drawn at the width it gets (not scaled), so labels stay legible on a phone.
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(960);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setWidth(Math.max(280, Math.round(el.clientWidth)));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const W = width;
  const H = width < 600 ? 200 : 260;
  const left = 40;
  const right = 8;
  const top = 10;
  const bottom = 24;
  const plotW = W - left - right;
  const plotH = H - top - bottom;
  const max = niceTop(Math.max(0, ...slots.map((s) => s.total)));
  const pitch = plotW / slots.length;
  const gap = Math.min(2, pitch * 0.25);
  const bw = Math.max(1, pitch - gap);
  const y = (v: number) => top + plotH - (v / max) * plotH;
  const spike = spikeThreshold(slots);
  const ticks = axisTicks(slots, spec);
  const cur = active !== null ? slots[active] : null;

  return (
    <div className="adm-usage-chart" onMouseLeave={() => setActive(null)}>
      <div ref={box}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={`Volání za ${spec.label}`}>
        {[0, max / 2, max].map((t) => (
          <g key={t}>
            <line x1={left} x2={W - right} y1={y(t)} y2={y(t)} stroke="var(--z-line)" />
            <text x={left - 6} y={y(t) + 4} textAnchor="end" fontSize="11" fill="var(--z-muted)">
              {formatCount(t)}
            </text>
          </g>
        ))}
        {slots.map((s, i) => {
          const x = left + i * pitch + gap / 2;
          let acc = 0;
          const parts = order.filter((k) => (s.parts[k] ?? 0) > 0);
          return (
            <g key={s.t} opacity={active === null || active === i ? 1 : 0.55}>
              {parts.map((k, j) => {
                const v = s.parts[k];
                const y0 = y(acc);
                acc += v;
                const y1 = y(acc);
                const isTop = j === parts.length - 1;
                const h = Math.max(0, y0 - y1 - (isTop ? 0 : 1));
                const r = isTop ? Math.min(3, bw / 2, h) : 0;
                return <path key={k} d={barPath(x, y1, bw, h, r)} fill={colorOf(k)} />;
              })}
              {s.total >= spike ? <circle cx={x + bw / 2} cy={y(s.total) - 6} r="2.5" fill="var(--z-text)" aria-hidden="true" /> : null}
            </g>
          );
        })}
        {ticks.map((t) => (
          <text key={t.i} x={left + t.i * pitch + pitch / 2} y={H - 6} textAnchor="middle" fontSize="11" fill="var(--z-muted)">
            {t.label}
          </text>
        ))}
        {/* Hit targets: the whole column, wider than the bar. */}
        {slots.map((s, i) => (
          <rect
            key={`hit-${s.t}`}
            x={left + i * pitch}
            y={top}
            width={pitch}
            height={plotH}
            fill="transparent"
            onMouseEnter={() => setActive(i)}
            onClick={() => setActive(active === i ? null : i)}
          />
        ))}
      </svg>
      </div>
      {cur ? (
        <div
          className="adm-usage-tip"
          role="status"
          style={{ left: `${((left + (active ?? 0) * pitch + pitch / 2) / W) * 100}%`, transform: `translateX(${(active ?? 0) > slots.length / 2 ? "-100%" : "0"})` }}
        >
          <b>{slotLabel(cur.t, spec)}</b>
          <div className="adm-usage-tip-total">
            {formatCount(cur.total)} volání
          </div>
          {order.length > 1
            ? order
                .filter((k) => (cur.parts[k] ?? 0) > 0)
                .map((k) => (
                  <div key={k} className="adm-usage-tip-row">
                    <i style={{ background: colorOf(k) }} aria-hidden="true" />
                    <span>{label(k)}</span>
                    <span className="adm-mono">{formatCount(cur.parts[k])}</span>
                  </div>
                ))
            : null}
        </div>
      ) : null}
      <p className="adm-note">
        {spec.live ? "Data přibývají po 5 minutách. " : ""}
        {Number.isFinite(spike) ? `Tečka nad sloupcem značí nárůst: aspoň ${formatCount(spike)} volání (3× obvyklá hodnota).` : ""}
      </p>
    </div>
  );
}

/** A bar anchored to the baseline with rounded top corners. */
function barPath(x: number, y: number, w: number, h: number, r: number): string {
  if (h <= 0) return "";
  if (r <= 0) return `M${x},${y}h${w}v${h}h${-w}z`;
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}z`;
}

function CallerTable({
  rows,
  spec,
  focus,
  keys,
  colorOf,
  label,
  onFocus,
}: {
  rows: CallerRow[];
  spec: RangeSpec;
  focus: string | null;
  keys: string[];
  colorOf: (k: string) => string;
  label: (who: string) => { name: string; email: string };
  onFocus: (who: string) => void;
}) {
  if (rows.length === 0) return <p className="adm-empty">V tomto rozsahu nikdo nic nevolal.</p>;
  return (
    <div className="adm-table-wrap">
      <table className="adm-table">
        <thead>
          <tr>
            <th>Účet</th>
            <th className="r">Volání</th>
            {spec.daily ? null : <th className="r">Špička 5 min</th>}
            <th>Poslední</th>
            <th>Nejčastější nástroje</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const who = label(r.who);
            return (
              <tr
                key={r.who}
                tabIndex={0}
                aria-selected={focus === r.who}
                onClick={() => onFocus(r.who)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onFocus(r.who);
                  }
                }}
              >
                <td>
                  <div className="adm-usage-who">
                    <i style={{ background: keys.includes(r.who) ? colorOf(r.who) : OTHER_VAR }} aria-hidden="true" />
                    <div>
                      <div className="adm-who-name">{who.name}</div>
                      <div className="adm-who-mail">{who.email}</div>
                    </div>
                  </div>
                </td>
                <td className="r adm-mono">{formatCount(r.calls)}</td>
                {spec.daily ? null : (
                  <td className="r adm-mono" title={r.peak ? formatMoment(r.peak.t) : undefined}>
                    {r.peak ? formatCount(r.peak.calls) : "—"}
                    {r.peak ? <span className="adm-dim"> v {formatTime(r.peak.t)}</span> : null}
                  </td>
                )}
                <td className="adm-dim">{r.lastT ? formatMoment(r.lastT, spec.daily) : "—"}</td>
                <td className="adm-dim adm-usage-tools">
                  {r.tools
                    .slice(0, 3)
                    .map((t) => `${t.tool} ${formatCount(t.calls)}`)
                    .join(", ")}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
