-- Sněmovní tisky of the Chamber of Deputies (src/mirror/psp): what the
-- psp_* tools read from www.psp.cz, kept in the shapes they read it.
--
-- psp_tisk and psp_part come from the Chamber's open data (tisky.zip: the
-- tables tisky, tisky_za, hist), which list every tisk and every following
-- tisk (stanovisko vlády, usnesení výboru, pozměňovací návrhy …) with its
-- kind, state and the Sbírka number it became. psp_page keeps the HTML of
-- the pages the tools parse (historie.sqw of a tisk, tiskt.sqw of a part),
-- psp_doc and psp_doc_window the text of each attached file (idd), converted
-- as the tool converts it: a PDF in windows of 60 pages.

CREATE TABLE mirror.psp_tisk (
  id integer PRIMARY KEY,                       -- tisky.id_tisk
  period smallint NOT NULL,                     -- volební období 1–10
  number integer NOT NULL,                      -- číslo tisku (ct)
  kind smallint NOT NULL,                       -- druh_tisku.id_druh
  kind_name text,
  title text NOT NULL,                          -- zkrácený název (nazev_tisku)
  full_title text,
  submitted date,
  distributed timestamp,
  state_id integer,
  state text,                                   -- stavy.popis (or typ_stavu)
  done boolean NOT NULL DEFAULT false,          -- stav typu KONEC
  acts text[] NOT NULL DEFAULT '{}',            -- "221/2006" from hist (Sbírka number and year)
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  mark text NOT NULL,                           -- hash of its open-data rows (tisky, tisky_za, hist)
  crawled_as text,                              -- the mark its pages were last fetched at
  crawled_at timestamptz,
  title_folded text NOT NULL,                   -- lower case without diacritics, for the title filter
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (period, number)
);
CREATE INDEX psp_tisk_acts ON mirror.psp_tisk USING gin (acts);
CREATE INDEX psp_tisk_due ON mirror.psp_tisk (period DESC, number DESC) WHERE crawled_as IS DISTINCT FROM mark;

CREATE TABLE mirror.psp_part (
  tisk_id integer NOT NULL REFERENCES mirror.psp_tisk (id) ON DELETE CASCADE,
  part integer NOT NULL,                        -- číslo za lomítkem (0 = the tisk as submitted is not here)
  suffix text NOT NULL DEFAULT '',              -- cislo_za_post (a) or Z/Z1/Z2
  kind smallint,
  kind_name text,
  title text NOT NULL,
  full_title text,
  distributed timestamp,
  result text,                                  -- vysledek.druh_vysledek (Souhlas, Nesouhlas …)
  title_folded text NOT NULL,
  PRIMARY KEY (tisk_id, part, suffix)
);

CREATE TABLE mirror.psp_page (
  url text PRIMARY KEY,                         -- the address the tool asks (historie.sqw / tiskt.sqw)
  tisk_id integer REFERENCES mirror.psp_tisk (id) ON DELETE CASCADE,
  status smallint NOT NULL,                     -- HTTP status the page answered (200, 404)
  html text,
  fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX psp_page_tisk ON mirror.psp_page (tisk_id);

CREATE TABLE mirror.psp_doc (
  id integer PRIMARY KEY,                       -- idd (orig2.sqw?idd=)
  url text NOT NULL,                            -- the file read: the original, or its PDF rendition (&pdf=1)
  format text NOT NULL,                         -- pdf, docx, html, doc, rtf, unknown
  pages integer,                                -- a PDF's pages; its text is in psp_doc_window
  text text,                                    -- docx and html
  error jsonb,                                  -- the tool's own refusal when the file cannot be read: {kind, message, hint}
  bytes integer,
  fetched_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE mirror.psp_doc_window (
  doc_id integer NOT NULL REFERENCES mirror.psp_doc (id) ON DELETE CASCADE,
  from_page integer NOT NULL,
  to_page integer NOT NULL,
  text text NOT NULL,
  warnings text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (doc_id, from_page)
);

CREATE TABLE mirror.psp_run (
  id serial PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  complete boolean NOT NULL DEFAULT false,
  tisky integer NOT NULL DEFAULT 0,
  crawled integer NOT NULL DEFAULT 0,
  pages integer NOT NULL DEFAULT 0,
  docs integer NOT NULL DEFAULT 0,
  error text
);

GRANT SELECT, INSERT, UPDATE, DELETE ON mirror.psp_tisk, mirror.psp_part, mirror.psp_page, mirror.psp_doc, mirror.psp_doc_window, mirror.psp_run TO mirror_writer;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA mirror TO mirror_writer;
GRANT SELECT ON mirror.psp_tisk, mirror.psp_part, mirror.psp_page, mirror.psp_doc, mirror.psp_doc_window, mirror.psp_run TO mirror_reader;
