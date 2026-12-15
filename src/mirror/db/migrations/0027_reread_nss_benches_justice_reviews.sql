-- Two readers changed (12/2026); the decisions they read wrongly are marked to be read again. Version 0 is no
-- reader's version, so `mirror judges` and `mirror contested` (and the nightly sync, which runs both) take
-- them as stale. Nothing is deleted here: the readers replace the rows of the decisions they read.
--
-- 1. NSS benches (src/mirror/judges.ts): the zpravodaj of the court's record was added beside a whole bench
--    named in the záhlaví — eight judges in a rozšířený senát of seven. Every NSS decision with four or
--    more judges, one of them from the record, is read again.
UPDATE mirror.judge_state s SET version = 0
WHERE s.decision_id IN (
  SELECT j.decision_id
  FROM mirror.decision_judge j JOIN mirror.decision d ON d.id = j.decision_id
  WHERE d.source = 'nss'
  GROUP BY j.decision_id
  HAVING count(*) >= 4 AND bool_or(j.via = 'metadata' AND j.rapporteur)
);

-- 2. The chain of instances at the obecné soudy (src/mirror/contested.ts): the justice.cz record of a
--    first-instance decision names the appellate decision that changed it, and that was stored as what the
--    first-instance decision reviews. Every decision with such a link to a later decision is read again.
UPDATE mirror.contested_state s SET version = 0
WHERE s.decision_id IN (
  SELECT c.decision_id
  FROM mirror.decision_contested c JOIN mirror.decision d ON d.id = c.decision_id
  WHERE d.source = 'justice' AND c.via = 'metadata' AND c.decided_on > d.decided_on
);
