// D-1885 offline report (a REPORT only; nothing live reads it): splits closed pick outcomes into buckets and
// asks whether the buckets differ. A bucket gives n, mean, median, hit rate and the hit rate minus the base
// rate; every pair of buckets gets a two-sided Welch t on the returns. Inputs are plain arrays the caller
// supplies (return in ppm, tier, flags, OHLC arrays): no database.
//
// Named splitters for research round 3:
//   F4 by liquidity tier (U1/U2/U3), by news on the drop day (yes/no), by price floor (< A$0.50 / >= A$0.50)
//      (Chai and Do on the ASX; Chan 2003 "Stock price reaction to news and no-news"; Gaunt and Gray).
//   F3 by pre-announcement run-up (abnormal return of the 5 sessions before day 0 against the ASX 200, top
//      quintile vs the rest; ASIC REP 787) and by clustered release (>= 3 announcements by the code on day 0).
//   any family by overnight vs intraday share of the holding return (close-to-open vs open-to-close sums;
//      Lou, Polk and Skouras 2019).
import { studentTTwoSided } from "@/lib/stats/studentT";

const TWO = 2; // threshold-ok: middle pair of an even count
const PRICE_FLOOR_MICRO = 500_000n; // threshold-ok: D-1885 A$0.50 price floor, money micro
const RUN_UP_SESSIONS = 5; // threshold-ok: D-1885 sessions before day 0 (ASIC REP 787 method)
const TOP_QUINTILE = 0.8; // threshold-ok: D-1885 quantile cut of the top fifth
const CLUSTER_MIN = 3; // threshold-ok: D-1885 announcements by one code on day 0 that make a cluster
const MIN_WELCH_N = 2; // threshold-ok: a variance needs two rows

export type Outcome = { readonly retPpm: number };

export type BucketStats = {
  readonly key: string;
  readonly n: number;
  /** Mean return, ppm. */
  readonly meanPpm: number;
  readonly medianPpm: number;
  /** Share of outcomes with a return above zero. */
  readonly hitRate: number;
  /** hitRate minus the base hit rate of the whole sample (or the base the caller gave). */
  readonly hitMinusBase: number;
};

export type WelchResult = {
  readonly t: number;
  readonly df: number;
  /** Two-sided p-value. */
  readonly p: number;
  /** mean(a) − mean(b), ppm. */
  readonly diffPpm: number;
};

export type BucketPair = {
  readonly a: string;
  readonly b: string;
  /** null when a bucket has fewer than 2 rows or both variances are zero. */
  readonly welch: WelchResult | null;
};

export type SplitReport = {
  readonly name: string;
  readonly n: number;
  readonly baseHitRate: number;
  readonly buckets: readonly BucketStats[];
  readonly pairs: readonly BucketPair[];
  /** Rows the splitter could not place (bucket key null). */
  readonly unplaced: number;
};

const meanOf = (xs: readonly number[]): number =>
  xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;

export function median(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / TWO);
  return s.length % TWO === 1 ? s[m]! : (s[m - 1]! + s[m]!) / TWO;
}

