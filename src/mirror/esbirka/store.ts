import type { Queryable } from "../db/client";
import type { FragmentRow, NodeRow, VersionRow } from "./model";

/**
 * Writes of the e-Sbírka mirror (migration 0030). Every write takes a batch
 * and sends it as arrays (unnest), one statement a batch: the first load
 * writes 29 million nodes.
 */

export interface ActInput {
  id: string;
  collection: string;
  year: number;
  number: string;
  citation: string;
  title: string;
  meta: Record<string, unknown>;
  repealedBy: string | null;
}

export async function upsertActs(db: Queryable, acts: ActInput[]): Promise<void> {
  if (!acts.length) return;
  await db.query(
    `INSERT INTO mirror.esb_act (id, collection, year, number, citation, title, meta, repealed_by)
     SELECT * FROM unnest($1::text[], $2::text[], $3::smallint[], $4::text[], $5::text[], $6::text[], $7::jsonb[], $8::text[])
     ON CONFLICT (id) DO UPDATE SET collection = EXCLUDED.collection, year = EXCLUDED.year, number = EXCLUDED.number,
       citation = EXCLUDED.citation, title = EXCLUDED.title, meta = EXCLUDED.meta, repealed_by = EXCLUDED.repealed_by,
       updated_at = now()
     WHERE (mirror.esb_act.citation, mirror.esb_act.title, mirror.esb_act.meta, mirror.esb_act.repealed_by)
       IS DISTINCT FROM (EXCLUDED.citation, EXCLUDED.title, EXCLUDED.meta, EXCLUDED.repealed_by)`,
    [
      acts.map((a) => a.id),
      acts.map((a) => a.collection),
      acts.map((a) => a.year),
      acts.map((a) => a.number),
      acts.map((a) => a.citation),
      acts.map((a) => a.title),
      acts.map((a) => JSON.stringify(a.meta)),
      acts.map((a) => a.repealedBy),
    ],
  );
}

export async function upsertVersions(db: Queryable, rows: VersionRow[]): Promise<void> {
  if (!rows.length) return;
  await db.query(
    `INSERT INTO mirror.esb_version (id, act_id, key, effective_from, effective_to, repealed, never_effective, subtype,
       title_citation, kind, state, changed, announced_at, act_effective_from, act_repealed_on, nodes_expected, meta)
     SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::date[], $5::date[], $6::boolean[], $7::boolean[], $8::text[],
       $9::text[], $10::text[], $11::text[], $12::text[], $13::timestamptz[], $14::date[], $15::date[], $16::int[], $17::jsonb[])
     ON CONFLICT (id) DO UPDATE SET act_id = EXCLUDED.act_id, key = EXCLUDED.key, effective_from = EXCLUDED.effective_from,
       effective_to = EXCLUDED.effective_to, repealed = EXCLUDED.repealed, never_effective = EXCLUDED.never_effective,
       subtype = EXCLUDED.subtype, title_citation = EXCLUDED.title_citation, kind = EXCLUDED.kind, state = EXCLUDED.state,
       changed = EXCLUDED.changed, announced_at = EXCLUDED.announced_at, act_effective_from = EXCLUDED.act_effective_from,
       act_repealed_on = EXCLUDED.act_repealed_on, nodes_expected = EXCLUDED.nodes_expected, meta = EXCLUDED.meta`,
    [
      rows.map((r) => r.id),
      rows.map((r) => r.actId),
      rows.map((r) => r.key),
      rows.map((r) => r.from),
      rows.map((r) => r.to),
      rows.map((r) => r.repealed),
      rows.map((r) => r.neverEffective),
      rows.map((r) => r.subtype),
      rows.map((r) => r.titleCitation),
      rows.map((r) => r.kind),
      rows.map((r) => r.state),
      rows.map((r) => r.changedAt),
      rows.map((r) => r.announcedAt),
      rows.map((r) => r.actEffectiveFrom),
      rows.map((r) => r.actRepealedOn),
      rows.map((r) => r.nodes),
      rows.map((r) => JSON.stringify(r.meta)),
    ],
  );
}

/** The links of these versions, replaced by those given. */
export async function replaceLinks(db: Queryable, versions: VersionRow[]): Promise<void> {
  if (!versions.length) return;
  await db.query(`DELETE FROM mirror.esb_link WHERE version_id = ANY($1::bigint[])`, [versions.map((v) => v.id)]);
  const links = versions.flatMap((v) => v.links.map((l) => ({ ...l, versionId: v.id })));
  if (!links.length) return;
  await db.query(
    `INSERT INTO mirror.esb_link (version_id, type, to_act, to_key)
     SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[]) ON CONFLICT DO NOTHING`,
    [links.map((l) => l.versionId), links.map((l) => l.type), links.map((l) => l.toAct), links.map((l) => l.toKey ?? "")],
  );
}

