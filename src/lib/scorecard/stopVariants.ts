// D-1871 validation (offline, a REPORT only; nothing here writes anything and nothing live reads it). The
// nightly shortlist rule SL.v1 had 20 of 22 closed picks stopped out in the falling market after 10 Nov.
// This replays the SAME entry signals (selection, buy limit, next-open entry, A$1,000 evidence size, brokerage
// both ways) and varies only the EXIT and the hold, over a fixed, pre-registered list of variants:
//   current     SL.v1 as it is (must equal the evidence trades exactly);
//   atr2, atr3  initial stop at the buy price minus k x ATR(14) at the decision day, same time stop;
//   atr3_trail  stop at the buy price minus 3 x ATR, trailing at the highest close minus 3 x ATR (the stop
//               on session t uses closes up to t-1), no fixed aim, same time stop;
//   band        current stop, plus a hold band: at its time stop a position whose code is still in the
//               night's top 2 x TAKE_PER_DAY of the shortlist ranking (that session's close) is held for the
//               original time limit once more (at most once); an entry for a code already held is no new trade.
// Every exit decision on session t uses bars up to t only. Measures per variant, all trades and split
// RISK-OFF against the rest (regime of the decision day, stored labels win, else point in time as D-1866):
// trades, entries per 100 sessions, mean and median net, hit rate, equal-risk total (net over the variant's
// own stop distance, milli-R), mean cost per trade (brokerage), share stopped out.
import type { CostProfile } from "@/lib/arena/costs";
import { getCostProfile } from "@/lib/arena/costs";
import { slippageFill } from "@/lib/arena/slippage";
import { isTradingDay } from "@/lib/data/calendar";
import {
  evidenceTradeCost,
  shortlistReplayKit,
  TAKE_PER_DAY,
  TIME_LIMIT,
  type DayBar,
} from "@/lib/picks/shortlist";
import { prepareCodes } from "@/lib/picks/shortlistLoad";
import { RISK_OFF_LABEL } from "@/lib/picks/momentumScale";
import { regimeLabelsFromIndex, type RegimeSplitInput } from "./momentumRegimeSplit";

const PPM = 1_000_000; // threshold-ok: parts per million
const MILLI = 1000; // threshold-ok: milli-R reporting unit
const SESSIONS = 100; // threshold-ok: turnover is reported per 100 sessions
const ATR_SHORT = 2; // threshold-ok: D-1871 variant atr2, stop 2 x ATR below the buy
const ATR_LONG = 3; // threshold-ok: D-1871 variants atr3 and atr3_trail, 3 x ATR
const BAND_RANKS = 2 * TAKE_PER_DAY; // threshold-ok: D-1871 hold band, still in the top 2 x TAKE_PER_DAY
const BAND_MAX_EXTENSIONS = 1; // threshold-ok: D-1871 the hold is extended at most once

export const STOP_VARIANTS = ["current", "atr2", "atr3", "atr3_trail", "band"] as const;
export type StopVariant = (typeof STOP_VARIANTS)[number];

/** One entry signal as the variants replay it (decision at bars[i], buy at the open of bars[i + 1]). */
export type ReplayEntry = {
  readonly code: string;
  readonly bars: readonly DayBar[];
  readonly i: number;
  /** ATR(14) at the decision day (null: the ATR variants skip the entry). */
  readonly atr: number | null;
  /** The SL.v1 stop of the decision day (2 x ATR below that close). */
  readonly stopMicro: bigint;
};

export type VariantTrade = {
  readonly d: string;
  readonly code: string;
  readonly netPpm: number;
  readonly costPpm: number;
  readonly hold: number;
  /** Stop distance below the buy price, ppm (null when not positive). */
  readonly stopPpm: number | null;
  readonly stopped: boolean;
  readonly exitD: string;
};

export type ReplayContext = {
  readonly profile: CostProfile;
  readonly advMicro: bigint;
  readonly lastD: string;
  /** Codes in the night's top ranks of the shortlist at the close of day d (band variant only). */
  readonly rankedAt: (d: string) => ReadonlySet<string>;
};

