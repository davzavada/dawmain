import { gzipSync } from "node:zlib";
import type { Db, Queryable } from "../db/client";
import type { Converted } from "./convert";
import { sha256Hex } from "./fetch";
import { GUIDANCE_AREA, type GuidanceBytes, type GuidanceDocInput, type GuidanceLang, type GuidanceSource } from "./types";

/**
 * Writes of the guidance tables (migration 0028). A document is saved in one
 * transaction with all its parts. A part is one text of the document as it
 * was at one moment: when the file under the same key changes, the new
 * content is a new row and the old row gets superseded_at; a part the
 * source no longer lists gets gone_at. Nothing is deleted.
 */

/** A part ready to store: read and converted, or known to be unchanged. */
export type StoredPart =
  | {
      kind: "new";
      key: string;
      title: string;
      path: string[];
      url: string;
      lang: GuidanceLang | null;
      fingerprint: string | null;
      converted: Converted;
      original: GuidanceBytes;
    }
  | {
      /** The source's change marker says the stored part still stands: nothing was downloaded. */
      kind: "kept";
      partId: number;
      key: string;
      title: string;
      path: string[];
      url: string;
      lang: GuidanceLang | null;
    };

export interface StoredDocState {
  id: number;
  fingerprint: string | null;
  gone: boolean;
}

export interface LivePart {
  id: number;
  key: string;
  fingerprint: string | null;
  originalSha256: string;
}

export interface GuidanceCounts {
  docs: number;
  changed: number;
  failed: number;
}

export async function findDoc(db: Queryable, source: GuidanceSource, sourceId: string): Promise<StoredDocState | null> {
  const { rows } = await db.query<{ id: string; fingerprint: string | null; gone: boolean }>(
    `SELECT id::text, fingerprint, gone_at IS NOT NULL AS gone FROM mirror.guidance_doc WHERE source = $1 AND source_id = $2`,
    [source, sourceId],
  );
  return rows[0] ? { id: Number(rows[0].id), fingerprint: rows[0].fingerprint, gone: rows[0].gone } : null;
}

/** The parts of a document that are its current content. */
export async function liveParts(db: Queryable, docId: number): Promise<LivePart[]> {
  const { rows } = await db.query<{ id: string; key: string; fingerprint: string | null; original_sha256: string }>(
    `SELECT id::text, key, fingerprint, original_sha256 FROM mirror.guidance_part
     WHERE doc_id = $1 AND superseded_at IS NULL AND gone_at IS NULL ORDER BY ord`,
    [docId],
  );
  return rows.map((r) => ({ id: Number(r.id), key: r.key, fingerprint: r.fingerprint, originalSha256: r.original_sha256 }));
}

/** The document is listed and its change marker is the stored one. */
export async function touchDoc(db: Queryable, docId: number): Promise<void> {
  await db.query(`UPDATE mirror.guidance_doc SET last_seen_at = now(), gone_at = NULL WHERE id = $1`, [docId]);
}

/** Text responses compress well; PDF and DOCX are compressed already. */
function encodeOriginal(original: GuidanceBytes): { encoding: "identity" | "gzip"; body: Uint8Array } {
  const head = String.fromCharCode(...original.bytes.slice(0, 4));
  if (head.startsWith("%PDF") || head.startsWith("PK")) return { encoding: "identity", body: original.bytes };
  return { encoding: "gzip", body: gzipSync(original.bytes) };
}

async function writeOriginal(tx: Queryable, original: GuidanceBytes, sha256: string): Promise<void> {
  const { rows } = await tx.query(`SELECT 1 FROM mirror.guidance_original WHERE sha256 = $1`, [sha256]);
  if (rows.length > 0) return;
  const { encoding, body } = encodeOriginal(original);
  await tx.query(
    `INSERT INTO mirror.guidance_original (sha256, url, content_type, bytes, encoding, body) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (sha256) DO NOTHING`,
    [sha256, original.url, original.contentType, original.bytes.byteLength, encoding, Buffer.from(body)],
  );
}

/**
 * Save a document and its parts as the source shows them now. Returns
 * whether anything changed (a new document, a field, a new, changed or
 * vanished part).
 */
