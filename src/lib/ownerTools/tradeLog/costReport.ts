// D-1920: what a trade costs, and what the Owner's own fills show about it. Three parts, all pure except the last
// function:
//  - C0: fee and tick arithmetic (certain): the fee of the cheapest broker profile at a parcel, and the tick as a share of
//    the price;
//  - C1: the auction match (a mechanism check, outside both ledgers): buys the Owner placed before the open (note tag
//    `#open`) filled at that day's official opening price for the calculated fee. Exact binomial stages, 20 sha256-seeded
//    placebo sessions, a rolling switch-off;
//  - C2: the spread on fills with a typed bid and ask (an estimate, no alpha); no verdict before 20 quoted fills, and the
//    fixed cost alarm.
// No pick outcome is read or tested here. Money is integer micro; a share of a price is a number for display only.
import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import { feeFor, getCostProfile } from "@/lib/arena/costs";
import { tickFor } from "@/lib/money/tick";
import type { Micro } from "@/lib/money/micro";
import { homeProfile } from "@/lib/market/staticProfile.mjs";
import { loadCodeCosts } from "@/lib/picks/netCostTrial";
import { priceMicro } from "@/lib/arena/marketData";
import { parseNoteTags } from "./parse";
import { loadTrades } from "./store";
import type { LogTrade } from "./match";

/** The broker profile the Owner's fees are calculated with (D-895). */
export const FEE_PROFILE = "P6";
/** The first trade date C1 counts: the day its pre-registration is pushed. Null until then, so nothing is counted. */
export const C1_FROM_D: string | null = null;

export const FEE_PARCELS_AUD = [500, 1000, 2000, 5000, 10_000] as const; // threshold-ok: D-1920 the parcels of the fee table
export const BREAK_EVEN_PARCELS_AUD = [2000, 5000, 10_000] as const; // threshold-ok: D-1920 the parcels of the break-even card
export const C1_STAGE_1 = 10; // threshold-ok: D-1920 first look at 10 tagged buys
export const C1_STAGE_2 = 22; // threshold-ok: D-1920 second look at 22 tagged buys (one miss allowed)
export const C1_MIN_CODES = 5; // threshold-ok: D-1920 the first buys cover at least 5 companies
export const C1_MIN_SESSIONS = 5; // threshold-ok: D-1920 and at least 5 sessions
export const C1_PLACEBOS = 20; // threshold-ok: D-1920 sha256 seeded placebo sessions
export const C1_PLACEBO_REACH = 10; // threshold-ok: D-1920 a placebo session is 1 to 10 sessions either side
export const C1_PLACEBO_MAX = 0.3; // threshold-ok: D-1920 a placebo match rate above this voids the check
export const C1_ROLLING = 20; // threshold-ok: D-1920 rolling switch-off over the last 20 tagged buys
export const C1_ROLLING_MIN = 0.8; // threshold-ok: D-1920 match rate below which the label is withdrawn
export const C2_MIN_FILLS = 20; // threshold-ok: D-1920 no spread verdict below 20 quoted fills
export const C2_LOW_ROUND_TRIP = 0.0025; // threshold-ok: D-1920 upper bound at or below this: a low-turnover test may be registered
export const C2_ALARM_ROUND_TRIP = 0.008; // threshold-ok: D-1920 lower bound above this: the cost alarm
export const C2_Z = 1.729; // threshold-ok: D-1920 two-sided 90 % quantile (Student t, 19 degrees of freedom; wider for more fills)
const MICRO = 1_000_000n;
const CENT_MICRO = 10_000n; // threshold-ok: one cent
const HALF_CENT_MICRO = 5_000n; // threshold-ok: prices equal to the cent
const FEE_FAIL_MICRO = 50_000n; // threshold-ok: D-1920 a fee off by more than 5 cents fails the check
const PERCENT = 100; // threshold-ok: percent base
const MAX_C1_FILLS = 60; // threshold-ok: D-1920 newest tagged buys whose opens are read
const WINDOW_DAYS = 25; // threshold-ok: D-1920 calendar days either side that hold 10 sessions
const WINDOW_ROWS = 50; // threshold-ok: D-1920 rows of one fill's window

