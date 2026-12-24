// D-1912: the pre-registration draft, built from the code's own constants so the document cannot drift from the code
// (a test pins them). `buildPrereg` is pure; the CLI writes the result to docs/research/prereg/D-1912.json and NEVER writes
// the sha256 file: hashing is a separate, deliberate act that comes after the Stage 0 placebo passes.
import {
  FUND_ISIN_PREFIX,
  SPLIT_CLOSE_TOL,
  SPLIT_CLOSE_TOL_NEAR_ONE,
  SPLIT_MIN_ROWS,
  SPLIT_QTY_FACTOR,
  SPLIT_RATIOS,
  SPLIT_RATIO_TOL,
  SPLIT_VALUE_RANGE,
  SPLIT_WINDOW,
  BREAK_BOUND,
  BREAK_EXCLUDE_SESSIONS,
  FACTOR_TOL,
  LIQUID_MEDIAN_VALUE_INR,
  LIQUID_MIN_ROWS,
  LIQUID_WINDOW_SESSIONS,
  LISTED_MIN_DAYS,
  LOCK_MOVE,
  MIN_HISTORY_ROWS,
  PRICE_EQ_TOL,
  PRICE_FLOOR_INR,
} from "./clean";
import {
  BH_Q,
  ENTER_PCT,
  ERAS_POSITIVE_MIN,
  FILL_DEFER_MAX,
  IN_ROUND_TRIP,
  LOWER_BOUND_LEVEL,
  MIN_UNIVERSE,
  NW_LAG,
  PASS_T,
  PLACEBO_SE,
  REGIME_VETO_T,
  ROUND_TRIP_COST,
  VARIANTS,
} from "./engine";
import { BRIDGE_MAX_GAP_SESSIONS } from "./bhavcopy";
import {
  ERAS,
  REGIME_MIN_BLOCKS,
  REGIME_MIN_VOL_HISTORY,
  REGIME_WINDOW,
  REVIEW_EVERY,
  WARMUP_SESSIONS,
  WINDOW_END,
  WINDOW_START,
} from "./schedule";

/** The files whose normalised sha256 the prereg freezes (the cleaning and engine code, and the one scorer). */
export const SOURCE_FILES: readonly string[] = [
  "src/lib/research/in/bhavcopy.ts",
  "src/lib/research/in/clean.ts",
  "src/lib/research/in/schedule.ts",
  "src/lib/research/in/engine.ts",
  "src/lib/research/in/lookScore.ts",
];

export type PreregInputs = {
  readonly sources: Readonly<Record<string, string>>;
  readonly placebo: unknown;
  readonly dataReport: unknown;
  readonly auTurnover: unknown;
};