export async function saveDoc(db: Db, doc: GuidanceDocInput, parts: StoredPart[]): Promise<{ id: number; changed: boolean }> {
  return db.transaction(async (tx) => {
    const values = [
      doc.source,
      doc.sourceId,
      GUIDANCE_AREA[doc.source],
      doc.url,
      doc.title,
      doc.docType,
      doc.number,
      doc.lang,
      doc.issuedOn,
      doc.version,
      doc.status,
      doc.topics,
      JSON.stringify(doc.meta),
      doc.fingerprint ?? null,
    ];
    const { rows } = await tx.query<{ id: string; changed: boolean }>(
      `INSERT INTO mirror.guidance_doc AS d (source, source_id, area, url, title, doc_type, number, lang, issued_on, version, status, topics, meta, fingerprint)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::date, $10, $11, $12::text[], $13::jsonb, $14)
       ON CONFLICT (source, source_id) DO UPDATE SET
         last_changed_at = CASE WHEN (d.url, d.title, d.doc_type, d.number, d.lang, d.issued_on, d.version, d.status, d.topics, d.meta)
             IS DISTINCT FROM (EXCLUDED.url, EXCLUDED.title, EXCLUDED.doc_type, EXCLUDED.number, EXCLUDED.lang, EXCLUDED.issued_on, EXCLUDED.version, EXCLUDED.status, EXCLUDED.topics, EXCLUDED.meta)
           THEN now() ELSE d.last_changed_at END,
         url = EXCLUDED.url, title = EXCLUDED.title, doc_type = EXCLUDED.doc_type, number = EXCLUDED.number, lang = EXCLUDED.lang,
         issued_on = EXCLUDED.issued_on, version = EXCLUDED.version, status = EXCLUDED.status, topics = EXCLUDED.topics, meta = EXCLUDED.meta,
         fingerprint = EXCLUDED.fingerprint, last_seen_at = now(), gone_at = NULL
       RETURNING id::text, (last_changed_at = now()) AS changed`,
      values,
    );
    const docId = Number(rows[0].id);
    let changed = rows[0].changed;

    const seen: number[] = [];
    for (const [ord, part] of parts.entries()) {
      if (part.kind === "kept") {
        await tx.query(
          `UPDATE mirror.guidance_part SET ord = $2, title = $3, path = $4::text[], url = $5, lang = $6, last_seen_at = now() WHERE id = $1`,
          [part.partId, ord, part.title, part.path, part.url, part.lang],
        );
        seen.push(part.partId);
        continue;
      }
      const originalSha = sha256Hex(part.original.bytes);
      const { converted } = part;
      const textSha = converted.dmd === null ? null : sha256Hex(converted.dmd);
      const charCount = converted.dmd?.length ?? 0;
      const existing = await tx.query<{ id: string; text_sha256: string | null; live: boolean }>(
        `SELECT id::text, text_sha256, (superseded_at IS NULL AND gone_at IS NULL) AS live FROM mirror.guidance_part
         WHERE doc_id = $1 AND key = $2 AND original_sha256 = $3`,
        [docId, part.key, originalSha],
      );
      let partId: number;
      if (existing.rows[0]) {
        partId = Number(existing.rows[0].id);
        // The same bytes: the text differs only when the converter does. A row that was superseded or gone is current again.
        if (existing.rows[0].text_sha256 !== textSha || !existing.rows[0].live) changed = true;
        await tx.query(
          `UPDATE mirror.guidance_part SET ord = $2, title = $3, path = $4::text[], url = $5, lang = $6, fingerprint = $7, format = $8,
             text_status = $9, converter = $10, pages = $11, char_count = $12, text_sha256 = $13, warnings = $14::text[],
             last_seen_at = now(), superseded_at = NULL, gone_at = NULL
           WHERE id = $1`,
          [partId, ord, part.title, part.path, part.url, part.lang, part.fingerprint, converted.format, converted.status, converted.converter, converted.pages, charCount, textSha, converted.warnings],
        );
      } else {
        const inserted = await tx.query<{ id: string }>(
          `INSERT INTO mirror.guidance_part (doc_id, key, ord, title, path, url, lang, fingerprint, format, text_status, converter, pages, char_count, text_sha256, original_sha256, warnings)
           VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::text[]) RETURNING id::text`,
          [docId, part.key, ord, part.title, part.path, part.url, part.lang, part.fingerprint, converted.format, converted.status, converted.converter, converted.pages, charCount, textSha, originalSha, converted.warnings],
        );
        partId = Number(inserted.rows[0].id);
        changed = true;
        await writeOriginal(tx, part.original, originalSha);
      }
      if (converted.dmd === null) await tx.query(`DELETE FROM mirror.guidance_part_text WHERE part_id = $1`, [partId]);
      else {
        await tx.query(
          `INSERT INTO mirror.guidance_part_text (part_id, dmd) VALUES ($1, $2) ON CONFLICT (part_id) DO UPDATE SET dmd = EXCLUDED.dmd WHERE mirror.guidance_part_text.dmd IS DISTINCT FROM EXCLUDED.dmd`,
          [partId, converted.dmd],
        );
      }
      // Other content under the same key was the part before this one.
      await tx.query(
        `UPDATE mirror.guidance_part SET superseded_at = now() WHERE doc_id = $1 AND key = $2 AND id <> $3 AND superseded_at IS NULL AND gone_at IS NULL`,
        [docId, part.key, partId],
      );
      seen.push(partId);
    }

    const gone = await tx.query(
      `UPDATE mirror.guidance_part SET gone_at = now()
       WHERE doc_id = $1 AND superseded_at IS NULL AND gone_at IS NULL AND NOT (id = ANY($2::bigint[])) RETURNING id`,
      [docId, seen],
    );
    if (gone.rows.length > 0) changed = true;
    if (changed) await tx.query(`UPDATE mirror.guidance_doc SET last_changed_at = now() WHERE id = $1`, [docId]);
    return { id: docId, changed };
  });
}