/** The home market's currency sign, for the parcel sentences. */
export const CURRENCY_SIGN = homeProfile().currencyFormat!.symbol;
export const PAPER_PARCEL_SENTENCE = `The paper book trades ${CURRENCY_SIGN}250 parcels and pays about 0.8 % a round trip in fees; your parcel pays the figure above.`;
export const MATCH_FAILED_TEXT =
  "Your fills did not match the opening price; cost is calculated, not measured.";
export const MATCH_WAITING_TEXT = "Calculated, not yet measured.";
export const COST_ALARM_TEXT =
  "Cost alarm: the spread on your quoted fills is above 0.80 % a round trip.";

// ---- C0: arithmetic ----

export type FeeLine = {
  readonly parcelMicro: Micro;
  readonly feeSideMicro: Micro;
  /** Buy plus sell fee as a percentage of the parcel. */
  readonly roundTripPct: number;
};

export function feeLine(parcelMicro: Micro, profileCode: string = FEE_PROFILE): FeeLine {
  const feeSideMicro = feeFor(getCostProfile(profileCode), parcelMicro, "buy");
  return {
    parcelMicro,
    feeSideMicro,
    roundTripPct: (Number(2n * feeSideMicro) / Number(parcelMicro)) * PERCENT, // money-float-ok: a percentage for display
  };
}

export const feeTable = (parcelsAud: readonly number[] = FEE_PARCELS_AUD): FeeLine[] =>
  parcelsAud.map((a) => feeLine(BigInt(a) * MICRO));

/** One price step as a percentage of the price. */
export const tickSharePct = (priceMicroValue: Micro): number =>
  (Number(tickFor(priceMicroValue)) / Number(priceMicroValue)) * PERCENT; // money-float-ok: a percentage for display

// ---- C1: the auction match ----

export type AuctionFill = {
  readonly id: number;
  readonly code: string;
  readonly d: string;
  readonly qty: bigint;
  readonly priceMicro: bigint;
  readonly feesMicro: bigint;
  /** The official open of the code on the trade date; null when no bar is stored. */
  readonly openMicro: bigint | null;
  /** The opens of the sessions near the trade date (not the date itself), for the placebo. */
  readonly nearby: readonly { readonly d: string; readonly openMicro: bigint }[];
};

export type C1State = "waiting" | "pass" | "fail" | "inconclusive" | "withdrawn";
export type C1Result = {
  readonly state: C1State;
  /** Tagged buys counted and matched (in the stage that decided, else all of them). */
  readonly n: number;
  readonly matched: number;
  /** The highest placebo match rate, null before there is anything to compare. */
  readonly placeboMax: number | null;
  readonly text: string;
};

const abs = (x: bigint): bigint => (x < 0n ? -x : x);
const samePrice = (a: bigint, b: bigint): boolean => abs(a - b) < HALF_CENT_MICRO;
const feeGap = (f: AuctionFill): bigint =>
  abs(f.feesMicro - feeFor(getCostProfile(FEE_PROFILE), f.qty * f.priceMicro, "buy"));
export const isAuctionMatch = (f: AuctionFill): boolean =>
  f.openMicro !== null && samePrice(f.priceMicro, f.openMicro) && feeGap(f) <= CENT_MICRO;

const seeded = (key: string, n: number): number =>
  createHash("sha256").update(key).digest().readUInt32BE(0) % n;

/** The match rate of each placebo seed: the same fills against the open of another session near the date. */
export function placeboRates(fills: readonly AuctionFill[]): number[] {
  if (fills.length === 0) return [];
  return Array.from({ length: C1_PLACEBOS }, (_, s) => {
    let hit = 0;
    for (const f of fills) {
      if (f.nearby.length === 0) continue;
      const other = f.nearby[seeded(`c1|${s}|${f.code}|${f.d}|${f.id}`, f.nearby.length)]!;
      if (samePrice(f.priceMicro, other.openMicro)) hit += 1;
    }
    return hit / fills.length;
  });
}

/** The length of the first stage: the shortest prefix of at least 10 buys covering 5 companies and 5 sessions. */
function stageOneLength(fills: readonly AuctionFill[]): number | null {
  const codes = new Set<string>();
  const days = new Set<string>();
  for (let i = 0; i < fills.length; i += 1) {
    codes.add(fills[i]!.code);
    days.add(fills[i]!.d);
    if (i + 1 >= C1_STAGE_1 && codes.size >= C1_MIN_CODES && days.size >= C1_MIN_SESSIONS)
      return i + 1;
  }
  return null;
}

