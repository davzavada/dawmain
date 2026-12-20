import {
  fragmentText,
  type AmendingAct,
  type ContextPart,
  type EsbirkaContext,
  type EsbirkaOverview,
  type SectionChange,
  type SectionContext,
  type WordingOrigin,
} from "@/src/sources/esbirka";
import { snippet } from "@/src/sources/shared/text";

/**
 * The lines esbirka_get_text and esbirka_get_act put above the text from the
 * database's copy of e-Sbírka (src/mirror/api/esbirka-context.ts): since when
 * a § reads as it does, which acts made that wording, their transitional
 * provisions, what a later wording changes, and where a § that is not there
 * is to be found. The audit of 12/2026 found the data stored and unread: a
 * research on the Labour Code's amendment of 2025 took five calls and the
 * amending act's number from the model's memory.
 *
 * Every sentence here is one the data carry for every act, so each speaks
 * of what the data are:
 *
 * - the act's WORDINGS in e-Sbírka, not "the act". A provision whose
 *   effectiveness is put off stands in the wording before the act takes
 *   effect, is left out of the wordings after it and comes back on its own
 *   day (§ 5 of zákon č. 12/2020 Sb.: out from 2020-02-01, back 2022-02-01
 *   with the promulgated text; § 41 odst. 2 of 269/2021 Sb.). "It left the
 *   act", "it came into the act" would be false of it; "the wordings from
 *   that day do not have it" is true of it and of a repealed § alike;
 * - a link between an amending act and a WORDING, not a §. The one act
 *   linked to a wording need not be what changed the §: the wording of
 *   269/2021 Sb. from 2025-01-01 is linked to 123/2024 Sb., which touched
 *   § 36, while § 41 changed that day by the act's own delayed
 *   effectiveness. So the sentence about the acts always says it is about
 *   the wording;
 * - a wording that is read, not today's law: of a past wording nothing is
 *   said in a tense that reaches to today.
 *
 * Where the copy does not answer, there are no lines. All pure.
 */

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A sentence's full stop — not a second one after "120/2025 Sb.". */
const stop = (text: string): string => (text.endsWith(".") ? text : `${text}.`);

/**
 * Whether the context is of the very text that was read: the §'s fragments
 * in the copy, rendered as the read renders them, against the text of the
 * answer. They part ways for a § number an annex repeats, or when the copy
 * changed between the two reads — then nothing is said of that §. Pure.
 */
export function sameProvision(section: SectionContext, text: string): boolean {
  if (!section.parts) return false;
  return squash(section.parts.map((part) => fragmentText(part.xhtml)).join("\n")) === squash(text);
}

/** How e-Sbírka's subtype of an act reads in a citation; an act of another subtype is cited by its number alone. */
const ACT_KINDS: Record<string, string> = {
  ZAKON: "zákon",
  ZAKONUST: "ústavní zákon",
  VYHLASKA: "vyhláška",
  NARIZENI: "nařízení vlády",
  OPATRSEN: "zákonné opatření",
  NALEZ: "nález Ústavního soudu",
};

/** "zákon č. 120/2025 Sb." Pure. */
export function amendingActName(act: AmendingAct): string {
  const kind = act.subtype ? ACT_KINDS[act.subtype] : undefined;
  return `${kind ? `${kind} ` : ""}č. ${act.citation}`;
}

/** `{year: 2025, number: 120}` — the arguments that read an act; null for one the tool's number cannot name. Pure. */
function readArguments(act: AmendingAct, section?: string): string | null {
  const [collection, year, number] = act.id.split("/");
  if (!/^\d+$/.test(number ?? "")) return null;
  return `{${collection === "sb" ? "" : `collection: "${collection}", `}year: ${year}, number: ${Number(number)}${section ? `, section: ${JSON.stringify(section)}` : ""}}`;
}

/**
 * Which acts made a wording, as a sentence about "that wording of the act".
 * One act: named, with the word that the link is to the wording — the § may
 * have changed that day by the act's own delayed effectiveness instead.
 * Several: all named, with the word that the data do not say which of them
 * changed the §, if any. Some of e-Sbírka's links to the wording left out
 * as not borne out by its own dates: the rest named as some of its makers,
 * never as the one. Null when no act is known. Pure.
 */
export function originSentence(origin: WordingOrigin | undefined, shown: string): string | null {
  if (!origin?.acts.length) return null;
  const names = origin.acts.map(amendingActName).join(", ");
  if (origin.doubtful > 0) {
    return `Among the acts that created that wording of the act: ${names} — e-Sbírka links ${origin.doubtful} more to it that its own dates do not confirm (left out), so which act changed ${shown} is not certain.`;
  }
  if (origin.acts.length === 1) return `That wording of the act was created by ${names} (e-Sbírka links the act to the wording, not to ${shown}).`;
  return stop(`That wording of the act was created by ${origin.acts.length} amending acts — which of them changed ${shown}, if any, e-Sbírka does not say: ${names}`);
}

