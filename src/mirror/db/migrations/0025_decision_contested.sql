-- The chain of instances: which decisions a decision reviews (src/mirror/contested.ts).
--
-- decision_contested  one row per decision named in the záhlaví as what the remedy was filed against
--                     ("o dovolání proti rozsudku Krajského soudu v Brně ze dne …, č. j. …", via
--                     'zahlavi'), and per decision the justice.cz record lists as confirmed, changed,
--                     set aside, corrected or completed ('metadata'). `keys` are the identifier keys of
--                     its file numbers — what mirror.decision_key holds; a row links to the stored
--                     decision carrying one of them, decided on `decided_on` by `court` (the canonical
--                     name of src/mirror/courts.ts; compared by the API, which knows how each source
--                     writes its courts). The link is made when asked for, so a decision the mirror
--                     gets later is found too. Read the other way round the table says who reviewed a
--                     decision and — with decision_outcome — how that ended.
-- contested_state     what decision_contested was derived from, per decision (as judge_state).

CREATE TABLE IF NOT EXISTS mirror.decision_contested (
  decision_id bigint   NOT NULL REFERENCES mirror.decision(id) ON DELETE CASCADE,
  ord         smallint NOT NULL,
  keys        text[]   NOT NULL,
  reference   text     NOT NULL,
  court       text     NOT NULL,
  decided_on  date,
  kind        text     CHECK (kind IS NULL OR kind IN ('rozsudek', 'usneseni', 'nalez', 'prikaz', 'rozkaz', 'rozhodnuti')),
  relation    text     NOT NULL CHECK (relation IN ('prezkum', 'oprava', 'doplneni')),
  via         text     NOT NULL CHECK (via IN ('zahlavi', 'metadata')),
  PRIMARY KEY (decision_id, ord)
);
CREATE INDEX IF NOT EXISTS decision_contested_keys ON mirror.decision_contested USING gin (keys);

CREATE TABLE IF NOT EXISTS mirror.contested_state (
  decision_id bigint PRIMARY KEY REFERENCES mirror.decision(id) ON DELETE CASCADE,
  text_sha256 text,
  version     integer NOT NULL,
  done_at     timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON mirror.decision_contested, mirror.contested_state TO mirror_writer;
GRANT SELECT ON mirror.decision_contested, mirror.contested_state TO mirror_reader;
