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
 * The key to the cards, under the section's heading: the Czech courts are
 * searched in Dawmain's own copy, everything else is read live from the
 * official site at the time of the question.
 */
export function SourceLegend() {
  return (
    <ul className="flex flex-col gap-1.5 text-sm leading-relaxed text-foreground/75">
      <li className="flex gap-2.5">
        <Database className="mt-[5px] size-3.5 shrink-0 text-blue-700 dark:text-blue-300" aria-hidden="true" />
        <span>
          <strong className="font-semibold text-blue-700 dark:text-blue-300">Interní databáze.</strong> Rozhodnutí českých
          soudů má Dawmain ve vlastní kopii, kterou pravidelně aktualizuje. Šetří to weby soudů a hledání nezávisí na jejich
          výpadcích.
        </span>
      </li>
      <li className="flex gap-2.5">
        <span className="mx-[3px] mt-2 size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
        <span>
          <strong className="font-semibold text-foreground">Živě.</strong> Ostatní zdroje čte při každém dotazu přímo z
          jejich oficiálních databází. Tečka ukazuje, jestli jsou právě dostupné.
        </span>
      </li>
    </ul>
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
 * open Judikatura as "Interní databáze" in a blue-tinted box (the site's
 * own distinction), with how many decisions it holds — the total in the
 * heading, each court's count in its row; the rest show their status light.
 * What the two mean is said once, above the cards (SourceLegend).
 */
export function SourceCard({ group, className }: { group: DatabaseGroup; className?: string }) {
  const answers = useStatuses();
  const counts = useMirrorCounts();
  const rows = DATABASES.filter((db) => db.group === group);
  const mirrored = rows.filter((db) => db.mirror);
  const live = rows.filter((db) => !db.mirror);
  // All the decisions the mirror holds, in the box's heading; each court's share in its row.
  const total = mirrored.reduce((sum, db) => sum + ((db.mirror && counts?.[db.mirror]) || 0), 0);
  return (
    <section className={cn("flex flex-col overflow-hidden rounded-xl border bg-card shadow-xs", className)}>
      <h3 className="flex items-center gap-2 border-b px-4 py-2.5 text-[13px] font-medium text-muted-foreground">
        {group === "Slovensko" ? <img src="/flag-sk.svg" alt="" width={18} height={12} className="rounded-[2px]" /> : null}
        {GROUP_LABEL[group] ?? group}
      </h3>
      <TooltipProvider delayDuration={150}>
        {mirrored.length > 0 ? (
          <div className="m-3 rounded-lg border border-blue-600/30 bg-blue-600/[0.04] dark:border-blue-400/30 dark:bg-blue-400/[0.07]">
            <p className="mx-3 flex items-center gap-1.5 border-b border-blue-600/20 pt-2.5 pb-2 text-[13px] font-semibold text-blue-700 dark:border-blue-400/20 dark:text-blue-300">
              <Database className="size-3.5" />
              Interní databáze
              {counts === undefined ? (
                <Skeleton className="ml-auto h-4 w-28" />
              ) : total > 0 ? (
                <span className="ml-auto whitespace-nowrap tabular-nums">{total.toLocaleString("cs-CZ")} rozhodnutí</span>
              ) : null}
            </p>
            <ul className="px-3 py-0.5">
              {mirrored.map((db) => (
                <Row key={db.canaryId} db={db}>
                  {counts === undefined ? (
                    <Skeleton className="h-4 w-14" />
                  ) : db.mirror && counts[db.mirror] !== undefined ? (
                    <span className="text-[13px] whitespace-nowrap text-muted-foreground tabular-nums">
                      {counts[db.mirror]!.toLocaleString("cs-CZ")}
                      <span className="sr-only"> rozhodnutí</span>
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
      <a href={db.href} className="min-w-0 flex-1 truncate text-sm font-medium underline-offset-4 hover:underline">
        {db.label}
      </a>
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