/** Amending acts whose transitional provisions get a line of their own, at most. */
const MAX_TRANSITIONAL_LINES = 3;

/**
 * One line for each amending act that carries transitional provisions to the
 * act read, with the call that reads them. They are not in the consolidated
 * text, and they decide which wording governs a fact that straddles the
 * amendment. The article is named only where e-Sbírka marks it. Pure.
 */
export function transitionalLines(origin: WordingOrigin | undefined): string[] {
  const acts = (origin?.acts ?? []).filter((act) => act.transitional);
  const lines = acts.slice(0, MAX_TRANSITIONAL_LINES).map((act) => {
    const name = amendingActName(act);
    const { articles, exact } = act.transitional!;
    const call = (section?: string) => {
      const args = readArguments(act, section);
      return args ? `: esbirka_get_text ${args}` : "";
    };
    const Name = name.charAt(0).toUpperCase() + name.slice(1);
    if (exact) return `${Name} carries transitional provisions to this act, in its ${articles[0]}${call(articles[0])}.`;
    if (articles.length) {
      return `${Name} carries transitional provisions to this act; its transitional articles are ${articles.join(", ")} (which of them concerns this act the data do not say)${call(articles.join(", "))}.`;
    }
    return `${Name} carries transitional provisions to this act (e-Sbírka does not mark where in it)${call()}.`;
  });
  if (acts.length > MAX_TRANSITIONAL_LINES) {
    lines.push(stop(`Transitional provisions to this act are also in ${acts.slice(MAX_TRANSITIONAL_LINES).map(amendingActName).join(", ")}`));
  }
  return lines;
}

/** Earlier changes listed at most; the older ones are counted. */
const MAX_CHANGES_LISTED = 15;

/** What happened on a day that was not a change of text — said of the wordings, which is all the data show (see above). */
const CHANGE_KINDS = { inserted: "enters the wordings", removed: "leaves the wordings" } as const;

/** "2008-01-01, 2012-01-01 (enters the wordings)" — the days a § changed, with what happened where it was not a change of text. Pure. */
function changeDates(changes: SectionChange[]): string {
  const shown = changes.slice(-MAX_CHANGES_LISTED);
  const list = shown.map((change) => (change.kind === "changed" ? change.from : `${change.from} (${CHANGE_KINDS[change.kind]})`)).join(", ");
  return changes.length > shown.length ? `${changes.length - shown.length} before ${shown[0].from}, then ${list}` : list;
}

/** One changed fragment as the reader meets it: its designation and its text. Pure. */
function partLine(part: ContextPart): string {
  const text = fragmentText(part.xhtml);
  const label = part.kind === "Nadpis_pod" || part.kind === "Nadpis_nad" ? `${part.cite ? `${part.cite}, ` : ""}heading` : part.cite;
  return label ? `  ${label}: ${text}` : `  ${text}`;
}

export interface ContextOptions {
  /** The day in Prague. */
  today: string;
  /** The wording read (its span decides whether it is today's, a past one, or one to come). */
  version: { from?: string; to?: string | null } | null;
  /** The last start of a published wording of the act — from the context. */
  lastFrom: string;
  /**
   * The act is repealed as of `today`. e-Sbírka left the last wording of a few
   * such acts open (zákon č. 218/2002 Sb.; 12 acts in 12/2026), so the span
   * alone would take that wording for today's law.
   */
  repealed?: boolean;
}

/**
 * The lines about one provision that was read, in the order a reader needs
 * them: since when it reads this way (with the acts that made that wording
 * and their transitional provisions), then how it stands against today's
 * wording or against the wordings to come. `shown` is "§ 52" or "čl. 10".
 * `future` says whether the second group was written — the caller's own
 * future-version warning is then left out. Pure.
 */
