// D-1892: net-of-cost judging of the two forward trials (the unproven-picks trial D-1862 and the SL.res trial D-1877), in
// SHADOW. Once a trial has its stored verdict (decided under the flat 0.5 % cost), this job re-runs the SAME window and the
// SAME fixed seed with the cost of each trade taken from the liquidity tier and ADV of the universe snapshot: the Cortex
// round-trip cost (fee plus the larger of slippage and the tier half-spread floor on both fills) plus the square-root
// impact of a standard A$1,000 parcel (./netCost.ts). The NET verdict is stored ONCE beside the original (job
// `net-cost-trial`, key `net-cost-trial:<market>:<trial>`, no migration) and never replaces it; nothing live reads it.
//
// Reads: the stored verdict (one run_record row), then, only on the one night a trial first has its verdict, the trial's own
// bounded input loader (as the trial itself) and ONE universe_snapshot read (the latest snapshot on or before the night,
// codes in chunks of 200, no OFFSET). A code without a snapshot row is priced as tier U3 at the ADV floor, the dearest case.
// The tier and ADV are those of the latest snapshot for the whole window (the cheap approximation, documented; a per-night
// snapshot would need one read per night).
import type { Client } from "@libsql/client";
import type { CostProfile } from "@/lib/arena/costs";
import type { CalendarRow } from "@/lib/data/calendar";
import { ADV_FLOOR_PER_PARCEL_MICRO, type LiquidityTier } from "@/lib/cortex/economics/cost";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { nthSessionAfter } from "./generate";
import { loadPortfolioSettings } from "./portfolioConfig";
import { tierRoundTripPpm } from "./netCost";
import { loadSlResTrialInput, readSlResVerdict, SL_RES_TRIAL_SEED } from "./slResTrial";
import { costProfileFor, STREAM_PARCEL_MICRO } from "./streamCost";
import {
  barKey,
  loadTrialInput,
  readTrialVerdict,
  runTrial,
  TRIAL_SEED,
  type CostFn,
  type TrialInput,
  type TrialResult,
} from "./unprovenTrial";

type Db = Pick<Client, "execute">;

export const NET_COST_JOB = "net-cost-trial";
export const NET_TRIALS = ["unproven", "sl-res"] as const;
export type NetTrialName = (typeof NET_TRIALS)[number];
export const netCostKey = (market: string, trial: NetTrialName): string =>
  `${NET_COST_JOB}:${market}:${trial}`;

const CHUNK = 200; // threshold-ok: codes per batched query
const MICRO = 1_000_000; // threshold-ok: micro units
const PPM = 1_000_000; // threshold-ok: parts per million
const MAX_STORED = 10; // threshold-ok: stored net rows read (two trials, with a margin)

export type CodeCost = { readonly tier: LiquidityTier; readonly advMicro: bigint };

/** A trade's cost as a fraction: the tier round trip at the standard parcel and the trade's entry open; memoised. */
export function netCostFn(costs: ReadonlyMap<string, CodeCost>, profile: CostProfile): CostFn {
  const memo = new Map<string, number>();
  return (code, _d, entryOpenMicro) => {
    const k = `${code}|${entryOpenMicro}`;
    const hit = memo.get(k);
    if (hit !== undefined) return hit;
    const c = costs.get(code) ?? { tier: "U3" as const, advMicro: ADV_FLOOR_PER_PARCEL_MICRO };
    const v =
      tierRoundTripPpm({
        profile,
        tier: c.tier,
        advMicro: c.advMicro,
        parcelMicro: STREAM_PARCEL_MICRO,
        priceMicro: entryOpenMicro > 0n ? entryOpenMicro : 1n,
      }) / PPM;
    memo.set(k, v);
    return v;
  };
}

export type NetRescore = {
  readonly net: TrialResult;
  /** Mean tier round-trip cost of the picks with an entry bar, ppm (null when none). */
  readonly meanPickCostPpm: number | null;
  /** Picks priced from a snapshot row / picks priced as U3 at the ADV floor (no row). */
  readonly priced: number;
  readonly unpriced: number;
};

/** The same trial window under the tier cost (pure). The original verdict is not touched. */
export function netRescore(
  inp: TrialInput,
  seed: number,
  costs: ReadonlyMap<string, CodeCost>,
  profile: CostProfile,
): NetRescore {
  const costOf = netCostFn(costs, profile);
  const net = runTrial(inp, seed, costOf);
  let sum = 0;
  let n = 0;
  let priced = 0;
  let unpriced = 0;
  for (const p of inp.picks) {
    const open = firstOpen(inp, p.code, p.d);
    if (open === null) continue;
    sum += costOf(p.code, p.d, open);
    n += 1;
    if (costs.has(p.code)) priced += 1;
    else unpriced += 1;
  }
  return {
    net,
    meanPickCostPpm: n === 0 ? null : Math.round((sum / n) * PPM),
    priced,
    unpriced,
  };
}

