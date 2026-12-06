"use client";

import { ArrowUp, BookOpenText, CalendarClock, Check, ExternalLink, Globe, type LucideIcon, ScrollText, Search } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "cn";

/**
 * What Dawmain does, shown instead of told: a question in a chat, the
 * lookups the assistant makes through the connector, and the answer with
 * its sources — three of them to switch between, one for each kind of
 * source. The provisions, decisions and counts are real, read through
 * Dawmain on 2026-12-05:
 *   - esbirka_get_text § 2933 of 89/2012; caselaw_search for the decisions
 *     citing it; caselaw_get_decision for 25 Cdo 972/2018, whose reasoning
 *     the quotation is from;
 *   - esbirka_get_text § 35 of 262/2006 as of 2020-03-01 and as of today;
 *   - sdeu_search for the Court of Justice's judgments citing Article 17 of
 *     Regulation 2016/679, with the links it returned.
 * The answers are shortened. A count is the state on that day.
 *
 * The parts of a conversation come in one after another (tw-animate-css),
 * and at once for anyone who prefers reduced motion. On a phone the example
 * is below the first screen, so it plays when it scrolls into view.
 */

interface Source {
  label: string;
  href?: string;
}

interface Scenario {
  id: string;
  tab: string;
  question: string;
  lookups: Array<{ icon: LucideIcon; source: string; text: string }>;
  answer: ReactNode;
  sources: Source[];
}

const CURIA = (docid: number) => `https://curia.europa.eu/juris/document/document.jsf?text=&docid=${docid}&doclang=CS`;

const SCENARIOS: Scenario[] = [
  {
    id: "judikatura",
    tab: "Judikatura",
    question: "Odpovídá majitel psa za škodu, i když mu pes utekl?",
    lookups: [
      { icon: ScrollText, source: "e-Sbírka", text: "§ 2933 občanského zákoníku, znění účinné dnes" },
      { icon: Search, source: "Judikatura", text: "11 rozhodnutí Nejvyššího soudu cituje § 2933" },
      { icon: BookOpenText, source: "Nejvyšší soud", text: "čtu celý rozsudek 25 Cdo 972/2018" },
    ],
    answer: (
      <>
        <strong className="font-semibold">Ano.</strong> Vlastník zvířete odpovídá objektivně, bez ohledu na zavinění – i
        tehdy, když se zvíře „zatoulalo nebo uprchlo“. Podle Nejvyššího soudu poškozenému „postačí prokázat, že v důsledku
        chování zvířete mu vznikla újma“.
      </>
    ),
    sources: [
      { label: "§ 2933 o. z." },
      {
        label: "NS 25 Cdo 972/2018",
        href: "https://rozhodnuti.nsoud.cz/Judikatura/judikatura_ns.nsf/WebSearch/727EEE5CFD9ABAFCC125842F00182A9E?openDocument",
      },
    ],
  },
  {
    id: "predpisy",
    tab: "Předpisy v čase",
    question: "Jak dlouhá mohla být zkušební doba v březnu 2020 a jak dlouhá je dnes?",
    lookups: [
      { icon: CalendarClock, source: "e-Sbírka", text: "§ 35 zákoníku práce, znění účinné 1. 3. 2020" },
      { icon: ScrollText, source: "e-Sbírka", text: "§ 35 zákoníku práce, znění účinné dnes" },
    ],
    answer: (
      <>
        <strong className="font-semibold">V březnu 2020</strong> nejvýše 3 měsíce, u vedoucího zaměstnance 6 měsíců.{" "}
        <strong className="font-semibold">Dnes</strong> nejvýše 4 měsíce, u vedoucího zaměstnance 8 měsíců – a za trvání
        ji lze písemnou dohodou dodatečně prodloužit.
      </>
    ),
    sources: [{ label: "§ 35 zák. práce · znění k 1. 3. 2020" }, { label: "§ 35 zák. práce · znění dnes" }],
  },
  {
    id: "eu",
    tab: "Právo EU",
    question: "Najdi rozsudky Soudního dvora EU, které citují čl. 17 GDPR.",
    lookups: [
      { icon: Globe, source: "Soudní dvůr EU", text: "rozsudky citující čl. 17 nařízení 2016/679" },
      { icon: Search, source: "InfoCuria", text: "nalezeno 26 věcí" },
    ],
    answer: (
      <>
        Článek 17 GDPR (právo na výmaz) cituje Soudní dvůr ve <strong className="font-semibold">26 věcech</strong>. Mezi
        nimi například NADA Austria (14. 7. 2026), Darashev (4. 6. 2026) a Agentsia po vpisvaniyata (4. 10. 2024).
      </>
    ),
    sources: [
      { label: "C-474/24", href: CURIA(323684) },
      { label: "C-312/24", href: CURIA(321766) },
      { label: "C-200/23", href: CURIA(290701) },
    ],
  },
];

