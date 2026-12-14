import { courtName } from "../courts";
import type { ContestedKind, ContestedRelation } from "../contested";
import type { Queryable } from "../db/client";
import type { OutcomeCode } from "../outcome";
import type { DecisionType, MirrorSource } from "../types";

/**
 * The chain of instances around one decision: what it reviews (decision_contested,
 * migration 0025) and who reviewed it. A reference is joined to a stored decision
 * only when the file number, the date of the decision and the court all agree —
 * "9 C 56/2022" exists at every okresní soud, and two of them do decide on one
 * day; an unjoined reference is still given as the court wrote it.
 */

export interface InstanceDecision {
  source: MirrorSource;
  id: string;
  caseNumber: string | null;
  court: string | null;
  date: string | null;
  form: DecisionType | null;
  url: string;
  /** How it came out (decision_outcome); null when not known. */
  outcome: OutcomeCode[] | null;
}

export interface ContestedView {
  /** The file number as the záhlaví or the court's record gives it. */
  reference: string;
  court: string;
  date: string | null;
  kind: ContestedKind | null;
  relation: ContestedRelation;
  /** The stored decisions it is (more than one where a court published a decision twice); empty = the mirror does not hold it. */
  decisions: InstanceDecision[];
}

export interface Instances {
  contested: ContestedView[];
  /** The decisions that review this one, oldest first, each with how it ended. */
  reviewedBy: Array<InstanceDecision & { relation: ContestedRelation }>;
}

const REVIEWS_MAX = 30;

const json = <T>(value: unknown): T => (typeof value === "string" ? JSON.parse(value) : value) as T;

interface Row {
  source: MirrorSource;
  id: string;
  caseNumber: string | null;
  court: string | null;
  date: string | null;
  form: DecisionType | null;
  url: string;
  outcome: OutcomeCode[] | null;
}

const DECISION_JSON = (d: string) =>
  `json_build_object('source', ${d}.source, 'id', ${d}.source_id, 'caseNumber', ${d}.case_number, 'court', ${d}.court, 'date', ${d}.decided_on::text,
     'form', ${d}.decision_type, 'url', ${d}.url,
     'outcome', (SELECT o.codes FROM mirror.decision_outcome o WHERE o.decision_id = ${d}.id AND cardinality(o.codes) > 0))`;

/** null = the mirror does not hold the decision. */
export async function instancesOf(db: Queryable, source: MirrorSource, id: string): Promise<Instances | null> {
  const own = await db.query<{ id: string; court: string | null; decided_on: string | null; keys: string[] }>(
    `SELECT d.id::text, d.court, d.decided_on::text,
            coalesce((SELECT array_agg(k.key) FROM mirror.decision_key k WHERE k.decision_id = d.id AND k.key LIKE 'sz:%'), '{}') AS keys
     FROM mirror.decision d WHERE d.source = $1 AND d.source_id = $2`,
    [source, id],
  );
  const self = own.rows[0];
  if (!self) return null;

  const down = await db.query<Record<string, unknown>>(
    `SELECT c.reference, c.court, c.decided_on::text AS decided_on, c.kind, c.relation,
            (SELECT json_agg(${DECISION_JSON("x")} ORDER BY x.id)
             FROM mirror.decision x
             WHERE x.id IN (SELECT k.decision_id FROM mirror.decision_key k WHERE k.key = ANY(c.keys))
               AND x.decided_on = c.decided_on AND x.gone_at IS NULL AND x.id <> c.decision_id) AS found
     FROM mirror.decision_contested c WHERE c.decision_id = $1 ORDER BY c.ord`,
    [self.id],
  );
  const contested: ContestedView[] = down.rows.map((r) => ({
    reference: String(r.reference),
    court: String(r.court),
    date: (r.decided_on as string | null) ?? null,
    kind: (r.kind as ContestedKind | null) ?? null,
    relation: r.relation as ContestedRelation,
    decisions: (r.found ? json<Row[]>(r.found) : []).filter((x) => courtName(x.court) === r.court),
  }));

  // Who names this decision: its file number and date in SQL, the court here.
  const court = courtName(self.court);
  let reviewedBy: Instances["reviewedBy"] = [];
  if (court && self.decided_on && self.keys.length) {
    const up = await db.query<Record<string, unknown>>(
      `SELECT c.relation, c.court AS named, ${DECISION_JSON("r")} AS decision
       FROM mirror.decision_contested c JOIN mirror.decision r ON r.id = c.decision_id
       WHERE c.keys && $1::text[] AND c.decided_on = $2::date AND r.gone_at IS NULL AND r.id <> $3
       ORDER BY r.decided_on NULLS LAST, r.id LIMIT $4`,
      [self.keys, self.decided_on, self.id, REVIEWS_MAX],
    );
    reviewedBy = up.rows.filter((r) => r.named === court).map((r) => ({ ...json<Row>(r.decision), relation: r.relation as ContestedRelation }));
  }
  return { contested, reviewedBy };
}