export function contextLines(section: SectionContext, shown: string, options: ContextOptions): { lines: string[]; future: boolean } {
  const lines: string[] = [];
  const { today, version } = options;
  const since = section.since;
  if (!since) return { lines, future: false };

  // 1–3: since when, by which acts, with which transitional provisions. Of a wording that has ended ("has read
  // this way since" would reach to today, and § 52 of the Labour Code read for 2012 does not read so today) the
  // same is said without a tense: where this text dates from.
  const earlier = section.earlier?.length ? ` Earlier changes: ${changeDates(section.earlier)}.` : "";
  const ahead = since.from > today;
  const readIsPast = Boolean(version?.to && version.to < today) || Boolean(options.repealed);
  const readIsAhead = !readIsPast && Boolean(version?.from && version.from > today);
  if (since.first) {
    lines.push(
      readIsPast
        ? `${shown} reads here as in the act's first wording in e-Sbírka (${since.from}): no wording up to this one changed it.`
        : `${shown} has read this way since the act's first wording in e-Sbírka (${since.from}): no wording up to this one changed it.`,
    );
  } else {
    const origin = originSentence(section.origin, shown);
    const opening = since.inserted
      ? `${shown} is in the act's wordings from ${since.from} — the wording before that day does not have it${ahead ? "" : readIsPast ? " — and reads here as in that wording" : " — and has read this way since"}.`
      : readIsPast
        ? `This text of ${shown} dates from the wording of ${since.from}.`
        : `${shown} ${ahead ? `reads this way from ${since.from}` : `has read this way since ${since.from}`}.`;
    lines.push(`${opening}${origin ? ` ${origin}` : ""}${earlier}`);
    lines.push(...transitionalLines(section.origin));
  }

  // 4–5: against today's wording, and against the wordings to come.
  const after = section.after ?? [];
  const past = after.filter((change) => change.from <= today);
  const coming = after.filter((change) => change.from > today);
  if (readIsAhead) {
    if (section.today === "same") lines.push(`${shown} reads the same in the wording in force today.`);
    if (section.today === "differs") lines.push(`${shown} reads differently in the wording in force today (omit 'date' to read that one).`);
    if (section.today === "gone") lines.push(`${shown} is not in the wording in force today.`);
    if (coming.length) lines.push(`A later published wording changes it again on ${changeDates(coming)}.`);
    return { lines, future: true };
  }
  if (readIsPast) {
    const removed = [...past].reverse().find((change) => change.kind === "removed");
    if (section.today === "same") lines.push(`${shown} reads the same in the wording in force today.`);
    else if (section.today === "differs") lines.push(`${shown} reads DIFFERENTLY today: after this wording it changed on ${changeDates(past)}. Omit 'date' to read today's wording.`);
    else if (section.today === "gone" && removed) lines.push(`${shown} is NOT in the wording in force today: the wordings from ${removed.from} on do not have it${past.length > 1 ? ` (after this wording: ${changeDates(past)})` : ""}.`);
    else if (section.today === undefined && past.length) lines.push(`After this wording ${shown} changed on ${changeDates(past)}.`);
    if (coming.length) lines.push(`A published wording not yet in force changes it on ${changeDates(coming)} — read it with date: "${coming[0].from}".`);
    return { lines, future: true };
  }
  // The wording in force today.
  const next = coming[0];
  if (!next) {
    if (options.lastFrom > today) lines.push(`The future wordings already published (the last takes effect ${options.lastFrom}) leave ${shown} as it is.`);
    return { lines, future: true };
  }
  const origin = originSentence(section.nextOrigin, shown);
  const again = coming.length > 1 ? ` It changes again on ${changeDates(coming.slice(1))}.` : "";
  if (next.kind === "removed") {
    lines.push(`⚠ The wording from ${next.from} (already published) no longer has ${shown}.${origin ? ` ${origin}` : ""}${again}`);
  } else if (section.nextParts) {
    const dropped = section.nextDropped?.length ? `\n  No longer there: ${section.nextDropped.join(", ")}.` : "";
    const parts = section.nextParts.map(partLine).join("\n");
    lines.push(
      `⚠ ${shown} changes on ${next.from} (a wording already published).${origin ? ` ${origin}` : ""}${again} ${
        parts ? `From ${next.from} its changed parts read (the rest stays as below):\n${parts}${dropped}` : `From ${next.from}:${dropped}`
      }`,
    );
  } else {
    lines.push(`⚠ ${shown} changes on ${next.from} (a wording already published) — read the new wording with date: "${next.from}".${origin ? ` ${origin}` : ""}${again}`);
  }
  lines.push(...transitionalLines(section.nextOrigin));
  return { lines, future: true };
}

/**
 * The same facts about one provision as one clause, for a read of several
 * provisions: what follows "§ 2288, § 2289: ". Provisions that share the
 * clause share the line (groupedContextLines) — a range of ten §§ unchanged
 * since the act's first wording gets one line, not ten. The earlier changes
 * and the call for the transitional provisions are left to a read of the
 * single §. Pure.
 */