/** The verdict from the tagged buys in date order (then id). Pure and deterministic. */
export function auctionMatch(all: readonly AuctionFill[]): C1Result {
  const fills = [...all].sort((a, b) => (a.d === b.d ? a.id - b.id : a.d < b.d ? -1 : 1));
  const count = (xs: readonly AuctionFill[]): number => xs.filter(isAuctionMatch).length;
  const result = (state: C1State, xs: readonly AuctionFill[], text: string): C1Result => {
    const rates = placeboRates(xs);
    return {
      state,
      n: xs.length,
      matched: count(xs),
      placeboMax: rates.length === 0 ? null : Math.max(...rates),
      text,
    };
  };
  const misses = fills.length - count(fills);
  const stage1 = stageOneLength(fills);
  // the deciding prefix: all matched at stage 1, else 21 of 22 at stage 2
  let decided: readonly AuctionFill[] | null = null;
  if (stage1 !== null) {
    const first = fills.slice(0, stage1);
    const firstMisses = first.length - count(first);
    if (firstMisses === 0) decided = first;
    else if (firstMisses === 1 && fills.length >= Math.max(C1_STAGE_2, stage1)) {
      const second = fills.slice(0, Math.max(C1_STAGE_2, stage1));
      if (second.length - count(second) <= 1) decided = second;
    }
  }
  const badFee = fills.some((f) => feeGap(f) > FEE_FAIL_MICRO);
  if (badFee || (decided === null && misses >= 2)) return result("fail", fills, MATCH_FAILED_TEXT);
  if (decided === null) return result("waiting", fills, MATCH_WAITING_TEXT);
  const last = fills.slice(-C1_ROLLING);
  if (last.length >= C1_ROLLING && count(last) / last.length < C1_ROLLING_MIN)
    return result("withdrawn", fills, MATCH_FAILED_TEXT);
  if (placeboRates(decided).some((r) => r > C1_PLACEBO_MAX))
    return result("inconclusive", decided, MATCH_WAITING_TEXT);
  const matched = count(decided);
  return result(
    "pass",
    decided,
    `Buys placed before the open filled at the opening price (${matched} of ${decided.length}). Those buys cost the fee.`,
  );
}

// ---- C2: the quoted spread ----

export type QuotedFill = {
  readonly side: "buy" | "sell";
  readonly tier: string;
  readonly priceMicro: bigint;
  readonly bidMicro: bigint;
  readonly askMicro: bigint;
};

export type SpreadGroup = {
  readonly n: number;
  /** Mean effective half-spread as a fraction of the mid price, null with no fill. */
  readonly halfSpread: number | null;
  readonly lower: number | null;
  readonly upper: number | null;
};

export function spreadGroup(fills: readonly QuotedFill[]): SpreadGroup {
  const xs = fills.map((f) => {
    const mid = Number(f.bidMicro + f.askMicro) / 2; // money-float-ok: a spread statistic
    return Math.abs(Number(f.priceMicro) - mid) / mid; // money-float-ok: a spread statistic
  });
  const n = xs.length;
  if (n === 0) return { n, halfSpread: null, lower: null, upper: null };
  const m = xs.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { n, halfSpread: m, lower: null, upper: null };
  const se = Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1) / n);
  return { n, halfSpread: m, lower: Math.max(0, m - C2_Z * se), upper: m + C2_Z * se };
}

export type C2Result = {
  readonly all: SpreadGroup;
  readonly buys: SpreadGroup;
  readonly sells: SpreadGroup;
  readonly tiers: readonly (SpreadGroup & { readonly tier: string })[];
  /** True only from 20 quoted fills. */
  readonly verdictReady: boolean;
  /** Round trip (twice the half-spread) with its 90 % bounds and a doubled stress line. */
  readonly roundTrip: {
    readonly mean: number;
    readonly lower: number;
    readonly upper: number;
    readonly stress: number;
  } | null;
  readonly alarm: boolean;
  readonly lowCost: boolean;
};

