import { parseDmd } from "@/src/files/dmd/parse";
import type { DmdSection } from "@/src/files/dmd/types";
import { deriveIndex } from "@/src/files/index/derive";
import { buildTsvector } from "@/src/files/index/tsv";
import type { Db, Queryable } from "../db/client";

/**
 * The search index of the guidance documents (migration 0029): chunks of each
 * part's DMD with their tsvector, and one tsvector per document over what
 * names it. Derived by the same code as the index of Vlastní zdroje
 * (deriveIndex), so both search the same way: Czech stems with the diacritics
 * folded, a heading above the body.
 *
 * Bump INDEX_VERSION when the derivation changes; `mirror guidance reindex`
 * (and every sync, for the documents it touches) then derives the parts again.
 */
export const INDEX_VERSION = 1;

/** A "table of contents" holding at least this share of a part is its body, not its contents page. */
const TOC_BODY_SHARE = 0.25;

/** Headings from the top down to `section` (its own heading last). Pure. */
export function headingPath(sections: DmdSection[], section: number | null): string[] {
  const path: string[] = [];
  for (let at = section; at !== null && at >= 0 && at < sections.length; at = sections[at].parent) {
    // "Obsah" above the whole text (see indexBodyUnderContents) is not a place in the document.
    if (sections[at].kind !== "toc" || at === section) path.unshift(sections[at].heading);
  }
  return path;
}

/**
 * The parser leaves a table of contents and everything under it out of the
 * index. In a converted PDF the heading "Obsah" is often the only one of the
 * top level, so the whole document lies "under" it (ÚPV's Praktická pomůcka:
 * 2 chunks of 155 000 characters). Where the sections under a contents
 * heading hold a quarter of the part or more, they are its body and are
 * indexed; the lines directly under the heading — the contents themselves —
 * stay out. Changes `sections` in place. Pure otherwise — unit-tested.
 */
export function indexBodyUnderContents(sections: DmdSection[], textLength: number): void {
  const body = new Set<number>();
  for (const section of sections) {
    if (section.kind !== "toc" || section.end - section.start < textLength * TOC_BODY_SHARE) continue;
    if (sections.some((s) => s.parent === section.ord)) body.add(section.ord);
  }
  if (!body.size) return;
  for (const section of sections) {
    if (section.indexed || section.kind === "toc" || section.kind === "index") continue;
    let under = false;
    let blocked = false;
    for (let at = section.parent; at !== null; at = sections[at].parent) {
      if (body.has(at)) under = true;
      else if (!sections[at].indexed && (sections[at].kind === "toc" || sections[at].kind === "index")) blocked = true;
    }
    if (under && !blocked) section.indexed = true;
  }
}

export interface GuidanceChunk {
  ord: number;
  section: number | null;
  heading: string | null;
  path: string[];
  pageFrom: number | null;
  pageTo: number | null;
  body: string;
  tsv: string;
}

/** The chunks of one part. Pure — unit-tested. */
export function chunksOf(dmd: string): GuidanceChunk[] {
  const parsed = parseDmd(dmd);
  indexBodyUnderContents(parsed.sections, parsed.text.length);
  return deriveIndex(parsed, { docType: null }).chunks.map((chunk) => {
    const path = headingPath(parsed.sections, chunk.section);
    return {
      ord: chunk.ord,
      section: chunk.section,
      heading: path.length ? path[path.length - 1] : null,
      path: path.slice(0, -1),
      pageFrom: chunk.pageFrom,
      pageTo: chunk.pageTo,
      body: parsed.text.slice(chunk.start, chunk.end),
      tsv: chunk.tsv,
    };
  });
}

/** What names a document: title and number first, then its type and topics. Pure. */
export function titleTsv(doc: { title: string; number: string | null; docType: string | null; topics: string[] }): string {
  return buildTsvector([
    { text: doc.title, weight: "A" },
    { text: doc.number ?? "", weight: "A" },
    { text: doc.docType ?? "", weight: "B" },
    { text: doc.topics.join("\n"), weight: "B" },
  ]);
}

const CHUNK_BATCH = 200;

