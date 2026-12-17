import { buildTsvector } from "@/src/files/index/tsv";
import { actKind, shortTitleOf, titleNames } from "../legal/registry";
import type { Queryable } from "../db/client";

/**
 * The search columns of the e-Sbírka mirror (migration 0030), derived from
 * the stored text:
 *
 *   esb_fragment.tsv   each fragment's words with positions (phrases), built
 *                      when the fragment is written (fragmentTsv);
 *   esb_act.words      every word of every version of the act, without
 *                      positions — e-Sbírka's search looks at all versions
 *                      (a phrase changed in 2016 still finds the zákoník
 *                      práce, in its version of 2015);
 *   esb_act.name_tsv   the names the act goes by: its title when the title
 *                      is its name ("Zákon občanský zákoník", "Obchodní
 *                      zákoník"; not "Zákon, kterým se mění …"), the name
 *                      "zákon o …" its title gives, the official short title
 *                      and the aliases of the act registry ("OSŘ", "zákoník
 *                      práce"). A query that names the act ranks it first.
 *
 * Bump INDEX_VERSION when the derivation changes; `mirror esbirka reindex`
 * then derives every act again.
 */
export const INDEX_VERSION = 1;

/** "Zákon občanský zákoník" → "občanský zákoník": the title when it is the act's name. Null for an amendment, a full text, a judgment, a notice. Pure. */
export function titleAsName(title: string): string | null {
  const t = title.replace(/\s+/g, " ").trim().replace(/\.$/, "");
  if (/kterým\s+se|o\s+změně|úplné\s+znění|ve znění|kterou\s+se|kterým\s+bylo/iu.test(t)) return null;
  const kind = actKind(t);
  if (kind && !["zákon", "ústavní zákon", "zákonné opatření", "vyhláška", "nařízení vlády"].includes(kind)) return null;
  const rest = kind ? t.slice(kind.length).replace(/^[\s,]+/, "") : t;
  return rest.length >= 3 && rest.length <= 160 ? rest : null;
}

/** The names of an act for name_tsv. Pure. */
export function actNames(title: string, shortTitle: string | null, aliases: string[]): string[] {
  const names = new Set<string>();
  const own = titleAsName(title);
  if (own) names.add(own);
  for (const name of titleNames(title)) names.add(name);
  const short = shortTitle ?? shortTitleOf(title);
  if (short) names.add(short);
  for (const alias of aliases) names.add(alias);
  return [...names];
}

/** tsvector literal of a fragment's plain text. Pure. */
export function fragmentTsv(text: string): string {
  return text ? buildTsvector([{ text, weight: "D" }]) : "";
}

/** The registry id of an e-Sbírka act ("sb/2012/89" → "zak:89/2012"), or null outside the Sbírka zákonů and mezinárodních smluv. Pure. */
export function registryId(actId: string): string | null {
  const m = /^(sb|sm)\/(\d{4})\/(\d+)$/.exec(actId);
  return m ? `${m[1] === "sb" ? "zak" : "sm"}:${Number(m[3])}/${m[2]}` : null;
}

/**
 * Derive name_tsv and words of these acts again. Words that would make a
 * tsvector over Postgres's 1 MB (a customs tariff of numbers) are first
 * thinned to those not starting with a digit; an act that still does not fit
 * keeps only its names, and is reported.
 */
export async function reindexActs(db: Queryable, actIds: string[], log: (line: string) => void = () => {}): Promise<number> {
  let done = 0;
  for (let i = 0; i < actIds.length; i += 200) {
    const batch = actIds.slice(i, i + 200);
    const acts = await db.query<{ id: string; title: string; short_title: string | null; aliases: string[] | null; marks: string }>(
      `SELECT a.id, a.title, a.meta->>'shortTitle' AS short_title,
              (SELECT array_agg(al.alias) FROM mirror.act_alias al WHERE al.act_id = r.rid) AS aliases,
              (SELECT string_agg(v.id::text || ':' || coalesce(v.loaded_as::text, '-'), ',' ORDER BY v.id) FROM mirror.esb_version v WHERE v.act_id = a.id) AS marks
       FROM mirror.esb_act a
       LEFT JOIN LATERAL (SELECT CASE WHEN a.collection IN ('sb', 'sm') AND a.number ~ '^[0-9]+$'
                                      THEN (CASE a.collection WHEN 'sb' THEN 'zak:' ELSE 'sm:' END) || (a.number::int)::text || '/' || a.year
                                 END AS rid) r ON true
       WHERE a.id = ANY($1::text[])`,
      [batch],
    );
    for (const act of acts.rows) {
      const names = actNames(act.title, act.short_title, act.aliases ?? []);
      const nameTsv = buildTsvector(names.map((text) => ({ text, weight: "A" as const })));
      const titleTsv = buildTsvector([{ text: act.title, weight: "A" }, ...names.map((text) => ({ text, weight: "A" as const }))]);
      const indexedAs = `${INDEX_VERSION};${act.marks ?? ""}`;
      const words = (filter: string) =>
        db.query(
          `UPDATE mirror.esb_act a SET name_tsv = $2::tsvector, indexed_as = $4,
             words = strip($3::tsvector) || coalesce((
               SELECT array_to_tsvector(array_agg(DISTINCT w.lexeme))
               FROM (SELECT DISTINCT n.fragment_id FROM mirror.esb_node n JOIN mirror.esb_version v ON v.id = n.version_id WHERE v.act_id = a.id) d
               JOIN mirror.esb_fragment f ON f.id = d.fragment_id, unnest(f.tsv) AS w
               WHERE ${filter}), ''::tsvector)
           WHERE a.id = $1`,
          [act.id, nameTsv, titleTsv, indexedAs],
        );
      try {
        await words("true");
      } catch {
        try {
          await words("w.lexeme !~ '^[0-9]'");
          log(`esbirka index: ${act.id} without its numbers (too many words for one tsvector)`);
        } catch {
          await db.query(`UPDATE mirror.esb_act SET name_tsv = $2::tsvector, words = strip($3::tsvector), indexed_as = $4 WHERE id = $1`, [act.id, nameTsv, titleTsv, indexedAs]);
          log(`esbirka index: ${act.id} by its names only (its text does not fit one tsvector)`);
        }
      }
      done += 1;
    }
  }
  return done;
}

/** Acts whose index is missing or was derived from other versions, or by another INDEX_VERSION. */
export async function staleActs(db: Queryable): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT a.id FROM mirror.esb_act a
     WHERE a.indexed_as IS DISTINCT FROM $1 || ';' || coalesce((SELECT string_agg(v.id::text || ':' || coalesce(v.loaded_as::text, '-'), ',' ORDER BY v.id) FROM mirror.esb_version v WHERE v.act_id = a.id), '')
     ORDER BY a.id`,
    [String(INDEX_VERSION)],
  );
  return rows.map((r) => r.id);
}
