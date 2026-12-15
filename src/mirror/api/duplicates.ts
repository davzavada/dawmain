import type { DecisionType, MirrorSource } from "../types";

/**
 * A court's database sometimes holds one decision twice, under two ids: the
 * Nejvyšší soud has 23 Cdo 693/2023 as two documents whose texts differ by a
 * few characters (some 90 such pairs among its 166 000 decisions, 12/2026;
 * NSS, ÚS and justice.cz a few dozen each). A hit list then showed the same
 * line twice, and a značka looked up answered "2 decisions carry it".
 *
 * Two entries are one decision when the court, the značka, the date and the
 * form agree and the texts are of the same length within DUPLICATE_LENGTH.
 * Length, not the text itself: the same značka and day with texts of very
 * different length are two decisions (a criminal usnesení and its
 * abridged copy, two usnesení of one day) and both stay.
 */
export const DUPLICATE_LENGTH = 0.02;

export interface DuplicateFields {
  source: MirrorSource;
  caseNumber: string | null;
  date: string | null;
  form: DecisionType | null;
  /** Length of the text (factsOfDecisions); without it nothing is taken for a duplicate. */
  chars?: number | null;
}

/** The list without the later copies of a decision already in it; the first one (the better ranked) stays. Pure. */
export function withoutDuplicates<T extends DuplicateFields>(items: T[]): T[] {
  const kept: T[] = [];
  for (const item of items) {
    const twin = kept.some(
      (k) =>
        k.source === item.source &&
        !!item.caseNumber &&
        k.caseNumber === item.caseNumber &&
        !!item.date &&
        k.date === item.date &&
        k.form === item.form &&
        typeof k.chars === "number" &&
        typeof item.chars === "number" &&
        k.chars > 0 &&
        Math.abs(k.chars - item.chars) <= DUPLICATE_LENGTH * Math.max(k.chars, item.chars),
    );
    if (!twin) kept.push(item);
  }
  return kept;
}
