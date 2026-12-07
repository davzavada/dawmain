-- How a decision came out, in one vocabulary across the courts (src/mirror/outcome.ts).
--
-- codes   what the decision did, in the order its výroky say it: vyhoveno, zamitnuto, odmitnuto,
--         zastaveno, potvrzeno, zmeneno, zruseno, vina, zprosteni, jine. Empty when the mirror
--         has neither the court's own word nor a výrok to read.
-- label   the court's own label where it gives one ("zrušeno a vráceno", "VYHOVENI, ZAMITNUTI").
-- via     'metadata' (justice.cz caseResultType, the NSS "Výrok rozhodnutí NSS") or 'vyrok'
--         (read from decision_verdict).
-- A row per decision read, so the row is also the state (as provision_state): `mirror outcomes`
-- processes the decisions without one, with another text or from an older version.

CREATE TABLE IF NOT EXISTS mirror.decision_outcome (
  decision_id bigint PRIMARY KEY REFERENCES mirror.decision(id) ON DELETE CASCADE,
  codes       text[] NOT NULL DEFAULT '{}',
  label       text,
  via         text CHECK (via IS NULL OR via IN ('metadata', 'vyrok')),
  text_sha256 text,
  version     integer NOT NULL,
  done_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS decision_outcome_codes ON mirror.decision_outcome USING gin (codes);

GRANT SELECT, INSERT, UPDATE, DELETE ON mirror.decision_outcome TO mirror_writer;
GRANT SELECT ON mirror.decision_outcome TO mirror_reader;
