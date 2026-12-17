-- Metodiky a stanoviska úřadů (EDPB, ÚOOÚ, EUIPO Guidelines, ÚPV ČR a SR, NÚKIB, NBÚ SR), kept
-- locally: src/mirror/guidance. Nothing here touches the case-law tables.
--
-- Stored is the base layer only, as with decisions: what the source says about a document
-- (guidance_doc), each of its texts in DMD, the format of Vlastní zdroje (guidance_part,
-- guidance_part_text), and the source's own file or response (guidance_original). Sections,
-- pages, footnotes and a search index are derived from the DMD (src/files/dmd/parse.ts) and can
-- be built later without a download.
--
-- Nothing is guessed: doc_type, number, version, status and topics hold what the source states,
-- in its words; a field the source does not give stays NULL.

-- One row per document as the source identifies it: EDPB document path, ÚOOÚ page path, EUIPO
-- publication id, ÚPV part, NÚKIB item id, NBÚ article id.
CREATE TABLE IF NOT EXISTS mirror.guidance_doc (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source          text NOT NULL CHECK (source IN ('edpb','uoou','euipo','upv_cz','upv_sk','nukib','nbu_sk')),
  source_id       text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 400),
  area            text NOT NULL CHECK (area IN ('osobni-udaje','dusevni-vlastnictvi','kyberneticka-bezpecnost')),
  url             text NOT NULL,
  title           text NOT NULL,
  doc_type        text,                              -- "Guidelines", "Opinion of the Board (Art. 64)", "Metodiky a doporučení", …
  number          text,                              -- "1/2024", where the title carries one
  lang            text NOT NULL CHECK (lang IN ('cs','sk','en')),
  issued_on       date,
  version         text,                              -- "Edition 2026", …
  status          text,                              -- "Public consultation closed", "obsolete", …
  topics          text[] NOT NULL DEFAULT '{}',      -- the source's own tags
  meta            jsonb NOT NULL DEFAULT '{}'::jsonb, -- further fields of the source, as given
  fingerprint     text,                              -- the source's change marker of the whole document, when it has one
  first_seen_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  last_changed_at timestamptz NOT NULL DEFAULT now(),
  gone_at         timestamptz,                       -- the source stopped listing it
  UNIQUE (source, source_id)
);

CREATE INDEX IF NOT EXISTS guidance_doc_source_issued ON mirror.guidance_doc (source, issued_on);
CREATE INDEX IF NOT EXISTS guidance_doc_topics ON mirror.guidance_doc USING gin (topics);

-- One text of a document: a file (PDF, DOCX), the body of a page, or one topic of the EUIPO
-- Guidelines (`path` = the headings above it in the table of contents). `key` names it within
-- the document (file URL, topic id). A file that changed under the same address is a new row;
-- the old one stays with superseded_at. A part the source no longer lists gets gone_at.
CREATE TABLE IF NOT EXISTS mirror.guidance_part (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  doc_id          bigint NOT NULL REFERENCES mirror.guidance_doc(id) ON DELETE CASCADE,
  key             text NOT NULL CHECK (length(key) BETWEEN 1 AND 1000),
  ord             integer NOT NULL CHECK (ord >= 0),
  title           text NOT NULL,
  path            text[] NOT NULL DEFAULT '{}',
  url             text NOT NULL,
  lang            text CHECK (lang IN ('cs','sk','en')), -- NULL: the source does not say
  fingerprint     text,                              -- the source's change marker of this part (size, hash, date)
  format          text NOT NULL CHECK (length(format) BETWEEN 1 AND 20), -- pdf, docx, html, xlsx, …
  text_status     text NOT NULL CHECK (text_status IN ('ok','empty','scan','encrypted','broken','too-large','unsupported')),
  converter       text,                              -- "pdf@1", "html@1", …
  pages           integer,
  char_count      integer NOT NULL DEFAULT 0 CHECK (char_count >= 0),
  text_sha256     text CHECK (text_sha256 IS NULL OR text_sha256 ~ '^[0-9a-f]{64}$'),
  original_sha256 text NOT NULL CHECK (original_sha256 ~ '^[0-9a-f]{64}$'),
  warnings        text[] NOT NULL DEFAULT '{}',
  first_seen_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  superseded_at   timestamptz,
  gone_at         timestamptz,
  UNIQUE (doc_id, key, original_sha256)
);

CREATE INDEX IF NOT EXISTS guidance_part_doc ON mirror.guidance_part (doc_id, ord);

-- The text, apart from the metadata so listings never touch it.
CREATE TABLE IF NOT EXISTS mirror.guidance_part_text (
  part_id bigint PRIMARY KEY REFERENCES mirror.guidance_part(id) ON DELETE CASCADE,
  dmd     text NOT NULL
);

-- The source's own bytes, once per content (the same file linked from two documents is one row).
-- `encoding`: text responses are gzipped, files that are compressed already (PDF, DOCX) are not.
CREATE TABLE IF NOT EXISTS mirror.guidance_original (
  sha256       text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  url          text NOT NULL,
  content_type text,
  bytes        integer NOT NULL CHECK (bytes >= 0),
  encoding     text NOT NULL CHECK (encoding IN ('identity','gzip')),
  body         bytea NOT NULL,
  fetched_at   timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE mirror.guidance_original ALTER COLUMN body SET STORAGE EXTERNAL;

-- Every `mirror guidance sync` of a source is one row.
CREATE TABLE IF NOT EXISTS mirror.guidance_run (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source      text NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  docs        integer NOT NULL DEFAULT 0,
  changed     integer NOT NULL DEFAULT 0,
  failed      integer NOT NULL DEFAULT 0,
  complete    boolean NOT NULL DEFAULT false,      -- the whole listing was read: what it did not list is gone
  error       text
);

CREATE INDEX IF NOT EXISTS guidance_run_source_started ON mirror.guidance_run (source, started_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON mirror.guidance_doc, mirror.guidance_part, mirror.guidance_part_text,
  mirror.guidance_original, mirror.guidance_run TO mirror_writer;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA mirror TO mirror_writer;
GRANT SELECT ON mirror.guidance_doc, mirror.guidance_part, mirror.guidance_part_text,
  mirror.guidance_original, mirror.guidance_run TO mirror_reader;