/** One part of the conversation, arriving `delay` ms after it is shown. */
function Arrive({ delay, className, children }: { delay: number; className?: string; children: ReactNode }) {
  return (
    <div
      className={cn(
        "motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-2 motion-safe:duration-500 motion-safe:fill-mode-both",
        className,
      )}
      style={{ animationDelay: `${delay}ms` }}
    >
      {children}
    </div>
  );
}

const CHIP = "rounded-md border bg-muted/60 px-2 py-0.5 text-xs font-medium";

export function Demo() {
  const [active, setActive] = useState(SCENARIOS[0].id);
  const scenario = SCENARIOS.find((s) => s.id === active) ?? SCENARIOS[0];
  const answerAt = 800 + scenario.lookups.length * 550 + 150;
  // Where the example starts below the fold (a phone), the conversation waits for it to scroll into view and
  // arrives then: `waiting` hides it, `round` replays the arrival. In view from the start, it just plays.
  const figure = useRef<HTMLElement>(null);
  const [waiting, setWaiting] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    const el = figure.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    if (el.getBoundingClientRect().top < window.innerHeight) return;
    setWaiting(true);
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        setWaiting(false);
        setRound((n) => n + 1);
      },
      { threshold: 0.35 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <figure ref={figure} className="min-w-0">
      <div className="overflow-hidden rounded-2xl border bg-card shadow-[0_24px_60px_-28px_rgb(255_143_60/0.55),0_2px_6px_-2px_rgb(23_22_58/0.08)]">
        {/* The card's head is the choice of example: plain words, the chosen one underlined in the sun's colour. */}
        <div className="flex gap-5 border-b bg-muted/50 px-4" role="tablist" aria-label="Ukázky rešerše">
          {SCENARIOS.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={s.id === active}
              onClick={() => setActive(s.id)}
              className={cn(
                "-mb-px border-b-2 border-transparent py-2.5 text-[13px] font-medium whitespace-nowrap text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:underline",
                s.id === active && "border-sun-bottom text-foreground",
              )}
            >
              {s.tab}
            </button>
          ))}
        </div>

        {/* Keyed by the scenario: switching replays the arrival. The height holds the tallest one, so the page does not jump. */}
        <div
          key={`${scenario.id}-${round}`}
          className={cn("flex min-h-[19.5rem] flex-col gap-3.5 p-4", waiting && "invisible")}
          role="tabpanel"
        >
          <Arrive delay={100} className="max-w-[88%] self-end rounded-2xl rounded-br-md bg-primary px-3.5 py-2 text-sm leading-snug text-primary-foreground">
            {scenario.question}
          </Arrive>

          <ul className="flex flex-col gap-1.5">
            {scenario.lookups.map(({ icon: Icon, source, text }, i) => (
              <li key={text}>
                <Arrive delay={800 + i * 550} className="flex items-center gap-2.5 rounded-lg border bg-background px-2.5 py-1.5 text-[13px] leading-snug">
                  <Icon className="size-3.5 shrink-0 text-sun-bottom" />
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{source}</span>
                    <span className="text-muted-foreground"> · {text}</span>
                  </span>
                  <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                </Arrive>
              </li>
            ))}
          </ul>

          <Arrive delay={answerAt} className="flex flex-col gap-2.5 text-sm leading-relaxed">
            <p>{scenario.answer}</p>
            <p className="flex flex-wrap gap-1.5">
              {scenario.sources.map((source) =>
                source.href ? (
                  <a
                    key={source.label}
                    href={source.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(CHIP, "flex items-center gap-1 hover:border-input hover:bg-muted")}
                  >
                    {source.label}
                    <ExternalLink className="size-3 text-muted-foreground" />
                  </a>
                ) : (
                  <span key={source.label} className={CHIP}>
                    {source.label}
                  </span>
                ),
              )}
            </p>
          </Arrive>
        </div>

        <div className="border-t p-3" aria-hidden="true">
          <div className="flex items-center gap-2 rounded-xl border bg-background py-1.5 pr-1.5 pl-3 text-sm text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">Zeptejte se na judikaturu nebo předpis…</span>
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <ArrowUp className="size-4" />
            </span>
          </div>
        </div>
      </div>
    </figure>
  );
}
