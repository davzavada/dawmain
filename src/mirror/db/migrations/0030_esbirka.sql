-- Czech legislation (e-Sbírka) kept locally: src/mirror/esbirka. Loaded from e-Sbírka's own
-- open data (CC BY 4.0, a new set every night), never from its REST API: every act of every
-- collection, every time version (znění), every node of every version and every fragment's text.
-- The e-Sbírka tools read these tables first; the live API answers only what is not here.
--
-- Stored is what e-Sbírka publishes, in its own words and codes; nothing is derived but the
-- search columns (words, name_tsv, tsv), which `mirror esbirka reindex` rebuilds at any time.

-- One row per act: "sb/2012/89" (collection/year/number, the act's ELI).
CREATE TABLE IF NOT EXISTS mirror.esb_act (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z0-9]+/\d{4}/[^/]+$'),
  collection  text NOT NULL,                 -- sb, sm, ul0, ul1 … (cis-esb-sbírka)
  year        smallint NOT NULL,
  number      text NOT NULL,
  citation    text NOT NULL,                 -- "89/2012 Sb."
  title       text NOT NULL,                 -- akt-název-vyhlášený: "Zákon občanský zákoník"
  meta        jsonb NOT NULL DEFAULT '{}'::jsonb, -- 006PravniAktMetadata: short title, repeal, kind …
  repealed_by text,                          -- "89/2012 Sb.": the one act linked as repealing it (DER_RUSI)
  -- Search (derived): every lexeme of every version, without positions (all words / any word /
  -- excluded words), and the names the act is known by (title cut before its amendments, short title).
  words       tsvector,
  name_tsv    tsvector,
  indexed_as  text,                          -- what `words` was derived from (index version and the versions' change marks)
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS esb_act_words ON mirror.esb_act USING gin (words);
CREATE INDEX IF NOT EXISTS esb_act_name_tsv ON mirror.esb_act USING gin (name_tsv);

-- One row per time version: its znění-dokument-id, the id the nodes name it by.
CREATE TABLE IF NOT EXISTS mirror.esb_version (
  id               bigint PRIMARY KEY,
  act_id           text NOT NULL REFERENCES mirror.esb_act(id) ON DELETE CASCADE,
  key              text NOT NULL CHECK (key ~ '^\d{4}-\d{2}-\d{2}$'),  -- 0000-00-00 = as announced
  effective_from   date,
  effective_to     date,
  repealed         boolean NOT NULL DEFAULT false,   -- znění-je-zrušen
  never_effective  boolean NOT NULL DEFAULT false,   -- znění-nikdy-nebyl-účinný
  subtype          text,                             -- ZAKON, VYHLASKA, NARIZENI_VLADY …
  title_citation   text,                             -- "o výkonu znalecké činnosti"
  kind             text,                             -- KONSOL …  (cis-esb-typ-znění)
  state            text,                             -- PUBLIKOV … (cis-esb-stav-vyhlášení-aktu)
  changed          text,                             -- znění-datum-čas-poslední-změny as e-Sbírka writes it: its change mark
  announced_at     timestamptz,                      -- the issue of the Sbírka it was announced in
  act_effective_from date,
  act_repealed_on  date,
  nodes_expected   integer NOT NULL DEFAULT 0,       -- nodes 001 lists for it
  nodes            integer NOT NULL DEFAULT 0,       -- nodes stored
  loaded_as        text,                             -- the change mark the nodes were loaded at; NULL = text not loaded (yet)
  meta             jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (act_id, key)
);

-- What a version says about other acts: the version it made (NOVELA_ZNENI), the acts it
-- changes (DER_MENI) or repeals (DER_RUSI), carries out (PROVADEC) … References are not kept.
CREATE TABLE IF NOT EXISTS mirror.esb_link (
  version_id bigint NOT NULL REFERENCES mirror.esb_version(id) ON DELETE CASCADE,
  type       text NOT NULL,
  to_act     text NOT NULL,
  to_key     text NOT NULL DEFAULT '',
  PRIMARY KEY (version_id, type, to_act, to_key)
);

CREATE INDEX IF NOT EXISTS esb_link_to ON mirror.esb_link (to_act, type);

-- One row per fragment: the text unit e-Sbírka shares between the versions that did not change it.
CREATE TABLE IF NOT EXISTS mirror.esb_fragment (
  id      bigint PRIMARY KEY,
  act_id  text,                              -- the act whose versions show it (the first seen)
  kind    text,                              -- Paragraf, Odstavec_Dc, PPC … (cis-esb-typ-fragmentu)
  xhtml   text,
  tsv     tsvector                           -- its words with positions (phrase search), built by the app
);

CREATE INDEX IF NOT EXISTS esb_fragment_tsv ON mirror.esb_fragment USING gin (tsv);
CREATE INDEX IF NOT EXISTS esb_fragment_act ON mirror.esb_fragment (act_id);

-- One row per node of a version, in text order: e-Sbírka's hierarchy key compares bytewise in
-- the order of the text ("/2/1/3/" → 6ADEF7D3, its children after it).
CREATE TABLE IF NOT EXISTS mirror.esb_node (
  version_id  bigint NOT NULL REFERENCES mirror.esb_version(id) ON DELETE CASCADE,
  ord         bytea NOT NULL,
  fragment_id bigint NOT NULL,
  path        text NOT NULL,                 -- after the version: dokument/norma/cast_1/par_1/odst_1
  cite        text,                          -- e-Sbírka's designation: "§ 1 písm. a)", "Část 2 Hlava 1", "pozn. 43a"
  depth       smallint NOT NULL,
  PRIMARY KEY (version_id, ord)
);

-- Every `mirror esbirka sync` is one row.
CREATE TABLE IF NOT EXISTS mirror.esb_run (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  versions     integer NOT NULL DEFAULT 0,   -- versions in the open data
  loaded       integer NOT NULL DEFAULT 0,   -- versions whose text was (re)loaded
  removed      integer NOT NULL DEFAULT 0,   -- versions no longer published
  fragments    integer NOT NULL DEFAULT 0,   -- fragments written
  complete     boolean NOT NULL DEFAULT false,
  error        text
);

GRANT SELECT, INSERT, UPDATE, DELETE ON mirror.esb_act, mirror.esb_version, mirror.esb_link,
  mirror.esb_fragment, mirror.esb_node, mirror.esb_run TO mirror_writer;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA mirror TO mirror_writer;
GRANT SELECT ON mirror.esb_act, mirror.esb_version, mirror.esb_link,
  mirror.esb_fragment, mirror.esb_node, mirror.esb_run TO mirror_reader;
