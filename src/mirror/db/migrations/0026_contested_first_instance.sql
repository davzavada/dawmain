-- The first instance in the chain (src/mirror/contested.ts, CONTESTED_VERSION 2): a decision of the court and
-- file the záhlaví says the case is filed under ("vedené u Městského soudu v Praze pod sp. zn. 15 Cm 10/2014"),
-- as the reasoning names it ('oduvodneni'), or that file alone ('zahlavi', no date) — relation 'predchozi'.

ALTER TABLE mirror.decision_contested DROP CONSTRAINT IF EXISTS decision_contested_relation_check;
ALTER TABLE mirror.decision_contested ADD CONSTRAINT decision_contested_relation_check CHECK (relation IN ('prezkum', 'oprava', 'doplneni', 'predchozi'));
ALTER TABLE mirror.decision_contested DROP CONSTRAINT IF EXISTS decision_contested_via_check;
ALTER TABLE mirror.decision_contested ADD CONSTRAINT decision_contested_via_check CHECK (via IN ('zahlavi', 'metadata', 'oduvodneni'));
