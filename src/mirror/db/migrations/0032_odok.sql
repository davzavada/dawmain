-- The government's legislative stage (src/mirror/odok): the catalogue of
-- materials in ODok / eKLEP (Úřad vlády, https://odok.gov.cz), from its open
-- data — one JSON a year (requests_YYYY.json, the year of the record's last
-- change), each record one material: návrh zákona, nařízení vlády, věcný
-- záměr, stanovisko vlády k poslaneckému návrhu …, with its předkladatel,
-- state, připomínkové řízení and the files of its latest version.
--
-- Only the catalogue is kept. A material's versions, the comments of the
-- připomínkové řízení and the files themselves are read from the portal
-- when a user asks for one material (src/sources/odok.ts), never stored.
--
-- odok_material is linked to the Chamber's tisk by the record's own psp
-- field (číslo tisku and period) or by the Chamber's table tisk_eklep
-- (psp_eklep below, from tisky.zip): the two agree wherever both are set,
-- and each holds links the other lacks. Neither is guessed from a title.

CREATE TABLE mirror.odok_material (
  pid text PRIMARY KEY,                         -- ODok's identifier (KORND34KYGTD)
  ref text,                                     -- identifier.id_no: číslo jednací of the Úřad vlády ("518/24")
  ref_author text,                              -- identifier.id_no_ext: the předkladatel's own č. j.
  type text,                                    -- NZ, NV, NNV, PNZ, VZZ …
  type_name text,
  status text,                                  -- B, K, CE, D …
  status_name text,
  title text NOT NULL,
  author text,                                  -- author.organization.id (MV, MSP …)
  author_name text,
  created timestamptz,
  modified timestamptz NOT NULL,
  review_until timestamptz,                     -- review_process.date_finish: the end of the připomínkové řízení
  reviewers text[] NOT NULL DEFAULT '{}',       -- the bodies invited to comment
  description text,
  reason text,
  keywords text[] NOT NULL DEFAULT '{}',
  law_areas text[] NOT NULL DEFAULT '{}',
  amends text[] NOT NULL DEFAULT '{}',          -- "273/2008": the Sbírka numbers the title names
  attachments jsonb NOT NULL DEFAULT '[]'::jsonb, -- the files of the latest version: [{pid, type, type_name, name, size, modified}]
  psp_period smallint,                          -- the record's psp field
  psp_number integer,
  government_program date,                      -- government_program.date: the government meeting it is scheduled for
  title_folded text NOT NULL,                   -- lower case without diacritics, for the title filter
  text_folded text NOT NULL,                    -- the same of title, description, reason and keywords, for the word filter
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX odok_material_amends ON mirror.odok_material USING gin (amends);
CREATE INDEX odok_material_psp ON mirror.odok_material (psp_period, psp_number) WHERE psp_number IS NOT NULL;
CREATE INDEX odok_material_modified ON mirror.odok_material (modified DESC);

CREATE TABLE mirror.odok_run (
  id serial PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  complete boolean NOT NULL DEFAULT false,
  years text,                                   -- the yearly files read ("2007–2026", "2026")
  materials integer NOT NULL DEFAULT 0,         -- records read
  changed integer NOT NULL DEFAULT 0,           -- records new or newer than the stored one
  error text
);

-- The Chamber's link of a tisk to its eKLEP material (tisky.zip: tisk_eklep), written by `mirror psp sync`.
CREATE TABLE mirror.psp_eklep (
  pid text PRIMARY KEY,
  tisk_id integer NOT NULL REFERENCES mirror.psp_tisk (id) ON DELETE CASCADE
);
CREATE INDEX psp_eklep_tisk ON mirror.psp_eklep (tisk_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON mirror.odok_material, mirror.odok_run, mirror.psp_eklep TO mirror_writer;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA mirror TO mirror_writer;
GRANT SELECT ON mirror.odok_material, mirror.odok_run, mirror.psp_eklep TO mirror_reader;