/** After a run that read the whole listing: what it did not see is no longer at the source. */
export async function markGoneDocs(db: Queryable, source: GuidanceSource, runStartedAt: Date): Promise<number> {
  const { rows } = await db.query(
    `UPDATE mirror.guidance_doc SET gone_at = now() WHERE source = $1 AND gone_at IS NULL AND last_seen_at < $2 RETURNING id`,
    [source, runStartedAt],
  );
  return rows.length;
}

export async function startGuidanceRun(db: Queryable, source: GuidanceSource): Promise<{ id: number; startedAt: Date }> {
  const { rows } = await db.query<{ id: string; started_at: Date }>(
    `INSERT INTO mirror.guidance_run (source) VALUES ($1) RETURNING id::text, started_at`,
    [source],
  );
  return { id: Number(rows[0].id), startedAt: new Date(rows[0].started_at) };
}

export async function finishGuidanceRun(db: Queryable, id: number, counts: GuidanceCounts, complete: boolean, error: string | null): Promise<void> {
  await db.query(
    `UPDATE mirror.guidance_run SET finished_at = now(), docs = $2, changed = $3, failed = $4, complete = $5, error = $6 WHERE id = $1`,
    [id, counts.docs, counts.changed, counts.failed, complete, error],
  );
}

export type GuidanceStatusRow = {
  source: string;
  docs: number;
  gone: number;
  parts: number;
  with_text: number;
  chars: number;
  original_bytes: number;
  last_run: Date | null;
  last_error: string | null;
};

export async function guidanceStatus(db: Queryable): Promise<GuidanceStatusRow[]> {
  const { rows } = await db.query<GuidanceStatusRow>(
    `SELECT d.source,
            count(DISTINCT d.id) FILTER (WHERE d.gone_at IS NULL)::int AS docs,
            count(DISTINCT d.id) FILTER (WHERE d.gone_at IS NOT NULL)::int AS gone,
            count(p.id) FILTER (WHERE p.superseded_at IS NULL AND p.gone_at IS NULL)::int AS parts,
            count(p.id) FILTER (WHERE p.superseded_at IS NULL AND p.gone_at IS NULL AND p.text_status = 'ok')::int AS with_text,
            coalesce(sum(p.char_count) FILTER (WHERE p.superseded_at IS NULL AND p.gone_at IS NULL), 0)::float8 AS chars,
            coalesce((SELECT sum(o.bytes) FROM mirror.guidance_original o WHERE o.sha256 IN
              (SELECT p2.original_sha256 FROM mirror.guidance_part p2 JOIN mirror.guidance_doc d2 ON d2.id = p2.doc_id WHERE d2.source = d.source)), 0)::float8 AS original_bytes,
            (SELECT max(r.finished_at) FROM mirror.guidance_run r WHERE r.source = d.source) AS last_run,
            (SELECT r.error FROM mirror.guidance_run r WHERE r.source = d.source ORDER BY r.started_at DESC LIMIT 1) AS last_error
     FROM mirror.guidance_doc d LEFT JOIN mirror.guidance_part p ON p.doc_id = d.id
     GROUP BY d.source ORDER BY d.source`,
  );
  return rows;
}
