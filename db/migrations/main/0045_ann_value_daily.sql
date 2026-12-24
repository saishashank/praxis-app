-- +up
-- D-1924: the nightly values of the announcement measures of the frozen CXA-004 check, stored once on the night they
-- are computed (a value not stored on the night can never be read as-seen again). One STRICT, append-only table with
-- no retention. The row with code '*' is the night's list: the full code list of the session, the value each measure
-- takes for a code with nothing to read, and a version. A code has its own row only where a measure differs from that
-- value. A rerun of the same night writes nothing (ON CONFLICT DO NOTHING on the primary key). Read only by the
-- CXA-004 look (src/lib/research/annValues/panel.ts); nothing that trades, sizes, ranks or alerts reads it.
-- The table has a `market` column, so it carries the two guard triggers of D-1810 (hand-written here: the generated
-- regions of scripts/db/gen-market-guard.mjs belong to 0039 to 0043 and are not regenerated).
CREATE TABLE ann_value_daily (
  market TEXT NOT NULL CHECK (length(market) BETWEEN 1 AND 8),
  d TEXT NOT NULL CHECK (d GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  code TEXT NOT NULL CHECK (length(code) BETWEEN 1 AND 16),
  values_json TEXT NOT NULL CHECK (json_valid(values_json) AND length(values_json) <= 100000),
  PRIMARY KEY (market, d, code)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER ann_value_daily_no_update BEFORE UPDATE ON ann_value_daily
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;
CREATE TRIGGER ann_value_daily_no_delete BEFORE DELETE ON ann_value_daily
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;
CREATE TRIGGER ann_value_daily_market_guard_ins BEFORE INSERT ON ann_value_daily
WHEN NEW.market IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM market WHERE code = NEW.market AND enabled = 1)
BEGIN
  SELECT RAISE(ABORT, 'MarketNotEnabled ann_value_daily');
END;
CREATE TRIGGER ann_value_daily_market_guard_upd BEFORE UPDATE OF market ON ann_value_daily
WHEN NEW.market IS NOT NULL AND NEW.market IS NOT OLD.market
  AND NOT EXISTS (SELECT 1 FROM market WHERE code = NEW.market AND enabled = 1)
BEGIN
  SELECT RAISE(ABORT, 'MarketNotEnabled ann_value_daily');
END;

-- +down
DROP TABLE ann_value_daily;
