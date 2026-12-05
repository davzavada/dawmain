"use client";

import { Database, Globe, Landmark, type LucideIcon, Scale, ScrollText, Shield } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "cn";
import {
  DATABASES,
  formatTime,
  type DatabaseGroup,
  type DatabaseStatus,
  type MirrorCounts,
} from "@/src/mcp/databases";

/**
 * The source list and the header's summary in shadcn/ui. The data is the
 * site's own: DATABASES, GET /api/status and GET /api/status/mirror, read by
 * the browser after the page is up, as app/(site)/_source-status.tsx does.
 */

type Answers = Record<string, DatabaseStatus | null>;

let askedStatus: Promise<Answers> | undefined;
let askedCounts: Promise<MirrorCounts> | undefined;

function useStatuses(): Answers | undefined {
  const [answers, setAnswers] = useState<Answers>();
  useEffect(() => {
    askedStatus ??= fetch("/api/status")
      .then((r) => (r.ok ? r.json() : []))
      .catch(() => [])
      .then((body: unknown) => {
        const list = (Array.isArray(body) ? body : []) as DatabaseStatus[];
        return Object.fromEntries(DATABASES.map(({ canaryId }) => [canaryId, list.find((s) => s?.id === canaryId) ?? null]));
      });
    let live = true;
    askedStatus.then((a) => live && setAnswers(a));
    return () => {
      live = false;
    };
  }, []);
  return answers;
}

function useMirrorCounts(): MirrorCounts | undefined {
  const [counts, setCounts] = useState<MirrorCounts>();
  useEffect(() => {
    askedCounts ??= fetch("/api/status/mirror")
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({}))
      .then((body: unknown) => (body && typeof body === "object" && !Array.isArray(body) ? (body as MirrorCounts) : {}));
    let live = true;
    askedCounts.then((c) => live && setCounts(c));
    return () => {
      live = false;
    };
  }, []);
  return counts;
}

const DOT = {
  ok: "bg-emerald-500",
  down: "bg-rose-500",
  idle: "bg-zinc-300 dark:bg-zinc-600",
} as const;

/** The one-line summary of the checks, in the header on wide screens. */
export function StatusSummary() {
  const answers = useStatuses();
  let dot: keyof typeof DOT = "idle";
  let text = "Ověřuji zdroje…";
  if (answers) {
    const known = Object.values(answers).filter((s): s is DatabaseStatus => !!s && s.ok !== null && s.at !== null);
    if (known.length === 0) text = "Stav zdrojů neověřen";
    else {
      const up = known.filter((s) => s.ok).length;
      const total = DATABASES.length;
      const at = formatTime(Math.max(...known.map((s) => s.at!)));
      dot = up === total ? "ok" : "down";
      text = up === total ? `Všechny zdroje dostupné · ${at}` : `${up} z ${total} zdrojů dostupných · ${at}`;
    }
  }
  return (
    <span className="hidden items-center gap-2 text-[13px] whitespace-nowrap text-muted-foreground lg:flex">
      <span className={cn("size-[7px] rounded-full", DOT[dot])} aria-hidden="true" />
      {text}
    </span>
  );
}

/**
 * The decision count runs up from zero the first time this tab shows it
 * (about a second, easing out); a reload, a later visit in the same tab or
 * reduced motion shows it at once — as on app/(site)/_source-status.tsx.
 */
const COUNTED_KEY = "dm-counted";
const COUNT_MS = 1100;
let countedThisLoad: boolean | undefined;

function shouldCount(): boolean {
  if (countedThisLoad !== undefined) return countedThisLoad;
  let seen = false;
  try {
    seen = window.sessionStorage.getItem(COUNTED_KEY) === "1";
    window.sessionStorage.setItem(COUNTED_KEY, "1");
  } catch {
    seen = true; // no storage: no animation rather than one on every reload
  }
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  countedThisLoad = !seen && !reduced;
  return countedThisLoad;
}