function firstOpen(inp: TrialInput, code: string, d: string): bigint | null {
  // the entry open is the open of the first session after the night: the bar the trial's own rule uses
  const bar = inp.bars.get(barKey(code, nthSessionAfter(d, 1, inp.calendar)));
  return bar !== undefined && bar.o > 0n ? bar.o : null;
}

/** Tier and ADV of each code from the latest universe snapshot on or before `asOfD` (codes in chunks of 200). */
export async function loadCodeCosts(
  db: Db,
  q: { market: string; asOfD: string; codes: readonly string[] },
): Promise<Map<string, CodeCost>> {
  const out = new Map<string, CodeCost>();
  const codes = [...new Set(q.codes)].sort();
  for (let i = 0; i < codes.length; i += CHUNK) {
    const part = codes.slice(i, i + CHUNK);
    const r = await db.execute({
      sql: `SELECT code, tier, adv FROM universe_snapshot
            WHERE market = ? AND code IN (${part.map(() => "?").join(", ")})
              AND d = (SELECT MAX(d) FROM universe_snapshot WHERE market = ? AND d <= ?)`,
      args: [q.market, ...part, q.market, q.asOfD],
    });
    for (const x of r.rows) {
      out.set(String(x.code), {
        tier: String(x.tier) as LiquidityTier,
        advMicro:
          x.adv === null ? ADV_FLOOR_PER_PARCEL_MICRO : BigInt(Math.round(Number(x.adv) * MICRO)), // money-float-ok: boundary conversion
      });
    }
  }
  return out;
}

export type StoredNetCost = {
  readonly trial: NetTrialName;
  readonly d: string;
  readonly original: Extract<TrialResult, { state: "decided" }>;
  readonly net: TrialResult;
  readonly meanPickCostPpm: number | null;
  readonly priced: number;
  readonly unpriced: number;
};

export type NetCostNight = {
  /** Per trial: "waiting" (no stored verdict yet), "done" (already stored), "PASS"/"FAIL"/"pending" (net verdict, stored now). */
  readonly unproven: string;
  readonly slRes: string;
  /** Rows written tonight (0..2). */
  readonly written: number;
};

const label = (r: TrialResult): string => (r.state === "decided" ? r.verdict : "pending");

export async function runNetCostNight(
  db: Db,
  o: { market: string; d: string; calendar: readonly CalendarRow[]; now: string },
): Promise<NetCostNight> {
  // rows-ok: at most one stored row per trial
  const have = await db.execute({
    sql: `SELECT concurrency_key FROM run_record
          WHERE job = ? AND market = ? AND status = 'success' LIMIT ?`,
    args: [NET_COST_JOB, o.market, MAX_STORED],
  });
  const done = new Set(have.rows.map((r) => String(r.concurrency_key)));
  const out: Record<NetTrialName, string> = { unproven: "waiting", "sl-res": "waiting" };
  let written = 0;
  let profile: CostProfile | null = null;
  for (const trial of NET_TRIALS) {
    if (done.has(netCostKey(o.market, trial))) {
      out[trial] = "done";
      continue;
    }
    const original =
      trial === "unproven"
        ? await readTrialVerdict(db, o.market)
        : await readSlResVerdict(db, o.market);
    if (original === null) continue;
    const inp: TrialInput =
      trial === "unproven"
        ? await loadTrialInput(db, {
            market: o.market,
            fromD: (await loadPortfolioSettings(db)).startD,
            asOfD: o.d,
            calendar: o.calendar,
          })
        : await loadSlResTrialInput(db, { market: o.market, asOfD: o.d, calendar: o.calendar });
    const costs = await loadCodeCosts(db, {
      market: o.market,
      asOfD: o.d,
      codes: [...inp.picks.map((p) => p.code), ...[...inp.pools.values()].flat()],
    });
    profile ??= await costProfileFor(db as Client, o.market);
    const r = netRescore(
      inp,
      trial === "unproven" ? TRIAL_SEED : SL_RES_TRIAL_SEED,
      costs,
      profile,
    );
    const stored: StoredNetCost = {
      trial,
      d: o.d,
      original,
      net: r.net,
      meanPickCostPpm: r.meanPickCostPpm,
      priced: r.priced,
      unpriced: r.unpriced,
    };
    await recordSuccessOnce(db, {
      job: NET_COST_JOB,
      market: o.market,
      concurrencyKey: netCostKey(o.market, trial),
      scheduledFor: o.d,
      now: o.now,
      itemsProcessed: r.net.picks,
      details: stored,
    });
    out[trial] = label(r.net);
    written += 1;
  }
  return { unproven: out.unproven, slRes: out["sl-res"], written };
}