export function contextClause(section: SectionContext, options: ContextOptions): string | null {
  const since = section.since;
  if (!since) return null;
  const { today, version } = options;
  const parts: string[] = [];
  // As in contextLines: of a wording that has ended, no tense that reaches to today.
  const readIsPast = Boolean(version?.to && version.to < today) || Boolean(options.repealed);
  if (since.first) parts.push(readIsPast ? `as in the act's first wording in e-Sbírka (${since.from})` : `unchanged since the act's first wording in e-Sbírka (${since.from})`);
  else {
    const origin = section.origin;
    const names = origin?.acts.map(amendingActName).join(", ");
    const made = !origin?.acts.length
      ? ""
      : origin.doubtful > 0
        ? ` (among the acts that created that wording of the act: ${names}; e-Sbírka's other links to it are not confirmed by its dates)`
        : origin.acts.length === 1
          ? ` (that wording of the act was created by ${names} — a link to the wording, not to the provision)`
          : ` (that wording of the act was created by ${origin.acts.length} amending acts, the data do not say which changed the provision, if any: ${names})`;
    parts.push(`${since.inserted ? (readIsPast ? "in the act's wordings from" : "in the act's wordings and unchanged since") : readIsPast ? "this text from the wording of" : "this wording since"} ${since.from}${made}`);
    const transitional = (origin?.acts ?? []).filter((act) => act.transitional);
    if (transitional.length) {
      parts.push(`transitional provisions to this act in ${transitional.map((act) => `${amendingActName(act)}${act.transitional!.exact ? `, ${act.transitional!.articles[0]}` : ""}`).join("; ")}`);
    }
  }
  const after = section.after ?? [];
  const past = after.filter((change) => change.from <= today);
  const coming = after.filter((change) => change.from > today);
  if (!readIsPast && version?.from && version.from > today) {
    if (section.today === "same") parts.push("the same in the wording in force today");
    if (section.today === "differs") parts.push("different in the wording in force today");
    if (section.today === "gone") parts.push("not in the wording in force today");
  } else if (readIsPast) {
    if (section.today === "same") parts.push("the same today");
    else if (section.today === "differs") parts.push(`DIFFERENT today (changed ${changeDates(past)})`);
    else if (section.today === "gone") parts.push(`NOT in the wording in force today (after this wording: ${changeDates(past)})`);
    else if (past.length) parts.push(`changed after this wording on ${changeDates(past)}`);
    if (coming.length) parts.push(`a published wording not yet in force changes it on ${changeDates(coming)}`);
  } else if (coming.length) {
    parts.push(
      coming[0].kind === "removed"
        ? `⚠ not in the wording from ${coming[0].from} (already published)`
        : `⚠ changes on ${coming[0].from} (a wording already published — read it with date: "${coming[0].from}")`,
    );
  } else if (options.lastFrom > today) {
    parts.push("left as it is by the future wordings already published");
  }
  return parts.join("; ");
}

/** "§ 2288, § 2289: unchanged since …" — one line for the provisions that share a clause, in the order read. Pure. */
export function groupedContextLines(clauses: Array<{ shown: string; clause: string }>): string[] {
  const groups = new Map<string, string[]>();
  for (const { shown, clause } of clauses) groups.set(clause, [...(groups.get(clause) ?? []), shown]);
  return [...groups].map(([clause, labels]) => stop(`${labels.join(", ")}: ${clause}`));
}

/** Runs of wordings named at most for a § that is not there. */
const MAX_RUNS = 3;

/**
 * Where a § that the wording read does not have is to be found: the last
 * wording before it that has the §, the first after it, or that no
 * consolidated wording of the act has it. The answer used to be "not found …
 * fragment page 8", and a research then called a repealed § non-existent
 * (audit 12/2026: § 2240 and § 1830a of the Civil Code). Said of the
 * wordings, not of the act: a § whose effectiveness is put off is missing
 * from them the same way as a repealed one, and is in the act all the
 * while. Null when the context does not cover the § — the caller keeps its
 * plain message. Pure.
 */