/** What is stored of each version: its change mark and whether its text is loaded. */
export async function storedVersions(db: Queryable): Promise<Map<number, { place: string; changed: string | null; loadedAs: string | null }>> {
  const { rows } = await db.query<{ id: string; place: string; changed: string | null; loaded_as: string | null }>(
    `SELECT id::text, act_id || '@' || key AS place, changed, loaded_as FROM mirror.esb_version`,
  );
  return new Map(rows.map((r) => [Number(r.id), { place: r.place, changed: r.changed, loadedAs: r.loaded_as }]));
}

/** These versions' text is about to be replaced: not served until it is loaded again. */
export async function unloadVersions(db: Queryable, ids: number[]): Promise<void> {
  if (!ids.length) return;
  await db.query(`UPDATE mirror.esb_version SET loaded_as = NULL WHERE id = ANY($1::bigint[])`, [ids]);
}

export async function deleteVersions(db: Queryable, ids: number[]): Promise<void> {
  if (!ids.length) return;
  await db.query(`DELETE FROM mirror.esb_version WHERE id = ANY($1::bigint[])`, [ids]);
}

/** Acts left without any version (every one of them withdrawn from the open data). */
export async function deleteEmptyActs(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `WITH gone AS (DELETE FROM mirror.esb_act a WHERE NOT EXISTS (SELECT 1 FROM mirror.esb_version v WHERE v.act_id = a.id) RETURNING 1)
     SELECT count(*)::int AS n FROM gone`,
  );
  return Number(rows[0]?.n ?? 0);
}

export async function deleteNodes(db: Queryable, versionIds: number[]): Promise<void> {
  if (!versionIds.length) return;
  await db.query(`DELETE FROM mirror.esb_node WHERE version_id = ANY($1::bigint[])`, [versionIds]);
}

/**
 * Write nodes; the versions of those that could not be written because the
 * place they claim (version, ord) is taken — by another row of `rows`, or by
 * one written before (the old rows of a version are deleted before it is
 * loaded, so a taken place is a clash in the data, never a reload).
 */
export async function insertNodes(db: Queryable, rows: NodeRow[]): Promise<Set<number>> {
  const clashed = new Set<number>();
  if (!rows.length) return clashed;
  const seen = new Set<string>();
  const unique = rows.filter((r) => {
    const key = `${r.versionId}:${r.ord}`;
    if (seen.has(key)) {
      clashed.add(r.versionId);
      return false;
    }
    seen.add(key);
    return true;
  });
  const { rows: written } = await db.query<{ version_id: string; ord: string }>(
    `INSERT INTO mirror.esb_node (version_id, ord, fragment_id, path, cite, depth)
     SELECT v, decode(o, 'hex'), f, p, c, d FROM unnest($1::bigint[], $2::text[], $3::bigint[], $4::text[], $5::text[], $6::smallint[]) AS t(v, o, f, p, c, d)
     ON CONFLICT (version_id, ord) DO NOTHING
     RETURNING version_id::text, upper(encode(ord, 'hex')) AS ord`,
    [unique.map((r) => r.versionId), unique.map((r) => r.ord), unique.map((r) => r.fragmentId), unique.map((r) => r.path), unique.map((r) => r.cite), unique.map((r) => r.depth)],
  );
  if (written.length < unique.length) {
    const done = new Set(written.map((w) => `${w.version_id}:${w.ord}`));
    for (const r of unique) if (!done.has(`${r.versionId}:${r.ord}`)) clashed.add(r.versionId);
  }
  return clashed;
}

/** The versions whose nodes were (re)loaded: how many are stored, and the change mark they were loaded at. */
export async function finishVersions(db: Queryable, ids: number[]): Promise<void> {
  if (!ids.length) return;
  await db.query(
    `UPDATE mirror.esb_version v SET nodes = (SELECT count(*) FROM mirror.esb_node n WHERE n.version_id = v.id), loaded_as = coalesce(v.changed, '')
     WHERE v.id = ANY($1::bigint[])`,
    [ids],
  );
}

export interface FragmentInput extends FragmentRow {
  /** tsvector literal (src/files/index/tsv.ts) of the fragment's text. */
  tsv: string;
}

