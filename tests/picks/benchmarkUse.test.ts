// DAT-235 (M14 WP2): every comparison against the market uses the total-return series of
// `picks/benchmark.ts`, never the `^AXJO` price index. Two parts: a source guard (no reader outside the
// allowlist reads `index_bar` or the index code, so a new comparison has to come through
// `loadTotalReturnSeries`) and a database check that the series carries the dividends.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadTotalReturnSeries } from "@/lib/picks/benchmark";
import { setConfig } from "@/lib/config/store";
import {
  parseVendorActionsText,
  writeVendorActions,
} from "../../src/lib/data/vendorActions/vendorActions.mjs";
import { cleanupTempDbs } from "../db/helpers";
import { pipelineDb } from "../pipeline/helpers";

afterEach(cleanupTempDbs);

const SRC = path.resolve(__dirname, "../../src");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx|mjs)$/.test(n) ? [p] : [];
  });
const rel = (p: string): string => path.relative(SRC, p).split(path.sep).join("/");

// Readers of raw index levels that are NOT comparisons: the ingest and snapshot plumbing, the
// regime / A3 input of the agents, the index strip of the company page (a level and its change).
const NON_COMPARISON_READERS = new Set([
  "lib/picks/benchmark.ts",
  "lib/agents/candidates.ts",
  "lib/agents/decisionView.ts",
  "lib/agents/schema.ts",
  "lib/data/backfill/snapshotCore.mjs",
  "lib/data/backfill/snapshotLoad.mjs",
  "lib/data/index/indexBars.mjs",
  "lib/data/sources/us/index.mjs", // M20 US1 (D-1188): the US manual index CSV writer, ingest plumbing like indexBars.mjs, not a comparison
  "lib/replay/snapshotWorld.ts",
  "lib/llm/bakeoffCli.ts", // D-1870: the opt-in recall probe's realised answers (index direction over 5 sessions), not a comparison
  "lib/picks/nightIndex.ts", // D-1877/D-1882: the night's one bounded index read for the SL.res and overnight shadows, not a comparison
  "lib/scores/mlResearchLoad.ts", // D-1879: offline ML5/ML6 loader of ASX 200 closes, not a comparison
  "lib/data/sources/in/index.mjs", // M20 IN1: parses the manual index CSV into index_bar rows; a writer, not a comparison
  "lib/data/sources/in/day.mjs", // M20 IN1: the India batch 1 inserts those rows; a writer, not a comparison
  "lib/cortex/stageTables.mjs", // D-1116: names index_bar in the pinned schema-hash list; reads nothing
  "lib/cortex/stage.ts", // M15: index levels into the Cortex as-of world (regime, US index known-time), not a comparison
  "lib/ui/loaders/company.ts",
  "lib/ui/loaders/home.ts", // D-907: the ASX 200 line on Home, a level and its change (as the company page), not a comparison
  "lib/arena/diagnose.ts", // read-only signals diagnosis (#58): counts index rows to check regime coverage, not a comparison
  "lib/regime/alt/evaluate.ts", // D-1541 (M22 E5): the shadow market-state check reads the index close 20 sessions on to score the state it named; a check of a reading, not a comparison of a strategy with the market
  "lib/learning/dailyLoad.ts", // D-921: the day's AXJO level move, one of the mover causes ("the market moved"); a description of a day, not a comparison of a strategy with the market
  "lib/cortex/monitors/promotion.ts", // M23 M1 (D-1615): the market-adjusted 20-session return of flagged codes, on the Cortex's own price-index basis (as its outcomes); a monitor reading, not a comparison of a strategy with the market
  "lib/research/meters/common.ts", // M23 M3 (D-1720): the movers meters' market-adjusted returns on the Cortex price-index basis; a count and a gross excess for a shadow meter, not a comparison
]);

describe("DAT-235: market comparisons use the total-return series", () => {
  it("no other source file reads index_bar: a comparison goes through picks/benchmark", () => {
    const readers = walk(SRC)
      .filter((p) => /\bindex_bar\b/.test(readFileSync(p, "utf8")))
      .map(rel)
      .filter((r) => !NON_COMPARISON_READERS.has(r));
    expect(readers).toEqual([]);
  });

  it("the series reinvests the ETF dividends when vendor coverage reaches the window start", async () => {
    const db = await pipelineDb();
    await setConfig(db, {
      key: "c1_etf_code",
      value: "ZZETF",
      userId: null,
      now: "2030-01-01T00:00:00.000Z",
    });
    const days = ["2030-01-02", "2030-01-03", "2030-01-04"];
    for (const d of days) {
      await db.execute({
        sql: "INSERT INTO index_bar (market, index_code, d, o_micro, h_micro, l_micro, c_micro, source, published_at, ingested_at) VALUES ('AU','AXJO',?,?,?,?,?,'yahoo_index',?,?)",
        args: [
          d,
          100_000_000,
          100_000_000,
          100_000_000,
          100_000_000,
          `${d}T07:00:00.000Z`,
          `${d}T07:00:00.000Z`,
        ],
      });
      await db.execute({
        sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
              VALUES ('AU','ZZETF',?,50,50,50,50,1000,'yahoo_eod',?,?)`,
        args: [d, `${d}T07:00:00.000Z`, `${d}T07:00:00.000Z`],
      });
    }
    const rows = parseVendorActionsText(
      JSON.stringify([
        {
          code: "ZZETF",
          ex_date: "2029-12-15",
          kind: "dividend",
          amount: 0.5,
          currency: "AUD",
          source: "yahoo",
          fetched_at: "2030-01-01T07:30:00.000Z",
        },
        {
          code: "ZZETF",
          ex_date: "2030-01-03",
          kind: "dividend",
          amount: 0.5,
          currency: "AUD",
          source: "yahoo",
          fetched_at: "2030-01-04T07:30:00.000Z",
        },
      ]),
    ).rows;
    await writeVendorActions(db, { rows });
    const r = await loadTotalReturnSeries(db, "AU", "AXJO", "2030-01-02", "2030-01-04");
    expect(r.basis).toBe("total_return");
    // flat index; 0.5 on a 50 ETF close is +1% on the ex-date session, held after
    expect(r.series.map((p) => p.levelMicro)).toEqual([100_000_000n, 101_000_000n, 101_000_000n]);
  });
});