export function elsewhereNote(section: SectionContext | undefined, shown: string, context: Pick<EsbirkaContext, "today" | "version" | "wordings">): { message: string; hint: string } | null {
  if (!section || section.parts !== null || !section.runs) return null;
  const { today, version, wordings } = context;
  if (!section.runs.length) {
    return {
      message: `No consolidated wording of this act in e-Sbírka has a ${shown} (${wordings.count} wording${wordings.count === 1 ? "" : "s"}, the first from ${wordings.firstFrom}).`,
      hint: "Check the number of the provision, and the act's year and number against its title.",
    };
  }
  const before = section.runs.filter((run) => run.to !== null && run.to < version.from);
  const later = section.runs.filter((run) => run.from > version.from);
  const sentences: string[] = [];
  const last = before.at(-1);
  if (last) {
    const more = before.length > 1 ? ` (and before that those of ${before.slice(-MAX_RUNS, -1).map((run) => `${run.from} – ${run.to}`).join(", ")})` : "";
    sentences.push(`Of the act's wordings in e-Sbírka, the last before this one that has it is the wording in force until ${last.to}${more}${later.length ? "" : "; no later wording has it"}.`);
  }
  const first = later[0];
  if (first) {
    sentences.push(
      first.from > today
        ? `${last ? "It is again in" : "It is first in"} the wording from ${first.from}, published and not yet in force.`
        : `${last ? "It is again in" : "It is first in"} the wordings from ${first.from}${first.to ? ` (until ${first.to})` : ""}.`,
    );
  }
  // What to read: by default the last wording that had it; reading before it existed, the first that has it.
  const date = last ? last.to : first?.from;
  return {
    message: sentences.join(" "),
    hint: date ? `Read it with date: "${date}"${last && first ? ` (or "${first.from}" for the later one)` : ""}.` : "Read another time version (esbirka_get_act lists them).",
  };
}

// ───────────────────────────────────────────────────── esbirka_get_act

/**
 * "⚠ REPEALED — no longer law since 2014-01-01 (by 89/2012 Sb.)": the act's
 * repeal, which esbirka_get_act did not say at all (the obchodní zákoník read
 * as an act whose last wording merely ended). A repeal still to come is said
 * as that — e-Sbírka gives the day in advance (54 acts in 12/2026) — and
 * "law until then" only of an act already effective. Pure.
 */
export function repealLine(repealedOn: string | undefined, repealedBy: string | undefined, today: string, effectiveFrom?: string): string | null {
  if (!repealedOn) return null;
  const by = repealedBy ? ` (by ${repealedBy})` : "";
  const day = repealedOn.slice(0, 10);
  if (day <= today) return `⚠ This act is REPEALED${by} — no longer law since ${day}.`;
  // An act for a set time that has not begun (nařízení vlády č. 212/2026 Sb.: effective 2027-01-01, repealed 2029-01-01) is not law "until then".
  const notYet = Boolean(effectiveFrom && effectiveFrom.slice(0, 10) > today);
  return `⚠ This act WILL BE REPEALED on ${day}${by}${notYet ? "." : " — it is law until then."}`;
}

/** "  ← 341/2011 Sb., 364/2011 Sb." after a wording's line: the acts that made it; with the count of links left out, when there are some — also when all are. Pure. */
export function wordingOriginSuffix(origin: WordingOrigin | undefined): string {
  if (!origin || (!origin.acts.length && !origin.doubtful)) return "";
  const acts = origin.acts.map((act) => act.citation).join(", ");
  const left = origin.doubtful ? `${origin.acts.length ? "+" : ""}${origin.doubtful} link${origin.doubtful > 1 ? "s" : ""} left out: not confirmed by e-Sbírka's dates` : "";
  // A wording all of whose links are left out still shows that it has some — "no arrow" means no link.
  return ` ← ${acts}${left ? `${acts ? " " : ""}(${left})` : ""}`;
}

/** The line that explains the arrows, once; null when no wording listed carries any. Pure. */
export function originLegend(origins: EsbirkaOverview["origins"] | undefined, keys: string[]): string | null {
  if (!origins || !keys.some((key) => origins[key]?.acts.length || origins[key]?.doubtful)) return null;
  return "← the amending acts that created the wording (e-Sbírka's links, per wording — which § each changed they do not say; to a wording without an arrow e-Sbírka links no amending act).";
}

/**
 * The implementing regulations of the act: how many e-Sbírka links, how many
 * of them are not repealed, and the newest of those that are regulations of
 * their own. The tool has no call that lists the rest, so none is promised:
 * a regulation named here is read by its own number. Pure.
 */
export function implementingLines(implementing: EsbirkaOverview["implementing"] | undefined): string[] {
  if (!implementing) return [];
  const head = `Prováděcí předpisy (e-Sbírka's links to this act): ${implementing.total}, of them ${implementing.notRepealed} not repealed.`;
  if (!implementing.newest.length) return [head];
  const listed = implementing.newest.length < implementing.own ? `the ${implementing.newest.length} newest of ${implementing.own}` : `all ${implementing.own}`;
  return [
    `${head} Not repealed, leaving aside those whose title opens as an amendment or a repeal of another (${listed}):`,
    ...implementing.newest.map((act) => `  • ${act.citation} — ${snippet(act.title, 140)}`),
  ];
}