/** `"open"`: still open at lastD (not counted, and the code is still held); null: no entry. */
export function replayVariant(
  x: ReplayEntry,
  variant: StopVariant,
  ctx: ReplayContext,
): VariantTrade | "open" | null {
  const { bars, i } = x;
  const entry = bars[i + 1];
  if (entry === undefined || entry.d > ctx.lastD) return null;
  const buyMax = slippageFill(bars[i]!.closeMicro, "buy", ctx.advMicro).fillMicro;
  if (entry.openMicro > buyMax) return null;
  const buy = entry.openMicro;
  const k0 = variant === "atr2" ? ATR_SHORT : ATR_LONG;
  let stop = x.stopMicro;
  let atrDist = 0n;
  if (variant !== "current" && variant !== "band") {
    if (x.atr === null) return null;
    atrDist = BigInt(Math.round(k0 * x.atr * PPM)); // money-float-ok: ATR distance rounded to whole micro-dollars
    stop = buy - atrDist;
  }
  if (stop <= 0n) return null;
  const initialStop = stop;
  let limit = i + TIME_LIMIT;
  let extensions = 0;
  let high = buy;
  for (let k = i + 1; k < bars.length && k <= limit; k += 1) {
    const b = bars[k]!;
    if (b.d > ctx.lastD) return "open"; // no look-ahead: a trade still open at lastD is not counted
    let out: bigint | null = null;
    let stopped = false;
    if (b.openMicro <= stop && k > i + 1) {
      out = b.openMicro; // a gap below the stop fills at the open
      stopped = true;
    } else if (b.lowMicro <= stop) {
      out = stop;
      stopped = true;
    } else if (k === limit) {
      if (variant === "band" && extensions < BAND_MAX_EXTENSIONS && ctx.rankedAt(b.d).has(x.code)) {
        extensions += 1;
        limit += TIME_LIMIT;
      } else out = b.closeMicro;
    }
    if (out !== null) {
      const c = evidenceTradeCost(buy, out, ctx.profile);
      return {
        d: bars[i]!.d,
        code: x.code,
        netPpm: c.netPpm,
        costPpm: c.costPpm,
        hold: k - i,
        stopPpm: buy > initialStop ? Number(((buy - initialStop) * BigInt(PPM)) / buy) : null, // money-float-ok: ppm of exact micro amounts
        stopped,
        exitD: b.d,
      };
    }
    if (variant === "atr3_trail") {
      if (b.closeMicro > high) high = b.closeMicro;
      const trail = high - atrDist; // known at the close of k, used from k + 1
      if (trail > stop) stop = trail;
    }
  }
  return "open";
}

export type VariantStats = {
  readonly n: number;
  /** Entries per 100 decision sessions of this bucket. */
  readonly turnoverPer100: number;
  readonly meanNetPpm: number;
  readonly medianNetPpm: number;
  readonly hitPpm: number;
  /** Equal-risk total and mean, thousandths of the money at risk (net over the variant's own stop distance). */
  readonly sumMilliR: number;
  readonly meanMilliR: number;
  readonly meanCostPpm: number;
  readonly stoppedPpm: number;
};

export type StopVariantsReport = {
  readonly sessions: { readonly all: number; readonly riskOff: number; readonly rest: number };
  readonly variants: Readonly<
    Record<
      StopVariant,
      { readonly all: VariantStats; readonly riskOff: VariantStats; readonly rest: VariantStats }
    >
  >;
};

function stats(ts: readonly VariantTrade[], sessions: number): VariantStats {
  const n = ts.length;
  const turnoverPer100 = sessions === 0 ? 0 : Math.round((n * SESSIONS * 100) / sessions) / 100; // threshold-ok: two decimals
  if (n === 0) {
    return {
      n,
      turnoverPer100,
      meanNetPpm: 0,
      medianNetPpm: 0,
      hitPpm: 0,
      sumMilliR: 0,
      meanMilliR: 0,
      meanCostPpm: 0,
      stoppedPpm: 0,
    };
  }
  const nets = ts.map((t) => t.netPpm).sort((a, b) => a - b);
  const mid = n >> 1;
  const median = n % 2 === 1 ? nets[mid]! : (nets[mid - 1]! + nets[mid]!) / 2; // threshold-ok: median of an even count
  let sumR = 0;
  let nR = 0;
  for (const t of ts) {
    if (t.stopPpm === null) continue;
    sumR += (t.netPpm * MILLI) / t.stopPpm; // money-float-ok: ppm ratio, a report figure
    nR += 1;
  }
  return {
    n,
    turnoverPer100,
    meanNetPpm: Math.round(nets.reduce((a, b) => a + b, 0) / n),
    medianNetPpm: Math.round(median),
    hitPpm: Math.floor((nets.filter((v) => v > 0).length * PPM) / n),
    sumMilliR: Math.round(sumR),
    meanMilliR: nR === 0 ? 0 : Math.round(sumR / nR),
    meanCostPpm: Math.round(ts.reduce((a, t) => a + t.costPpm, 0) / n),
    stoppedPpm: Math.floor((ts.filter((t) => t.stopped).length * PPM) / n),
  };
}