export async function upsertFragments(db: Queryable, rows: FragmentInput[]): Promise<void> {
  if (!rows.length) return;
  await db.query(
    `INSERT INTO mirror.esb_fragment (id, kind, xhtml, tsv)
     SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::tsvector[])
     ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, xhtml = EXCLUDED.xhtml, tsv = EXCLUDED.tsv
     WHERE (mirror.esb_fragment.kind, mirror.esb_fragment.xhtml) IS DISTINCT FROM (EXCLUDED.kind, EXCLUDED.xhtml)`,
    [rows.map((r) => r.id), rows.map((r) => r.kind), rows.map((r) => r.xhtml), rows.map((r) => r.tsv)],
  );
}

/** Fragments the nodes of these versions show that are not stored yet. */
export async function missingFragments(db: Queryable, versionIds: number[]): Promise<Set<number>> {
  if (!versionIds.length) return new Set();
  const { rows } = await db.query<{ id: string }>(
    `SELECT DISTINCT n.fragment_id::text AS id FROM mirror.esb_node n
     WHERE n.version_id = ANY($1::bigint[]) AND NOT EXISTS (SELECT 1 FROM mirror.esb_fragment f WHERE f.id = n.fragment_id)`,
    [versionIds],
  );
  return new Set(rows.map((r) => Number(r.id)));
}

/** Give the fragments of these acts' versions their act, where they have none. */
export async function claimFragments(db: Queryable, actIds: string[]): Promise<void> {
  if (!actIds.length) return;
  await db.query(
    `UPDATE mirror.esb_fragment f SET act_id = s.act_id
     FROM (SELECT DISTINCT n.fragment_id, v.act_id FROM mirror.esb_node n JOIN mirror.esb_version v ON v.id = n.version_id
           WHERE v.act_id = ANY($1::text[])) s
     WHERE f.id = s.fragment_id AND f.act_id IS NULL`,
    [actIds],
  );
}

export async function startRun(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ id: string }>(`INSERT INTO mirror.esb_run DEFAULT VALUES RETURNING id::text`);
  return Number(rows[0].id);
}

export interface RunCounts {
  versions: number;
  loaded: number;
  removed: number;
  fragments: number;
}

export async function finishRun(db: Queryable, id: number, counts: RunCounts, error: string | null): Promise<void> {
  await db.query(
    `UPDATE mirror.esb_run SET finished_at = now(), versions = $2, loaded = $3, removed = $4, fragments = $5, complete = $6, error = $7 WHERE id = $1`,
    [id, counts.versions, counts.loaded, counts.removed, counts.fragments, error === null, error],
  );
}

export interface EsbirkaStatus {
  acts: number;
  versions: number;
  loaded: number;
  nodes: number;
  fragments: number;
  lastRun: { startedAt: string; finishedAt: string | null; complete: boolean; error: string | null; loaded: number } | null;
  /** When a run last ended whole and without an error. */
  completeAt: string | null;
}

export async function esbirkaStatus(db: Queryable): Promise<EsbirkaStatus> {
  const counts = await db.query<{ acts: number; versions: number; loaded: number; nodes: string; fragments: string }>(
    `SELECT (SELECT count(*)::int FROM mirror.esb_act) AS acts,
            (SELECT count(*)::int FROM mirror.esb_version) AS versions,
            (SELECT count(*)::int FROM mirror.esb_version WHERE loaded_as IS NOT NULL) AS loaded,
            (SELECT coalesce(sum(nodes), 0)::text FROM mirror.esb_version) AS nodes,
            (SELECT reltuples::bigint::text FROM pg_class WHERE oid = 'mirror.esb_fragment'::regclass) AS fragments`,
  );
  const run = await db.query<{ started_at: string; finished_at: string | null; complete: boolean; error: string | null; loaded: number }>(
    `SELECT started_at::text, finished_at::text, complete, error, loaded FROM mirror.esb_run ORDER BY id DESC LIMIT 1`,
  );
  const c = counts.rows[0];
  const whole = await db.query<{ at: string | null }>("SELECT to_json(max(finished_at)) AS at FROM mirror.esb_run WHERE complete AND error IS NULL");
  const r = run.rows[0];
  return {
    acts: Number(c.acts),
    versions: Number(c.versions),
    loaded: Number(c.loaded),
    nodes: Number(c.nodes),
    fragments: Math.max(0, Number(c.fragments)),
    lastRun: r ? { startedAt: r.started_at, finishedAt: r.finished_at, complete: r.complete, error: r.error, loaded: Number(r.loaded) } : null,
    completeAt: whole.rows[0]?.at ?? null,
  };
}
