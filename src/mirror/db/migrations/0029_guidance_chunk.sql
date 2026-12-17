-- Search index over the guidance documents (0028), derived from the DMD of each part:
-- the same chunks and weights as Vlastní zdroje (src/files/index/derive.ts), so a heading
-- outranks the body and a chunk never crosses a heading. Derived data: `mirror guidance
-- reindex` rebuilds it from guidance_part_text at any time.
CREATE TABLE IF NOT EXISTS mirror.guidance_chunk (
  part_id    bigint  NOT NULL REFERENCES mirror.guidance_part(id) ON DELETE CASCADE,
  ord        integer NOT NULL,
  -- The chunk's place in the part: the section it lies in (its number among the part's
  -- headings, as guidance_get_document reads it), that section's heading and the headings above.
  section    integer,
  heading    text,
  path       text[]  NOT NULL DEFAULT '{}',
  page_from  integer,
  page_to    integer,
  -- The chunk's own DMD: the excerpt of a hit is cut from it without loading the whole part.
  body       text    NOT NULL,
  -- Built by the application (Czech stems, diacritics folded), read with to_tsquery('simple').
  tsv        tsvector NOT NULL,
  PRIMARY KEY (part_id, ord)
);
CREATE INDEX IF NOT EXISTS guidance_chunk_tsv ON mirror.guidance_chunk USING gin (tsv);

-- What the chunks of a part were derived from (index version and the text's hash): a part whose
-- text or whose index version changed is derived again, the others are left alone.
ALTER TABLE mirror.guidance_part ADD COLUMN IF NOT EXISTS indexed_as text;

-- Title, number, type and topics of the document, searched next to the chunks.
ALTER TABLE mirror.guidance_doc ADD COLUMN IF NOT EXISTS title_tsv tsvector;
CREATE INDEX IF NOT EXISTS guidance_doc_title_tsv ON mirror.guidance_doc USING gin (title_tsv);

GRANT SELECT, INSERT, UPDATE, DELETE ON mirror.guidance_chunk TO mirror_writer;
GRANT SELECT ON mirror.guidance_chunk TO mirror_reader;