/** The trades of every variant (decision days before lastD that are trading days), in decision-day order. */
export function stopVariantTrades(inp: RegimeSplitInput): {
  readonly trades: Readonly<Record<StopVariant, VariantTrade[]>>;
  readonly days: readonly string[];
} {
  const lastD =
    inp.lastD ??
    [...inp.bars.values()].reduce(
      (a, l) => (l.length > 0 && l[l.length - 1]!.d > a ? l[l.length - 1]!.d : a),
      "",
    );
  const { input, advMicro } = prepareCodes({
    codes: inp.codes,
    bars: inp.bars,
    tierOf: inp.tierOf,
  });
  const profile = getCostProfile(inp.costProfile ?? "P5");
  const kit = shortlistReplayKit(input);
  const days = kit.days.filter((d) => d < lastD);
  const rankCache = new Map<string, ReadonlySet<string>>();
  const rankedAt = (d: string): ReadonlySet<string> => {
    let r = rankCache.get(d);
    if (r === undefined) {
      r = new Set(kit.select(d, BAND_RANKS).map((s) => s.s.code));
      rankCache.set(d, r);
    }
    return r;
  };
  const trades = {} as Record<StopVariant, VariantTrade[]>;
  for (const v of STOP_VARIANTS) {
    const out: VariantTrade[] = [];
    const heldUntil = new Map<string, string>(); // band only: the day a code's position ended
    for (const d of days) {
      if (!isTradingDay(d, inp.calendar)) continue;
      for (const x of kit.select(d, TAKE_PER_DAY)) {
        const code = x.s.code;
        if (v === "band") {
          const next = x.s.bars[x.i + 1];
          const until = heldUntil.get(code);
          if (next !== undefined && until !== undefined && next.d <= until) continue; // already held
        }
        const r = replayVariant(
          { code, bars: x.s.bars, i: x.i, atr: x.s.atr[x.i] ?? null, stopMicro: x.stopMicro },
          v,
          { profile, advMicro: advMicro.get(code) ?? 0n, lastD, rankedAt },
        );
        if (r === null) continue;
        if (r === "open") {
          if (v === "band") heldUntil.set(code, "9999-12-31");
          continue;
        }
        if (v === "band") heldUntil.set(code, r.exitD);
        out.push(r);
      }
    }
    trades[v] = out;
  }
  return { trades, days: days.filter((d) => isTradingDay(d, inp.calendar)) };
}

export function stopVariants(inp: RegimeSplitInput): StopVariantsReport {
  const { trades, days } = stopVariantTrades(inp);
  let labels: ReadonlyMap<string, string> = inp.regimeByDay ?? new Map<string, string>();
  if (inp.params !== undefined) {
    labels = new Map([...regimeLabelsFromIndex(inp.indexBars, inp.params), ...labels]);
  }
  const isOff = (d: string): boolean => labels.get(d) === RISK_OFF_LABEL;
  const offDays = days.filter(isOff).length;
  const sessions = { all: days.length, riskOff: offDays, rest: days.length - offDays };
  const variants = {} as Record<StopVariant, StopVariantsReport["variants"][StopVariant]>;
  for (const v of STOP_VARIANTS) {
    variants[v] = {
      all: stats(trades[v], sessions.all),
      riskOff: stats(
        trades[v].filter((t) => isOff(t.d)),
        sessions.riskOff,
      ),
      rest: stats(
        trades[v].filter((t) => !isOff(t.d)),
        sessions.rest,
      ),
    };
  }
  return { sessions, variants };
}
