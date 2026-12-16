-- Retention (/soukromi, řádek 6: "doklad o výmazu knihovny 3 roky od výmazu").
-- 0003 kept the purge record of a library, and the emptied library row whose
-- id is the account's, for ever. Now both go 3 years after the purge; a
-- library revived since (purged_at cleared) keeps its row, and its old purge
-- record still goes after 3 years. The signature and grants stay (EXECUTE for
-- dawmain_app from 0003), so the deployed code calls it unchanged. Returns
-- the audit rows deleted, as before (a data-modifying WITH runs even unreferenced).
CREATE OR REPLACE FUNCTION files_forget_purged_audit()
  RETURNS bigint
  LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  WITH gone AS (
    DELETE FROM audit_log a USING libraries l
     WHERE a.library_id = l.id AND l.purged_at IS NOT NULL AND a.action <> 'library.purged'
    RETURNING 1
  ), expired AS (
    DELETE FROM audit_log
     WHERE action = 'library.purged' AND at < now() - interval '3 years'
    RETURNING 1
  ), emptied AS (
    DELETE FROM libraries
     WHERE purged_at < now() - interval '3 years' AND doc_count = 0
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM gone) + (SELECT count(*) FROM expired)
$$;
