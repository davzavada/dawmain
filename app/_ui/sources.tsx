"use client";

import { Database, FileText, Fingerprint, Gavel, Globe, Landmark, LockKeyhole, type LucideIcon, Scale, ScrollText, Shield, Stamp } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "cn";
import {
  type Country,
  DATABASES,
  formatTime,
  GUIDANCE_FIELDS,
  MIRROR_UNIT,
  type DatabaseStatus,
  type MirrorCounts,
} from "@/src/mcp/databases";

/**
 * The source list. The data: DATABASES,
 * GET /api/status and GET /api/status/mirror, read by the browser after the
 * page is up.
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

/**
 * A count that runs up from zero (about a second, easing out) when it
 * scrolls into view, once per page load. Shown at once for anyone who
 * prefers reduced motion, and where the browser cannot watch for it.
 */
const COUNT_MS = 1100;

function CountUp({ value }: { value: number }) {
  const el = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const node = el.current;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    if (!node || still || typeof IntersectionObserver === "undefined") {
      setShown(value);
      return;
    }
    let frame = 0;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        const start = performance.now();
        const step = (now: number) => {
          const t = Math.min(1, (now - start) / COUNT_MS);
          setShown(Math.round(value * (1 - Math.pow(1 - t, 3))));
          if (t < 1) frame = requestAnimationFrame(step);
        };
        frame = requestAnimationFrame(step);
      },
      { threshold: 0.6 },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [value]);
  return <span ref={el}>{shown.toLocaleString("cs-CZ")}</span>;
}

/**
 * The key to the cards, under the section's heading, a few words each: what
 * Dawmain holds in its own copy, and what is read live at the time of the question.
 */
export function SourceLegend() {
  return (
    <ul className="flex flex-col gap-x-6 gap-y-1 text-[13px] leading-relaxed text-muted-foreground sm:flex-row sm:flex-wrap">
      <li className="flex items-center gap-2">
        <Database className="size-3.5 shrink-0 text-blue-700 dark:text-blue-300" aria-hidden="true" />
        <span>
          <strong className="font-semibold text-blue-700 dark:text-blue-300">Interní databáze</strong> – vlastní kopie,
          průběžně aktualizovaná
        </span>
      </li>
      <li className="flex items-center gap-2">
        <span className="mx-[3px] size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
        <span>
          <strong className="font-semibold text-foreground">Živě</strong> – čte se při dotazu, tečka ukazuje dostupnost
        </span>
      </li>
    </ul>
  );
}

/** Each database's icon, keyed by its canary id. The icons stay neutral; colour is for the mirror's frame. */
const LOOK: Record<string, LucideIcon> = {
  ns: Landmark,
  nss: Scale,
  nalus: Shield,
  justice: Landmark,
  infosoud: Gavel,
  curia: Globe,
  "esbirka-api": ScrollText,
  psp: Landmark,
  odok: FileText,
  "cellar-sparql": Globe,
  "slovlex-zbierka": ScrollText,
  "slovlex-lp": ScrollText,
  "slovlex-sudy": Landmark,
};

/** Each country's flag, beside its card's heading (public/flag-*.svg). */
const FLAG: Record<Country, string> = { Česko: "/flag-cz.svg", EU: "/flag-eu.svg", Slovensko: "/flag-sk.svg" };

/** A row of "Interní databáze": its link and how many items the mirror holds of it. */
interface HeldRow {
  key: string;
  label: string;
  title?: string;
  href: string;
  icon: LucideIcon;
  count: number | undefined;
  unit: string;
  /** Shown when the count is missing: the database's status light. */
  fallback: ReactNode;
}

/**
 * One country as a card, with its flag: what the mirror holds in the
 * blue-tinted "Interní databáze" box (the site's own distinction), each
 * under its kind (judikatura, předpisy a legislativa) with how
 * many items it holds; below it what is read live, each with its status
 * light. What the two mean is said once, above the cards (SourceLegend).
 * `wide`: the kinds side by side (the Czech card spans both columns).
 */
