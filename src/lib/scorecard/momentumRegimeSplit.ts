// D-1866 validation (offline, a REPORT only; nothing here writes anything). Splits the evidence trades of
// the nightly shortlist rule SL.v1 by the market regime of their decision day and asks whether trend
// picks do worse in a RISK-OFF market, and whether halving their size there (momentumScale) helps.
//
// How to call (from a script or a test; all inputs are plain data):
//   const report = momentumRegimeSplit({
//     codes, tierOf, bars,              // the liquid codes, their tiers and DayBar series (oldest first)
//     indexBars,                         // the benchmark index closes [{ d, closeMicro }] (oldest first)
//     calendar,                          // CalendarRow[]: only trading days count as decision days
//     params,                            // AgentParams (regime thresholds), used when regimeByDay is absent
//     regimeByDay,                       // optional stored labels by date (regime_daily); wins over computing
//   });
// The regime of a decision day D is the state at D's close (the night the pick is made), computed point in
// time with regimeSeries from ../agents/regime.ts over the index closes up to D, or taken from the stored
// map. A decision day without a state (index history too short: "unknown") is counted in `rest` and in
// `unknownDays`. Equal-risk sizing: a trade's result is its net return divided by its stop distance (its
// result in multiples of the money put at risk); the scaled series halves the RISK-OFF trades.
import type { AgentParams } from "@/lib/agents/params";
import { regimeSeries } from "@/lib/agents/regime";
import { isTradingDay, type CalendarRow } from "@/lib/data/calendar";
import { momentumScale, RISK_OFF_LABEL } from "@/lib/picks/momentumScale";
import { shortlistEvidenceFromBars } from "@/lib/picks/shortlistLoad";
import type { DayBar } from "@/lib/picks/shortlist";
import type { Tier } from "@/lib/picks/types";

const PPM = 1_000_000; // threshold-ok: parts per million
const MILLI = 1000; // threshold-ok: milli-R reporting unit

export type IndexBar = { readonly d: string; readonly closeMicro: bigint };

export type RegimeSplitInput = {
  readonly codes: readonly string[];
  readonly tierOf: ReadonlyMap<string, Tier>;
  readonly bars: ReadonlyMap<string, readonly DayBar[]>;
  readonly indexBars: readonly IndexBar[];
  readonly calendar: readonly CalendarRow[];
  /** Needed to compute the regime from the index bars (not when `regimeByDay` covers every day). */
  readonly params?: AgentParams;
  /** Stored regime labels by date; a day found here is not recomputed. */
  readonly regimeByDay?: ReadonlyMap<string, string>;
  /** Last day of the evidence (no trade still open then is counted); default the last bar date. */
  readonly lastD?: string;
  readonly costProfile?: string;
};

export type Bucket = {
  readonly n: number;
  /** Mean net result after costs, ppm (0 when n is 0). */
  readonly meanNetPpm: number;
  /** Share of trades with a net gain, ppm (0 when n is 0). */
  readonly hitPpm: number;
  readonly medianNetPpm: number;
};

export type RegimeSplitReport = {
  readonly riskOff: Bucket;
  /** Every other label, plus the days with no state. */
  readonly rest: Bucket;
  readonly all: Bucket;
  /** Trades whose decision day has no state at all (counted in `rest`). */
  readonly unknownTrades: number;
  /**
   * Equal-risk sizing, in thousandths of the money at risk per trade (milli-R): the mean over the trades
   * with a stop distance, unscaled and with the RISK-OFF trades halved, and the totals.
   */
  readonly sizing: {
    readonly n: number;
    readonly meanUnscaledMilliR: number;
    readonly meanScaledMilliR: number;
    readonly sumUnscaledMilliR: number;
    readonly sumScaledMilliR: number;
  };
};

function bucket(nets: readonly number[]): Bucket {
  if (nets.length === 0) return { n: 0, meanNetPpm: 0, hitPpm: 0, medianNetPpm: 0 };
  const sorted = [...nets].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2; // threshold-ok: median of an even count
  const sum = sorted.reduce((a, b) => a + b, 0);
  const hits = sorted.filter((x) => x > 0).length;
  return {
    n: sorted.length,
    meanNetPpm: Math.round(sum / sorted.length),
    hitPpm: Math.floor((hits * PPM) / sorted.length),
    medianNetPpm: Math.round(median),
  };
}

/** The regime label by date from the index closes (point in time: each day uses closes up to itself). */
export function regimeLabelsFromIndex(
  indexBars: readonly IndexBar[],
  params: AgentParams,
): Map<string, string> {
  const series = regimeSeries(
    indexBars.map((b) => b.closeMicro),
    params,
  );
  const out = new Map<string, string>();
  indexBars.forEach((b, i) => out.set(b.d, series[i]!.state));
  return out;
}

export function momentumRegimeSplit(inp: RegimeSplitInput): RegimeSplitReport {
  const lastD =
    inp.lastD ??
    [...inp.bars.values()].reduce(
      (a, l) => (l.length > 0 && l[l.length - 1]!.d > a ? l[l.length - 1]!.d : a),
      "",
    );
  const trades = shortlistEvidenceFromBars({
    lastD,
    tierOf: inp.tierOf,
    codes: inp.codes,
    bars: inp.bars,
    costProfile: inp.costProfile,
  }).filter((t) => isTradingDay(t.d, inp.calendar));
  let labels: ReadonlyMap<string, string> = inp.regimeByDay ?? new Map<string, string>();
  if (inp.params !== undefined) {
    const computed = regimeLabelsFromIndex(inp.indexBars, inp.params);
    labels = new Map([...computed, ...labels]); // a stored label wins
  }
  const off: number[] = [];
  const rest: number[] = [];
  let unknownTrades = 0;
  let n = 0;
  let sumU = 0;
  let sumS = 0;
  for (const t of trades) {
    const label = labels.get(t.d);
    if (label === undefined || label === "unknown") unknownTrades += 1;
    const scale = momentumScale(label);
    const isOff = label === RISK_OFF_LABEL;
    (isOff ? off : rest).push(t.netPpm);
    if (t.stopPpm !== null) {
      const r = (t.netPpm * MILLI) / t.stopPpm; // money-float-ok: ppm ratio, a report figure
      n += 1;
      sumU += r;
      sumS += (r * Number(scale.num)) / Number(scale.den); // money-float-ok: report figure
    }
  }
  return {
    riskOff: bucket(off),
    rest: bucket(rest),
    all: bucket([...off, ...rest]),
    unknownTrades,
    sizing: {
      n,
      meanUnscaledMilliR: n === 0 ? 0 : Math.round(sumU / n),
      meanScaledMilliR: n === 0 ? 0 : Math.round(sumS / n),
      sumUnscaledMilliR: Math.round(sumU),
      sumScaledMilliR: Math.round(sumS),
    },
  };
}
