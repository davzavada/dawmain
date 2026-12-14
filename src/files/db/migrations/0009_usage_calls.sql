-- Tool calls in 5-minute buckets, per caller and tool (Správa → Využití:
-- the course of a day and its spikes; usage_daily keeps the per-day totals).
-- Counts only, never the arguments of a call — the same data as the
-- 'calls:<who>:<tool>' rows of usage_daily at a finer grain, kept a shorter
-- time (USAGE_CALLS_KEEP_DAYS in src/files/db/usage.ts). Not library-scoped,
-- so no row-level security (as usage_daily).

CREATE TABLE IF NOT EXISTS usage_calls (
  bucket timestamptz NOT NULL,                       -- start of the 5-minute bucket
  who    text        NOT NULL CHECK (who ~ '^(user_[A-Za-z0-9]+|shared|anon)$'),
  tool   text        NOT NULL CHECK (tool ~ '^[a-z0-9_]{1,64}$'),
  calls  integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, who, tool)
);
CREATE INDEX IF NOT EXISTS usage_calls_who ON usage_calls (who, bucket);

GRANT SELECT, INSERT, UPDATE, DELETE ON usage_calls TO dawmain_app;
