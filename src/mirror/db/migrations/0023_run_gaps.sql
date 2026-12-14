-- A listing that came back short (a search page, a day, a view) costs every decision behind it,
-- and until now said so only in the log. Each such unit of a run is kept here — [{unit, reason}] —
-- so `mirror status` shows partial coverage without grepping the journal.
ALTER TABLE mirror.sync_run ADD COLUMN IF NOT EXISTS gaps jsonb NOT NULL DEFAULT '[]'::jsonb;