export function spreadReport(fills: readonly QuotedFill[]): C2Result {
  const all = spreadGroup(fills);
  const ready = all.n >= C2_MIN_FILLS;
  const roundTrip =
    all.halfSpread === null || all.lower === null || all.upper === null
      ? null
      : {
          mean: 2 * all.halfSpread,
          lower: 2 * all.lower,
          upper: 2 * all.upper,
          stress: 4 * all.halfSpread, // threshold-ok: the 2x stress line of the round trip
        };
  return {
    all,
    buys: spreadGroup(fills.filter((f) => f.side === "buy")),
    sells: spreadGroup(fills.filter((f) => f.side === "sell")),
    tiers: [...new Set(fills.map((f) => f.tier))]
      .sort()
      .map((tier) => ({ tier, ...spreadGroup(fills.filter((f) => f.tier === tier)) })),
    verdictReady: ready,
    roundTrip,
    alarm: ready && roundTrip !== null && roundTrip.lower >= C2_ALARM_ROUND_TRIP,
    lowCost: ready && roundTrip !== null && roundTrip.upper <= C2_LOW_ROUND_TRIP,
  };
}

// ---- the report of the log ----

export type FeeCheck = { readonly n: number; readonly matched: number };
export type CostReport = {
  readonly feeCheck: FeeCheck;
  readonly match: C1Result;
  readonly spread: C2Result;
};

/** Every live fill's fee against the calculated fee, within one cent (buys and sells). */
export function feeCheck(trades: readonly LogTrade[]): FeeCheck {
  const profile = getCostProfile(FEE_PROFILE);
  let matched = 0;
  for (const t of trades) {
    const want = feeFor(profile, t.qty * t.priceMicro, t.side);
    if (abs(t.feesMicro - want) <= CENT_MICRO) matched += 1;
  }
  return { n: trades.length, matched };
}

async function auctionFills(
  db: Pick<Client, "execute">,
  market: string,
  tagged: readonly LogTrade[],
): Promise<AuctionFill[]> {
  const out: AuctionFill[] = [];
  for (const t of tagged.slice(-MAX_C1_FILLS)) {
    // rows-ok: primary-key range of one code around one date, LIMIT WINDOW_ROWS, at most MAX_C1_FILLS fills
    const r = await db.execute({
      sql: `SELECT d, o FROM price_bar WHERE market = ? AND code = ? AND d >= date(?, ?) AND d <= date(?, ?)
            ORDER BY d LIMIT ?`,
      args: [market, t.code, t.d, `-${WINDOW_DAYS} days`, t.d, `+${WINDOW_DAYS} days`, WINDOW_ROWS],
    });
    const bars = r.rows.map((x) => ({ d: String(x.d), openMicro: priceMicro(x.o) }));
    const before = bars.filter((b) => b.d < t.d).slice(-C1_PLACEBO_REACH);
    const after = bars.filter((b) => b.d > t.d).slice(0, C1_PLACEBO_REACH);
    out.push({
      id: t.id,
      code: t.code,
      d: t.d,
      qty: t.qty,
      priceMicro: t.priceMicro,
      feesMicro: t.feesMicro,
      openMicro: bars.find((b) => b.d === t.d)?.openMicro ?? null,
      nearby: [...before, ...after],
    });
  }
  return out;
}

/** The cost report of the Owner's live (not removed) trades of a market. */
export async function loadCostReport(
  db: Client,
  market: string,
  fromD: string | null = C1_FROM_D,
): Promise<CostReport> {
  const { trades } = await loadTrades(db, market);
  const live = trades.filter((t) => t.voidReason === null);
  const tags = new Map(live.map((t) => [t.id, parseNoteTags(t.note)]));
  const tagged = live
    .filter((t) => t.side === "buy" && tags.get(t.id)!.open && fromD !== null && t.d >= fromD)
    .sort((a, b) => (a.d === b.d ? a.id - b.id : a.d < b.d ? -1 : 1));
  const quoted = live.filter((t) => tags.get(t.id)!.bidMicro !== null);
  const latest = quoted.reduce((m, t) => (t.d > m ? t.d : m), "");
  const costs =
    quoted.length === 0
      ? new Map<string, { tier: string }>()
      : await loadCodeCosts(db, { market, asOfD: latest, codes: quoted.map((t) => t.code) });
  return {
    feeCheck: feeCheck(live),
    match: auctionMatch(await auctionFills(db, market, tagged)),
    spread: spreadReport(
      quoted.map((t) => ({
        side: t.side,
        tier: costs.get(t.code)?.tier ?? "not ranked",
        priceMicro: t.priceMicro,
        bidMicro: tags.get(t.id)!.bidMicro!,
        askMicro: tags.get(t.id)!.askMicro!,
      })),
    ),
  };
}