function CountUp({ value }: { value: number }) {
  const [shown, setShown] = useState(() => (shouldCount() ? 0 : value));
  useEffect(() => {
    if (!shouldCount()) {
      setShown(value);
      return;
    }
    let frame = 0;
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / COUNT_MS);
      setShown(Math.round(value * (1 - Math.pow(1 - t, 3))));
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return shown.toLocaleString("cs-CZ");
}

/**
 * The site in numbers, under the home page's buttons: the decisions the
 * mirror holds (where the deployment has one and it answered), the
 * databases, the jurisdictions.
 */
export function Stats() {
  const counts = useMirrorCounts();
  const total = counts ? Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0) : undefined;
  const sources = DATABASES.filter((db) => db.group !== "Pro").length;
  const items: Array<{ value: ReactNode; label: string }> = [
    { value: String(sources), label: "oficiálních zdrojů" },
    { value: "ČR · SK · EU", label: "právo, které pokrývá" },
  ];
  if (total === undefined) items.unshift({ value: <Skeleton className="h-5 w-20" />, label: "rozhodnutí českých soudů" });
  else if (total > 0) items.unshift({ value: <CountUp value={total} />, label: "rozhodnutí českých soudů" });
  return (
    <dl className="grid grid-cols-3 gap-x-3 border-t pt-4 sm:flex sm:gap-x-10">
      {items.map((item) => (
        <div key={item.label} className="flex min-w-0 flex-col-reverse gap-0.5">
          <dt className="text-xs leading-snug text-muted-foreground">{item.label}</dt>
          <dd className="flex h-6 items-center text-[15px] font-semibold tracking-tight whitespace-nowrap tabular-nums sm:text-lg">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Each database's icon and tint, keyed by its canary id (the site's own pairing). */
const LOOK: Record<string, { icon: LucideIcon; tint: string }> = {
  ns: { icon: Landmark, tint: "text-indigo-700 bg-indigo-500/10 dark:text-indigo-300" },
  nss: { icon: Scale, tint: "text-teal-700 bg-teal-500/10 dark:text-teal-300" },
  nalus: { icon: Shield, tint: "text-rose-700 bg-rose-500/10 dark:text-rose-300" },
  justice: { icon: Landmark, tint: "text-zinc-600 bg-zinc-500/10 dark:text-zinc-300" },
  curia: { icon: Globe, tint: "text-blue-700 bg-blue-500/10 dark:text-blue-300" },
  "esbirka-api": { icon: ScrollText, tint: "text-green-700 bg-green-500/10 dark:text-green-300" },
  psp: { icon: Landmark, tint: "text-amber-700 bg-amber-500/10 dark:text-amber-300" },
  "cellar-sparql": { icon: Globe, tint: "text-blue-700 bg-blue-500/10 dark:text-blue-300" },
  "slovlex-zbierka": { icon: ScrollText, tint: "text-green-700 bg-green-500/10 dark:text-green-300" },
  "slovlex-lp": { icon: ScrollText, tint: "text-zinc-600 bg-zinc-500/10 dark:text-zinc-300" },
  "slovlex-sudy": { icon: Landmark, tint: "text-indigo-700 bg-indigo-500/10 dark:text-indigo-300" },
};

const GROUP_LABEL: Partial<Record<DatabaseGroup, string>> = { Předpisy: "Právní předpisy" };

/**
 * One group of databases as a card. The courts the case-law mirror holds
 * open Judikatura as "Interní databáze", with how many decisions each holds;
 * the rest show their status light.
 */
export function SourceCard({ group, className }: { group: DatabaseGroup; className?: string }) {
  const answers = useStatuses();
  const counts = useMirrorCounts();
  const rows = DATABASES.filter((db) => db.group === group);
  const mirrored = rows.filter((db) => db.mirror);
  const live = rows.filter((db) => !db.mirror);
  return (
    <section className={cn("flex flex-col overflow-hidden rounded-xl border bg-card shadow-xs", className)}>
      <h3 className="flex items-center gap-2 border-b px-4 py-2.5 text-[13px] font-medium text-muted-foreground">
        {group === "Slovensko" ? <img src="/flag-sk.svg" alt="" width={18} height={12} className="rounded-[2px]" /> : null}
        {GROUP_LABEL[group] ?? group}
      </h3>
      <TooltipProvider delayDuration={150}>
        {mirrored.length > 0 ? (
          <div className="border-b bg-muted/40">
            <p className="flex items-center gap-1.5 px-4 pt-3 text-[13px] font-medium">
              <Database className="size-3.5 text-sun-bottom" />
              Interní databáze
            </p>
            <p className="px-4 pt-1 pb-1 text-[13px] leading-normal text-muted-foreground">
              Rozhodnutí českých soudů hledá Dawmain ve vlastní, pravidelně aktualizované kopii.
            </p>
            <ul className="px-4 pb-1">
              {mirrored.map((db) => (
                <Row key={db.canaryId} db={db}>
                  {counts === undefined ? (
                    <Skeleton className="h-4 w-24" />
                  ) : db.mirror && counts[db.mirror] !== undefined ? (
                    <span className="text-[13px] whitespace-nowrap text-muted-foreground tabular-nums">
                      {counts[db.mirror]!.toLocaleString("cs-CZ")} rozhodnutí
                    </span>
                  ) : (
                    <StateDot loading={answers === undefined} status={answers?.[db.canaryId] ?? null} />
                  )}
                </Row>
              ))}
            </ul>
          </div>
        ) : null}
        {live.length > 0 ? (
          <ul className="flex-1 px-4 py-0.5">
            {live.map((db) => (
              <Row key={db.canaryId} db={db}>
                <StateDot loading={answers === undefined} status={answers?.[db.canaryId] ?? null} />
              </Row>
            ))}
          </ul>
        ) : null}
      </TooltipProvider>
    </section>
  );
}

function Row({ db, children }: { db: (typeof DATABASES)[number]; children: ReactNode }) {
  const look = LOOK[db.canaryId] ?? { icon: ScrollText, tint: "text-zinc-600 bg-zinc-500/10" };
  const Icon = look.icon;
  return (
    <li className="flex items-center gap-3 border-b border-border/60 py-1.5 last:border-b-0">
      <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-md", look.tint)}>
        <Icon className="size-4" />
      </span>
      <div className="grid min-w-0 flex-1 leading-tight">
        <a href={db.href} className="truncate text-sm font-medium underline-offset-4 hover:underline">
          {db.label}
        </a>
        <span className="truncate text-xs text-muted-foreground">{new URL(db.href).host}</span>
      </div>
      {children}
    </li>
  );
}

/** The status as a light; the words (and the time of the check) in the tooltip and for screen readers. */
function StateDot({ loading, status }: { loading: boolean; status: DatabaseStatus | null }) {
  if (loading) return <span className={cn("mr-1 size-2 animate-pulse rounded-full", DOT.idle)} aria-hidden="true" />;
  const known = status !== null && status.ok !== null && status.at !== null;
  const label = !known ? "neověřeno" : status.ok ? "dostupné" : (status.detail ?? "nedostupné");
  const text = known ? `${label} · ${formatTime(status.at!)}` : label;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex size-6 items-center justify-center" tabIndex={0}>
          <span className={cn("size-2 rounded-full", !known ? DOT.idle : status.ok ? DOT.ok : DOT.down)} aria-hidden="true" />
          <span className="sr-only">{text}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="left">{text}</TooltipContent>
    </Tooltip>
  );
}
