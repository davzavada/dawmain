-- Who decided: the judges of a decision, each with a role (src/mirror/judges.ts).
--
-- decision_judge   one row per judge of a decision. `name` is the nominative ("Jan Novák"), read from
--                  the signature (via 'podpis'), the court's own record ('metadata': the NSS and NALUS
--                  soudce zpravodaj, the justice.cz solver) or resolved from the záhlaví against the
--                  names the mirror knows ('zahlavi'). A bench member no known name explains is kept
--                  the way the záhlaví wrote it ("Marie Vokřinkové") with resolved = false.
--                  name_key is the folded "surname given" ("novak jan"), surname_key its first word:
--                  what the judge filter of /v1/search compares.
-- judge_name       the names seen in the nominative and how often — the dictionary the záhlaví's
--                  declined forms are resolved against. Rebuilt from decision_judge by `mirror judges`.
-- judge_state      what decision_judge was derived from, per decision (as provision_state): the text
--                  and the extractor version. `mirror judges` processes what is missing or stale.

CREATE TABLE IF NOT EXISTS mirror.decision_judge (
  decision_id bigint   NOT NULL REFERENCES mirror.decision(id) ON DELETE CASCADE,
  ord         smallint NOT NULL,
  name        text     NOT NULL,
  name_key    text     NOT NULL,
  surname_key text     NOT NULL,
  role        text     NOT NULL CHECK (role IN ('predseda', 'samosoudce', 'clen')),
  rapporteur  boolean  NOT NULL DEFAULT false,
  via         text     NOT NULL CHECK (via IN ('podpis', 'metadata', 'zahlavi')),
  resolved    boolean  NOT NULL DEFAULT true,
  PRIMARY KEY (decision_id, ord)
);
CREATE INDEX IF NOT EXISTS decision_judge_name ON mirror.decision_judge (name_key);
CREATE INDEX IF NOT EXISTS decision_judge_surname ON mirror.decision_judge (surname_key);
-- The decisions `mirror judges --pending` reads again once the dictionary has grown.
CREATE INDEX IF NOT EXISTS decision_judge_unresolved ON mirror.decision_judge (decision_id) WHERE NOT resolved;

CREATE TABLE IF NOT EXISTS mirror.judge_name (
  name_key text    PRIMARY KEY,
  name     text    NOT NULL,
  seen     integer NOT NULL
);

CREATE TABLE IF NOT EXISTS mirror.judge_state (
  decision_id bigint PRIMARY KEY REFERENCES mirror.decision(id) ON DELETE CASCADE,
  text_sha256 text,
  version     integer NOT NULL,
  done_at     timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON mirror.decision_judge, mirror.judge_name, mirror.judge_state TO mirror_writer;
GRANT SELECT ON mirror.decision_judge, mirror.judge_name, mirror.judge_state TO mirror_reader;