export function buildPrereg(i: PreregInputs): Record<string, unknown> {
  return {
    id: "D-1912",
    decision: "D-1912",
    status:
      "LOCKED for the one look: D-1912.sha256 holds this file's hash, committed and pushed before any A-D1-02 value on IN exists. The Stage 0 placebo passed; the orchestrator reviewed this file on the Owner's standing instruction (no questions during the build) and the Owner reviews it at the pull request.",
    hypothesis:
      "A-D1-02 (52-week-high proximity, highProximityOf, lookback 250) held by a low-turnover rule in the liquid tiers of NSE India earns a positive excess over the equal-weight liquid universe net of 1.6 % per round trip x measured turnover. FAIL is the likely outcome and means: stop trying to harvest A-D1-02 at retail parcels, recorded.",
    stage: {
      stage0:
        "this build: loader, cleaning, validation by planted breaks and by placebo rankings, AU rank-only turnover. No A-D1-02 value, rank, portfolio or return exists on IN data.",
      stageA: "ONE look on IN, below, then spent.",
    },
    window: {
      from: WINDOW_START,
      to: WINDOW_END,
      warmupSessions: WARMUP_SESSIONS,
      data: "NSE bhavcopy, series EQ, 2018-11-12 to 2026-11-12, one file per session",
    },
    family: {
      m: 3,
      bh: { q: BH_Q, across: "V1, V2, V3" },
      universe: `liquid: median traded value over ${LIQUID_WINDOW_SESSIONS} sessions >= INR ${LIQUID_MEDIAN_VALUE_INR} (the stored IN tier U2 floor; U1 lies inside it), at least ${LIQUID_MIN_ROWS} rows in the window, listed >= ${LISTED_MIN_DAYS} calendar days (a share present on the first loaded day counts as old), raw close >= INR ${PRICE_FLOOR_INR}; scored only with ${MIN_HISTORY_ROWS} rows since its last break; not within ${BREAK_EXCLUDE_SESSIONS} sessions of a break. The U2 market-cap floor cannot be applied (no share counts on disk): a recorded deviation.`,
      enterPercentile: ENTER_PCT,
      variants: VARIANTS.map((v) => ({
        id: v.id,
        exitBelow: v.exitBelow,
        minHoldSessions: v.minHold,
      })),
      minUniverse: MIN_UNIVERSE,
      excluded: "A-D4-08 stays out (money t 0.14, SHOCK veto, nothing to cut)",
    },
    cleaning: {
      adjustment: `factor_t = PREVCLOSE_t / CLOSE_(previous row); applied when |factor - 1| > ${FACTOR_TOL}; adjusted price = raw x product of later factors`,
      priceReturnOnly:
        "no dividend is added; NSE's PREVCLOSE removes some cash dividends, which then enter as factors when above the tolerance",
      break: {
        bound: BREAK_BOUND,
        excludeSessions: BREAK_EXCLUDE_SESSIONS,
        rule: "an adjusted close-to-close move beyond the bound ends the series segment; the share is unscored for the exclusion sessions and its history restarts at the break; a held or benchmark name that breaks inside a block keeps its raw adjusted price path (a crash is a loss; a demerger shows as a loss, which is CONSERVATIVE for demergers; decided before the look); the exclusion bars only new entries and benchmark membership after the break",
      },
      circuitLock: {
        move: LOCK_MOVE,
        priceEqualityTolerance: PRICE_EQ_TOL,
        rule:
          "no fill when OPEN = HIGH = LOW, or OPEN equals the previous HIGH (scaled by the factor) and the close-to-close move from PREVCLOSE is >= +19.5 %, or OPEN equals the previous LOW and the move is <= -19.5 %; a fill defers up to " +
          FILL_DEFER_MAX +
          " sessions, else the order is dropped (an exit is retried at the next review)",
      },
      splitDetector: {
        why: "NSE PREVCLOSE is not re-based for splits, bonuses or demergers",
        ratios: SPLIT_RATIOS,
        rule: `a day whose raw OPEN / previous raw CLOSE lies within ${SPLIT_RATIO_TOL} (relative) of a listed ratio, whose CLOSE / previous CLOSE lies within ${SPLIT_CLOSE_TOL} of it (${SPLIT_CLOSE_TOL_NEAR_ONE} for ratios between 1/2 and 1), that is not a flat open = high = low day, whose own quantity is at least (1 / ratio) / ${SPLIT_QTY_FACTOR} of the previous median, and for which the median traded quantity of the next ${SPLIT_WINDOW} rows over the previous ${SPLIT_WINDOW} (at least ${SPLIT_MIN_ROWS} each side) is within a factor ${SPLIT_QTY_FACTOR} of 1 / ratio and the median traded value ratio lies in [${SPLIT_VALUE_RANGE[0]}, ${SPLIT_VALUE_RANGE[1]}] is a split: the listed ratio is applied to every earlier price (no break). A day PREVCLOSE already re-based is never a candidate, an ISIN bridge is one entity, so nothing is adjusted twice. If not confirmed the break rule applies.`,
        addedAfterSeeingData:
          "the close-ratio test, the flat-day test and the day-quantity test were added after a first pass showed demergers (SIEMENS 2025-04-07) and 20 % lower-circuit days (FCSSOFT, MVL) detected as splits; they use no return of any ranking",
        quantitiesOfEarlierRowsAreNotRestated:
          "only prices are adjusted; the quantity ratio is used only for confirmation",
        knownLimit:
          "a 1:4 bonus (0.8) or 1:3 (0.75) looks like a 20 to 25 % circuit fall; the tight close test and the quantity tests cut but do not remove that confusion",
      },
      fundsExcluded: {
        prefix: FUND_ISIN_PREFIX,
        rule: "every share whose ISIN starts with this prefix (ETFs and mutual-fund units) is out of the liquid universe, the portfolio candidates and the benchmark",
      },
      isinBridge: `a new ISIN under the same symbol within ${BRIDGE_MAX_GAP_SESSIONS} sessions of an old ISIN's last row continues it; delisted ISINs are kept to their last day`,
      stoppedTrading:
        "a held name that stops trading is closed at its last adjusted close; no delisting loss is modelled beyond it (flagged)",
    },
    schedule: {
      reviewEverySessions: REVIEW_EVERY,
      day1: `the first session on or after ${WINDOW_START} with at least ${WARMUP_SESSIONS} sessions of history`,
      fill: "the open of the next session; blocks are non-overlapping 20-session blocks",
      eras: ERAS,
    },
    regimeProxy: {
      why: "no IN index on disk",
      universe:
        "equal-weight (winsorised 1/99) one-session return of the liquid universe (no history requirement)",
      window: REGIME_WINDOW,
      classes: {
        SHOCK: "60-session return < 0 and 60-session volatility above its expanding median",
        QUIET_DOWN: "return < 0, volatility at or below its expanding median",
        TURBULENT_UP: "return >= 0, volatility above",
        CALM_UP: "return >= 0, volatility at or below",
        NA: `fewer than ${REGIME_MIN_VOL_HISTORY} volatility values yet`,
      },
      minBlocksForVeto: REGIME_MIN_BLOCKS,
    },
    statistic: {
      perBlock:
        "portfolio mean (equal weight) minus the winsorised (1/99) equal-weight mean of the review's eligible universe; each held name's block return is clipped to the same 1/99 cut-offs of that universe (symmetric winsorising); price return",
      cost: {
        roundTrip: ROUND_TRIP_COST,
        rule: "round-trip cost x one-way turnover, turnover = names bought in the block / names held in the block; the first block buys everything (charged); the D-1906 AU basis, deliberately conservative: no cheaper basis may be picked later",
      },
      test: { nwLagBlocks: NW_LAG, oneSidedT: PASS_T, bhQ: BH_Q, p: "1 - Phi(t) of the net NW t" },
      pass: {
        eras: `net mean > 0 in at least ${ERAS_POSITIVE_MIN} of 3 eras`,
        regimeVeto: `no regime with at least ${REGIME_MIN_BLOCKS} blocks and net NW t <= ${REGIME_VETO_T}`,
      },
      reportOnly: [
        "IC and its t",
        "gross",
        "turnover",
        `break-even cost c* = mean gross excess / mean turnover with its ${LOWER_BOUND_LEVEL * 100} % lower bound (delta method, turnover fixed)`,
        `net at IN cost (${IN_ROUND_TRIP} round trip, 0.25 % a side)`,
        "net at AU P6 round-trip costs for parcels of 500, 1,000 and 2,000 Australian dollars (tierRoundTripPpm at the U1 and U2 ADV floors)",
        "a rerun with PREVCLOSE-implied dividends removed (reviewer A): listed, report only, not a gate",
      ],
      expectedPassChance: "about 15 to 30 %; FAIL is likely",
    },
    stage0Validation: {
      planted:
        "synthetic series: a planted split and a planted bonus are removed by the chain; a planted unexplained break is excluded (unit tests)",
      placebo: {
        rule: `random and shuffled rankings (read no price), V1/V2/V3, 1.6 % x turnover; PASS when the top excess gross lies within 0 +/- ${PLACEBO_SE} SE and the hit rate within ${PLACEBO_SE} binomial SDs of 0.5`,
        result: i.placebo,
        ifItFails:
          "stop and fix the cleaning code BEFORE hashing, never during or after the look; any threshold changed after a failed placebo is stated in this file",
      },
      dataReport: i.dataReport,
      auRankOnlyTurnover: i.auTurnover,
    },
    sources: i.sources,
    statements: [
      "The thresholds were chosen knowing D-1906's AU turnover (64 % x 1.6 %).",
      "Price return only on both sides: a small yield bias sits in the excess.",
      "c* is an India estimate, not an AU one.",
      "An IN PASS is not AU proof (transfer limit): 'transfer laundering' is a named risk.",
      "If the Stage 0 placebo fails, stop and fix the cleaning code before hashing, never during or after the look.",
      "Stage 0 changes made after seeing placebo data (no A-D1-02 value existed): (1) the portfolio side is now clipped to the benchmark's 1/99 cut-offs, because a raw portfolio mean against a winsorised benchmark gave every portfolio a lift (about +0.012 % a block on the same random portfolios); (2) the placebo hash is now sha256, because the earlier FNV-1a hash gave correlated streams for similar seed labels (40 seeds of one label family showed a random-V1 excess of +0.067 % a block, t 2.8, which vanished under sha256: +0.004 %, t 0.17), so the earlier extra-seed pass shares were not independent evidence.",
      "Finding at Stage 0: the bhavcopy PREVCLOSE is NOT re-based for splits, bonuses or demergers (HDFCBANK 2019-09-19, RELIANCE 2024-10-28, SIEMENS 2025-04-07 show the raw previous close). A deterministic detector (cleaning.splitDetector) now repairs the confirmed cases; the residual unexplained breaks (demergers, crashes, unconfirmed ratios) stay excluded. THE RESIDUAL EXCLUSION IS A KNOWN BIAS: a share that breaks is unscored for the exclusion sessions and until a full look-back exists again, and demergers and crashes are the shares dropped; the residual counts are in stage0Validation.dataReport (liquidBreaks).",
      "The rerun with PREVCLOSE-implied dividends removed is NOT built (listed only): it needs a dividend-adjusted return path through the engine.",
      "Cleaning freedom after a peek is the biggest risk, hence the source hashes above before any value exists.",
    ],
    liveGate: {
      requires: [
        "IN PASS",
        "at least 1 completed AU shadow block with no HARM",
        "the Owner's real round-trip cost <= the c* lower bound",
        "the Owner's yes",
        "at most 10 % of the book",
        "automatic stop on HARM",
      ],
      label: "ranks well in AU; profit after cost shown in India only, not proven in AU",
      nothingChangesInJanuary: true,
    },
    lookGuards:
      "the look command refuses unless this file exists, D-1912.sha256 matches it, every source file's sha256 matches the table above, --i-am-the-one-look is given, and no look record exists in --out; the record is created (exclusive) before any value is computed",
  };
}
