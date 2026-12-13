import type { Queryable } from "./db/client";
import type { RunCounts } from "./db/store";
import type { DecisionRecord, MirrorSource } from "./types";

/**
 * The date a decision was signed, read from its own text, for the decisions whose source gives none
 * (238 of NS, 12 of NSS in 12/2026 — "23 Cdo 3884/2007" fell out of every date filter). Czech decisions
 * end with the place and the date they were signed: "V Brně dne 27. listopadu 2009", "V Brně 30. 5. 2022".
 * The last such line near the end is the signature; a date the text only quotes stands before it.
 * The record is flagged, so a date read from the text is never taken for the source's own.
 */
export const DATE_FROM_TEXT_FLAG = "decided_on_from_text";

const MONTHS: Record<string, number> = {
  ledna: 1,
  února: 2,
  března: 3,
  dubna: 4,
  května: 5,
  června: 6,
  července: 7,
  srpna: 8,
  září: 9,
  října: 10,
  listopadu: 11,
  prosince: 12,
};

/** How far from the end the signature is looked for (a dissent may follow it). */
const TAIL_CHARS = 6_000;
const SIGNATURE = /(?:^|[\s.,;:)])V\s+\p{Lu}[^\n\d]{1,40}?\s+(?:dne\s+)?(\d{1,2})\s*\.\s*(?:(\d{1,2})\s*\.|(\p{Ll}+))\s*(\d{4})\b/gu;

export function signatureDate(body: string, today = new Date().toISOString().slice(0, 10)): string | null {
  const tail = body.slice(-TAIL_CHARS);
  let found: string | null = null;
  for (const m of tail.matchAll(SIGNATURE)) {
    const day = Number(m[1]);
    const month = m[2] ? Number(m[2]) : MONTHS[m[3]!.toLowerCase()];
    const year = Number(m[4]);
    if (!month || month > 12 || day < 1) continue;
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCDate() !== day) continue; // 30. února
    const iso = date.toISOString().slice(0, 10);
    if (iso < "1990-01-01" || iso > today) continue;
    found = iso;
  }
  return found;
}

/** The record with its signature date when the source gave no date of decision. */
export function withSignatureDate<T extends DecisionRecord>(record: T): T {
  if (record.decidedOn || !record.text) return record;
  const signed = signatureDate(record.text.body);
  if (!signed) return record;
  const flags = record.sourceFlags ?? [];
  return { ...record, decidedOn: signed, sourceFlags: flags.includes(DATE_FROM_TEXT_FLAG) ? flags : [...flags, DATE_FROM_TEXT_FLAG] };
}

/**
 * `mirror dates`: the decisions stored with no date of decision get the date they were signed, read
 * from their stored text (no network); part of the nightly sync too. A text with no signature line
 * (justice's anonymised "datum") stays undated. dryRun counts without writing.
 */
export async function datesFromText(
  ctx: { db: Queryable; log: (line: string) => void },
  source: MirrorSource,
  counts: RunCounts,
  options: { dryRun?: boolean } = {},
): Promise<void> {
  const { rows } = await ctx.db.query<{ id: string; case_number: string | null; body: string }>(
    `SELECT d.id, d.case_number, t.body FROM mirror.decision d JOIN mirror.decision_text t ON t.decision_id = d.id
     WHERE d.source = $1 AND d.decided_on IS NULL AND d.gone_at IS NULL ORDER BY d.id`,
    [source],
  );
  let undated = 0;
  for (const r of rows) {
    const signed = signatureDate(r.body);
    if (!signed) {
      undated++;
      continue;
    }
    counts.fetched++;
    if (options.dryRun) {
      if (counts.fetched <= 5) ctx.log(`${source}: ${r.case_number ?? r.id} → ${signed}`);
      continue;
    }
    const { rows: set } = await ctx.db.query(
      `UPDATE mirror.decision SET decided_on = $2::date,
         source_flags = CASE WHEN $3 = ANY(source_flags) THEN source_flags ELSE array_append(source_flags, $3) END
       WHERE id = $1 AND decided_on IS NULL RETURNING id`,
      [r.id, signed, DATE_FROM_TEXT_FLAG],
    );
    if (set.length) counts.changed++;
  }
  ctx.log(`${source}: datum z podpisu — ${counts.fetched} z ${rows.length} rozhodnutí bez data${options.dryRun ? " (jen počítáno)" : ""}, beze stopy ${undated}`);
}