async function writeChunks(tx: Queryable, partId: number, chunks: GuidanceChunk[]): Promise<void> {
  await tx.query(`DELETE FROM mirror.guidance_chunk WHERE part_id = $1`, [partId]);
  for (let at = 0; at < chunks.length; at += CHUNK_BATCH) {
    const batch = chunks.slice(at, at + CHUNK_BATCH);
    await tx.query(
      `INSERT INTO mirror.guidance_chunk (part_id, ord, section, heading, path, page_from, page_to, body, tsv)
       SELECT $1, c.ord, c.section, c.heading, ARRAY(SELECT jsonb_array_elements_text(c.path)), c.page_from, c.page_to, c.body, c.tsv::tsvector
       FROM jsonb_to_recordset($2::jsonb) AS c(ord int, section int, heading text, path jsonb, page_from int, page_to int, body text, tsv text)`,
      [partId, JSON.stringify(batch.map((c) => ({ ord: c.ord, section: c.section, heading: c.heading, path: c.path, page_from: c.pageFrom, page_to: c.pageTo, body: c.body, tsv: c.tsv })))],
    );
  }
}

/**
 * Derive what is missing or outdated for one document: its title vector and
 * the chunks of every part whose text or index version changed. Parts without
 * a text lose their chunks. Returns the number of parts derived.
 */
export async function indexGuidanceDoc(db: Db, docId: number, options: { force?: boolean } = {}): Promise<number> {
  return db.transaction(async (tx) => {
    const doc = await tx.query<{ title: string; number: string | null; doc_type: string | null; topics: string[] }>(
      `SELECT title, number, doc_type, topics FROM mirror.guidance_doc WHERE id = $1`,
      [docId],
    );
    if (!doc.rows.length) return 0;
    const d = doc.rows[0];
    await tx.query(`UPDATE mirror.guidance_doc SET title_tsv = $2::tsvector WHERE id = $1 AND title_tsv IS DISTINCT FROM $2::tsvector`, [
      docId,
      titleTsv({ title: d.title, number: d.number, docType: d.doc_type, topics: d.topics ?? [] }),
    ]);
    const parts = await tx.query<{ id: string; text_sha256: string | null; indexed_as: string | null; dmd: string | null }>(
      `SELECT p.id::text, p.text_sha256, p.indexed_as, t.dmd
       FROM mirror.guidance_part p LEFT JOIN mirror.guidance_part_text t ON t.part_id = p.id
       WHERE p.doc_id = $1 ORDER BY p.id`,
      [docId],
    );
    let derived = 0;
    for (const part of parts.rows) {
      const want = `${INDEX_VERSION}:${part.dmd === null ? "-" : (part.text_sha256 ?? "?")}`;
      if (!options.force && part.indexed_as === want) continue;
      await writeChunks(tx, Number(part.id), part.dmd === null ? [] : chunksOf(part.dmd));
      await tx.query(`UPDATE mirror.guidance_part SET indexed_as = $2 WHERE id = $1`, [Number(part.id), want]);
      derived++;
    }
    return derived;
  });
}

/** Every document whose index is missing or outdated (all of them with `force`). Returns parts derived. */
export async function reindexGuidance(db: Db, options: { force?: boolean; log?: (line: string) => void } = {}): Promise<{ docs: number; parts: number }> {
  const ids = await db.query<{ id: string }>(
    options.force
      ? `SELECT id::text FROM mirror.guidance_doc ORDER BY id`
      : `SELECT d.id::text FROM mirror.guidance_doc d
         WHERE d.title_tsv IS NULL OR EXISTS (
           SELECT 1 FROM mirror.guidance_part p LEFT JOIN mirror.guidance_part_text t ON t.part_id = p.id
           WHERE p.doc_id = d.id AND p.indexed_as IS DISTINCT FROM ($1::text || ':' || CASE WHEN t.part_id IS NULL THEN '-' ELSE COALESCE(p.text_sha256, '?') END))
         ORDER BY d.id`,
    options.force ? [] : [String(INDEX_VERSION)],
  );
  let parts = 0;
  let docs = 0;
  for (const row of ids.rows) {
    parts += await indexGuidanceDoc(db, Number(row.id), { force: options.force });
    if (++docs % 100 === 0) options.log?.(`index: ${docs} z ${ids.rows.length} dokumentů, ${parts} částí`);
  }
  return { docs, parts };
}
