-- +up
-- D-1867: the nightly score (0 to 100) of every liquid company (U1/U2, active) with the three reasons behind it.
-- One STRICT, append-only table: a score is a record of what the rules said on that night, never edited, so a
-- rerun of the same night writes nothing new (INSERT OR IGNORE on the primary key). No table of an earlier
-- migration changes. Nothing that trades, sizes, stops or alerts reads it: it is shown on the company page and the
-- market list, and checked against random picks by the pre-registered trial (src/lib/scores/scoreTrial.ts).
-- The table has a `market` column, so it carries the two guard triggers of D-1810 (hand-written here: the
-- generated regions of scripts/db/gen-market-guard.mjs belong to 0039 to 0043 and are not regenerated).
CREATE TABLE universe_score (
  market TEXT NOT NULL CHECK (length(market) BETWEEN 1 AND 8),
  d TEXT NOT NULL CHECK (d GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  code TEXT NOT NULL CHECK (length(code) BETWEEN 1 AND 16),
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  factors_json TEXT NOT NULL CHECK (json_valid(factors_json) AND length(factors_json) <= 2000),
  drivers_json TEXT NOT NULL CHECK (json_valid(drivers_json) AND length(drivers_json) <= 2000),
  version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 16),
  created_at TEXT NOT NULL CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'),
  PRIMARY KEY (market, d, code)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_universe_score_code ON universe_score (market, code, d);
CREATE TRIGGER universe_score_no_update BEFORE UPDATE ON universe_score
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;
CREATE TRIGGER universe_score_no_delete BEFORE DELETE ON universe_score
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;
CREATE TRIGGER universe_score_market_guard_ins BEFORE INSERT ON universe_score
WHEN NEW.market IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM market WHERE code = NEW.market AND enabled = 1)
BEGIN
  SELECT RAISE(ABORT, 'MarketNotEnabled universe_score');
END;
CREATE TRIGGER universe_score_market_guard_upd BEFORE UPDATE OF market ON universe_score
WHEN NEW.market IS NOT NULL AND NEW.market IS NOT OLD.market
  AND NOT EXISTS (SELECT 1 FROM market WHERE code = NEW.market AND enabled = 1)
BEGIN
  SELECT RAISE(ABORT, 'MarketNotEnabled universe_score');
END;

-- +down
DROP TABLE universe_score;