export function CountryCard({ country, wide = false, className }: { country: Country; wide?: boolean; className?: string }) {
  const answers = useStatuses();
  const counts = useMirrorCounts();
  const rows = DATABASES.filter((db) => db.group === country);
  const live = rows.filter((db) => !db.mirror);
  const kinds = new Map<string, HeldRow[]>();
  for (const db of rows) {
    if (!db.mirror) continue;
    const list = kinds.get(db.kind ?? "") ?? [];
    list.push({
      key: db.canaryId,
      label: db.label,
      href: db.href,
      icon: LOOK[db.canaryId] ?? ScrollText,
      count: counts?.[db.mirror],
      unit: MIRROR_UNIT[db.mirror],
      fallback: <StateDot loading={answers === undefined} status={answers?.[db.canaryId] ?? null} />,
    });
    kinds.set(db.kind ?? "", list);
  }
  const groups = [...kinds.entries()];
  return (
    <section className={cn("flex flex-col overflow-hidden rounded-xl border bg-card shadow-xs", className)}>
      <h3 className="flex items-center gap-2 border-b px-4 py-2.5 text-[13px] font-medium text-muted-foreground">
        <img src={FLAG[country]} alt="" width={18} height={12} className="rounded-[2px] ring-1 ring-border/60" />
        {country}
      </h3>
      <TooltipProvider delayDuration={150}>
        {groups.length > 0 ? (
          <div className="m-3 rounded-lg border border-blue-600/30 bg-blue-600/[0.04] dark:border-blue-400/30 dark:bg-blue-400/[0.07]">
            <div className="mx-3 flex items-center gap-1.5 border-b border-blue-600/20 pt-2.5 pb-2 text-[13px] font-semibold text-blue-700 dark:border-blue-400/20 dark:text-blue-300">
              <Database className="size-3.5" />
              Interní databáze
            </div>
            <div className={cn("grid gap-x-6 px-3", wide && "md:grid-cols-2")}>
              {groups.map(([kind, list]) => (
                <HeldGroup key={kind} kind={kind} rows={list} loading={counts === undefined} sideBySide={wide} />
              ))}
            </div>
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

/**
 * One kind inside "Interní databáze": its heading, with the total when all
 * its rows count the same thing ("1 234 567 rozhodnutí"), and its rows, each
 * with its count (its unit too when the kind mixes them). `sideBySide`: the
 * kinds stand in columns on a wide screen, with no line between them.
 */
function HeldGroup({ kind, rows, loading, sideBySide }: { kind: string; rows: HeldRow[]; loading: boolean; sideBySide: boolean }) {
  const oneUnit = rows.every((r) => r.unit === rows[0]!.unit);
  const total = rows.reduce((sum, r) => sum + (r.count ?? 0), 0);
  return (
    <div className={cn("border-b border-border/60 py-2 last:border-b-0", sideBySide && "md:border-b-0")}>
      {kind ? (
        <p className="flex items-center pt-0.5 pb-1 text-xs font-medium text-muted-foreground">
          {kind}
          {oneUnit && total > 0 ? (
            <span className="ml-auto whitespace-nowrap tabular-nums">
              <CountUp value={total} /> {rows[0]!.unit}
            </span>
          ) : null}
        </p>
      ) : null}
      <ul>
        {rows.map((r) => {
          const Icon = r.icon;
          return (
            <li key={r.key} className="flex items-center gap-3 py-1.5">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                <Icon className="size-4" />
              </span>
              <a href={r.href} title={r.title} className="min-w-0 flex-1 truncate text-sm font-medium underline-offset-4 hover:underline">
                {r.label}
                {r.title ? <span className="sr-only"> ({r.title})</span> : null}
              </a>
              {loading ? (
                <Skeleton className="h-4 w-12" />
              ) : r.count !== undefined ? (
                <span className="text-[13px] whitespace-nowrap text-muted-foreground tabular-nums">
                  <CountUp value={r.count} />
                  <span className={cn(oneUnit && "sr-only")}> {r.unit}</span>
                </span>
              ) : (
                r.fallback
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Each field's icon in the guidance card, neutral like the databases' own. */
const FIELD_LOOK: Record<string, LucideIcon> = {
  "Osobní údaje": Fingerprint,
  "Duševní vlastnictví": Stamp,
  "Kybernetická bezpečnost": LockKeyhole,
};

/**
 * The authorities' guidance (metodiky, stanoviska, guidelines) as a card
 * across both columns: all of it is the mirror's own copy, so the whole card
 * is one "Interní databáze" box, the authorities side by side under their
 * field. The heading carries how many documents the mirror holds, each row
 * its authority's share; without an answer from the mirror the rows stand
 * without numbers.
 */
export function GuidanceCard({ className }: { className?: string }) {
  const counts = useMirrorCounts();
  const held = counts?.guidance;
  const total = GUIDANCE_FIELDS.reduce((sum, f) => sum + f.authorities.reduce((s, a) => s + (held?.[a.source] ?? 0), 0), 0);
  return (
    <section className={cn("flex flex-col overflow-hidden rounded-xl border bg-card shadow-xs", className)}>
      <h3 className="flex items-center gap-2 border-b px-4 py-2.5 text-[13px] font-medium text-muted-foreground">
        Metodiky a stanoviska úřadů
      </h3>
      <div className="m-3 rounded-lg border border-blue-600/30 bg-blue-600/[0.04] dark:border-blue-400/30 dark:bg-blue-400/[0.07]">
        <div className="mx-3 flex items-center gap-1.5 border-b border-blue-600/20 pt-2.5 pb-2 text-[13px] font-semibold text-blue-700 dark:border-blue-400/20 dark:text-blue-300">
          <Database className="size-3.5" />
          Interní databáze
          {counts === undefined ? (
            <Skeleton className="ml-auto h-4 w-28" />
          ) : total > 0 ? (
            <span className="ml-auto whitespace-nowrap tabular-nums">
              <CountUp value={total} /> dokumentů
            </span>
          ) : null}
        </div>
        <div className="grid gap-x-6 px-3 md:grid-cols-3">
          {GUIDANCE_FIELDS.map(({ field, authorities }) => {
            const Icon = FIELD_LOOK[field] ?? ScrollText;
            return (
              <div key={field} className="border-b border-border/60 py-2 last:border-b-0 md:border-b-0">
                <p className="pt-0.5 pb-1 text-xs font-medium text-muted-foreground">{field}</p>
                <ul>
                  {authorities.map((a) => (
                    <li key={a.source} className="flex items-center gap-3 py-1.5">
                      <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                        <Icon className="size-4" />
                      </span>
                      <a
                        href={a.href}
                        title={a.name}
                        className="min-w-0 flex-1 truncate text-sm font-medium underline-offset-4 hover:underline"
                      >
                        {a.label}
                        <span className="sr-only"> ({a.name})</span>
                      </a>
                      {counts === undefined ? (
                        <Skeleton className="h-4 w-10" />
                      ) : held?.[a.source] !== undefined ? (
                        <span className="text-[13px] whitespace-nowrap text-muted-foreground tabular-nums">
                          <CountUp value={held[a.source]!} />
                          <span className="sr-only"> dokumentů</span>
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function Row({ db, children }: { db: (typeof DATABASES)[number]; children: ReactNode }) {
  const Icon = LOOK[db.canaryId] ?? ScrollText;
  return (
    <li className="flex items-center gap-3 border-b border-border/60 py-1.5 last:border-b-0">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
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
  const text = known ? `${label}, ověřeno ${formatTime(status.at!)}` : label;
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