/** Linear-interpolated quantile q in [0, 1] of a sample (NaN for an empty one). */
export function quantile(xs: readonly number[], q: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = q * (s.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

/** Two-sided Welch t test of mean(a) = mean(b); null when a sample has under 2 rows or no variance at all. */
export function welchT(a: readonly number[], b: readonly number[]): WelchResult | null {
  if (a.length < MIN_WELCH_N || b.length < MIN_WELCH_N) return null;
  const ma = meanOf(a);
  const mb = meanOf(b);
  const va = a.reduce((s, v) => s + (v - ma) ** 2, 0) / (a.length - 1);
  const vb = b.reduce((s, v) => s + (v - mb) ** 2, 0) / (b.length - 1);
  const sa = va / a.length;
  const sb = vb / b.length;
  const se2 = sa + sb;
  if (!(se2 > 0)) return null;
  const t = (ma - mb) / Math.sqrt(se2);
  const df = se2 ** 2 / ((sa * sa) / (a.length - 1) + (sb * sb) / (b.length - 1));
  return { t, df, p: studentTTwoSided(t, df), diffPpm: ma - mb };
}

/**
 * Generic splitter: `bucketOf` gives each row's bucket key (null = cannot be placed, counted in `unplaced`).
 * Buckets come out sorted by key; `pairs` has one Welch test per pair of buckets in that order.
 */
export function splitOutcomes<T extends Outcome>(
  name: string,
  rows: readonly T[],
  bucketOf: (row: T, index: number) => string | null,
  baseHitRate?: number,
): SplitReport {
  const groups = new Map<string, number[]>();
  let unplaced = 0;
  rows.forEach((r, i) => {
    const key = bucketOf(r, i);
    if (key === null) {
      unplaced += 1;
      return;
    }
    const g = groups.get(key);
    if (g === undefined) groups.set(key, [r.retPpm]);
    else g.push(r.retPpm);
  });
  const base = baseHitRate ?? (rows.length === 0 ? 0 : hits(rows.map((r) => r.retPpm)));
  const keys = [...groups.keys()].sort();
  const buckets: BucketStats[] = keys.map((key) => {
    const xs = groups.get(key)!;
    const hit = hits(xs);
    return {
      key,
      n: xs.length,
      meanPpm: meanOf(xs),
      medianPpm: median(xs),
      hitRate: hit,
      hitMinusBase: hit - base,
    };
  });
  const pairs: BucketPair[] = [];
  for (let i = 0; i < keys.length; i += 1)
    for (let j = i + 1; j < keys.length; j += 1)
      pairs.push({
        a: keys[i]!,
        b: keys[j]!,
        welch: welchT(groups.get(keys[i]!)!, groups.get(keys[j]!)!),
      });
  return { name, n: rows.length - unplaced, baseHitRate: base, buckets, pairs, unplaced };
}

function hits(xs: readonly number[]): number {
  return xs.length === 0 ? 0 : xs.filter((v) => v > 0).length / xs.length;
}

// ---- F4 splitters -------------------------------------------------------------------------------------

export type F4Row = Outcome & {
  /** Liquidity tier of the pick: "U1" | "U2" | "U3". */
  readonly tier: string;
  /** An announcement by the code on the drop day (the news state). */
  readonly newsOnDropDay: boolean;
  /** Entry price, money micro (bigint). */
  readonly entryPriceMicro: bigint;
};

export const f4ByTier = (rows: readonly F4Row[]): SplitReport =>
  splitOutcomes("F4 by liquidity tier", rows, (r) => r.tier);

export const f4ByNews = (rows: readonly F4Row[]): SplitReport =>
  splitOutcomes("F4 by news on the drop day", rows, (r) => (r.newsOnDropDay ? "news" : "no_news"));

export const f4ByPriceFloor = (rows: readonly F4Row[]): SplitReport =>
  splitOutcomes("F4 by price floor", rows, (r) =>
    r.entryPriceMicro < PRICE_FLOOR_MICRO ? "below_0.50" : "at_or_above_0.50",
  );

// ---- F3 splitters -------------------------------------------------------------------------------------

/**
 * Abnormal return of the `sessions` sessions before day 0: the stock's close-to-close return from
 * `day0 − sessions − 1` to `day0 − 1` minus the index's over the same sessions. NaN when the history is
 * too short or a close is not positive. Closes are money micro (bigint), aligned by index.
 */
export function preAnnouncementRunUp(
  closesMicro: readonly bigint[],
  indexCloses: readonly bigint[],
  day0: number,
  sessions: number = RUN_UP_SESSIONS,
): number {
  const from = day0 - sessions - 1;
  const to = day0 - 1;
  if (from < 0 || to >= closesMicro.length || to >= indexCloses.length) return NaN;
  const s0 = closesMicro[from]!;
  const i0 = indexCloses[from]!;
  if (s0 <= 0n || i0 <= 0n) return NaN;
  const stock = Number(closesMicro[to]!) / Number(s0) - 1; // money-float-ok: statistic, never a price
  const idx = Number(indexCloses[to]!) / Number(i0) - 1; // money-float-ok: statistic, never a price
  return stock - idx;
}

export type F3Row = Outcome & {
  /** Abnormal run-up before day 0 (see `preAnnouncementRunUp`); NaN = unknown. */
  readonly runUp: number;
  /** Announcements by the same code on day 0. */
  readonly announcementsDay0: number;
};

export function f3ByRunUp(rows: readonly F3Row[]): SplitReport {
  const cut = quantile(
    rows.map((r) => r.runUp).filter((v) => Number.isFinite(v)),
    TOP_QUINTILE,
  );
  return splitOutcomes("F3 by pre-announcement run-up", rows, (r) =>
    !Number.isFinite(r.runUp) || Number.isNaN(cut)
      ? null
      : r.runUp >= cut
        ? "top_quintile"
        : "rest",
  );
}

export const f3ByCluster = (rows: readonly F3Row[]): SplitReport =>
  splitOutcomes("F3 by clustered release", rows, (r) =>
    r.announcementsDay0 >= CLUSTER_MIN ? "clustered" : "single",
  );

// ---- overnight vs intraday ----------------------------------------------------------------------------

export type OhlcRow = Outcome & {
  /** Open and close arrays (money micro), aligned by session. */
  readonly opensMicro: readonly bigint[];
  readonly closesMicro: readonly bigint[];
  /** Entry at the open of session `entryIdx`, exit at the close of session `exitIdx` (entryIdx <= exitIdx). */
  readonly entryIdx: number;
  readonly exitIdx: number;
};

export type OvernightIntraday = {
  /** Sum of log(open_t / close_{t-1}) over the sessions after the entry session up to the exit. */
  readonly overnight: number;
  /** Sum of log(close_t / open_t) over the holding sessions. */
  readonly intraday: number;
};

/** Splits a holding return into its close-to-open and open-to-close log sums; null on missing or bad bars. */
export function overnightIntraday(r: OhlcRow): OvernightIntraday | null {
  if (r.entryIdx < 0 || r.exitIdx < r.entryIdx) return null;
  if (r.exitIdx >= r.opensMicro.length || r.exitIdx >= r.closesMicro.length) return null;
  let overnight = 0;
  let intraday = 0;
  for (let t = r.entryIdx; t <= r.exitIdx; t += 1) {
    const o = r.opensMicro[t]!;
    const c = r.closesMicro[t]!;
    if (o <= 0n || c <= 0n) return null;
    intraday += Math.log(Number(c) / Number(o)); // money-float-ok: statistic, never a price
    if (t > r.entryIdx) {
      const prev = r.closesMicro[t - 1]!;
      if (prev <= 0n) return null;
      overnight += Math.log(Number(o) / Number(prev)); // money-float-ok: statistic, never a price
    }
  }
  return { overnight, intraday };
}

/** Any family: picks whose holding return came mostly overnight vs mostly intraday (Lou, Polk, Skouras 2019). */
export function byOvernightShare(rows: readonly OhlcRow[]): SplitReport {
  return splitOutcomes("by overnight vs intraday share", rows, (r) => {
    const d = overnightIntraday(r);
    if (d === null) return null;
    return d.overnight >= d.intraday ? "overnight_led" : "intraday_led";
  });
}
