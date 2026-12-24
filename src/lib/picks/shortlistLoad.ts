// D-920 database step of the nightly shortlist: the night's liquid universe (U1/U2, active, not halted)
// and their bars over the evidence window, read in batches of codes (no OFFSET, D-903), then the pure
// rule of ./shortlist.ts. About 450 codes x 330 sessions a night (~150k rows), inside the read budget
// (D-904). The bars stop at D, so nothing after the decision is read.
import type { Client } from "@libsql/client";
import { getCostProfile } from "@/lib/arena/costs";
import { priceMicro } from "@/lib/arena/marketData";
import { getConfig } from "@/lib/config/store";
import { addDays } from "@/lib/data/calendar";
import { divFloor, type Rational } from "@/lib/money/rational";
import {
  adjustSeries,
  scaleMicroBy,
  scaleVolumeBy,
  unexplainedBreaks,
  type Rebase,
} from "@/lib/data/adjustBars";
import { decisionCutoffOf, loadRebases } from "@/lib/data/adjustLoad";
import {
  shortlistEvidence,
  shortlistInputs,
  type DayBar,
  type EvidenceTrade,
  type ShortlistCode,
} from "./shortlist";
import type { PickInput, Tier } from "./types";

type Db = {
  execute: (q: {
    sql: string;
    args: (string | number)[];
  }) => Promise<{ rows: Record<string, unknown>[] }>;
};

const WINDOW_DAYS = 480; // threshold-ok: calendar days of bars: 200-session average + about a year of evidence
const CHUNK = 200; // threshold-ok: codes per batched read
const ADV_N = 20; // threshold-ok: sessions of the traded-value average (slippage)
const TIERS: readonly Tier[] = ["U1", "U2"];

/** D-1867: the night's liquid codes, their adjusted bars (oldest first, up to D) and the codes with a price break. */
export type LoadedBars = {
  readonly codes: readonly string[];
  readonly bars: ReadonlyMap<string, readonly DayBar[]>;
  readonly left: ReadonlySet<string>;
  /** D-1877: the tier of each loaded code (U1 or U2). */
  readonly tierOf?: ReadonlyMap<string, Tier>;
};

/** D-1913 (key picks_evidence_cost_p6): the fee profile of the shortlist's past-setup figures; undefined = the default. */
export async function evidenceCostProfile(db: Client): Promise<string | undefined> {
  return Number(await getConfig(db, "picks_evidence_cost_p6")) === 1 ? "P6" : undefined; // money-float-ok: a 0/1 flag
}

export async function loadShortlistInputs(
  db: Db,
  o: {
    market: string;
    d: string;
    exclude: ReadonlySet<string>;
    costProfile?: string;
    /** D-1908: names offered tonight (default TAKE_PER_DAY); the history replay stays on TAKE_PER_DAY. */
    take?: number;
    /** D-1867: receives the bars this read already loaded, so the universe score needs no second read. */
    share?: (loaded: LoadedBars) => void;
  },
): Promise<PickInput[]> {
  const uni = await db.execute({
    sql: `SELECT code, tier FROM universe_snapshot
          WHERE market = ? AND halted = 0 AND status = 'active' AND tier IN ('U1', 'U2')
            AND d = (SELECT MAX(d) FROM universe_snapshot WHERE market = ? AND d <= ?)
          ORDER BY code`,
    args: [o.market, o.market, o.d],
  });
  const tierOf = new Map(uni.rows.map((r) => [String(r.code), String(r.tier) as Tier]));
  const codes = [...tierOf.keys()].filter((c) => TIERS.includes(tierOf.get(c)!));
  if (codes.length === 0) return [];
  const from = addDays(o.d, -WINDOW_DAYS);
  const bars = new Map<string, DayBar[]>();
  for (let i = 0; i < codes.length; i += CHUNK) {
    const part = codes.slice(i, i + CHUNK);
    const r = await db.execute({
      sql: `SELECT code, d, o, h, l, c, volume FROM price_bar
            WHERE market = ? AND code IN (${part.map(() => "?").join(", ")}) AND d >= ? AND d <= ?
            ORDER BY code, d`,
      args: [o.market, ...part, from, o.d],
    });
    for (const x of r.rows) {
      const b: DayBar = {
        d: String(x.d),
        openMicro: priceMicro(x.o),
        highMicro: priceMicro(x.h),
        lowMicro: priceMicro(x.l),
        closeMicro: priceMicro(x.c),
        volume: Number(x.volume), // money-float-ok: share count
      };
      if (!usableBar(b)) continue; // a malformed bar is unusable evidence (as the pick tracking)
      const k = String(x.code);
      if (!bars.has(k)) bars.set(k, []);
      bars.get(k)!.push(b);
    }
  }
  // D-1863: indicators run on bars adjusted for the share re-bases confirmed by the decision cut-off
  // (DAT-126, GL-02); a code with an unexplained price break in the window is left out entirely. The
  // raw bars of tonight stay raw (reference price, stop, tier), the stored price_bar is never changed.
  const rebases = await loadRebases(db as never, {
    market: o.market,
    d: o.d,
    fromD: from,
    cutoffIso: await decisionCutoffOf(db as never, o.market, o.d),
  });
  const kept = adjustForShortlist(codes, bars, rebases);
  o.share?.({ codes, bars: kept.bars, left: new Set(kept.left), tierOf });
  return shortlistFromBars({
    market: o.market,
    d: o.d,
    tierOf,
    codes: kept.codes,
    bars: kept.bars,
    exclude: o.exclude,
    costProfile: o.costProfile,
    take: o.take,
  });
}

const scaleDayBar = (b: DayBar, m: Rational): DayBar => ({
  d: b.d,
  openMicro: scaleMicroBy(b.openMicro, m),
  highMicro: scaleMicroBy(b.highMicro, m),
  lowMicro: scaleMicroBy(b.lowMicro, m),
  closeMicro: scaleMicroBy(b.closeMicro, m),
  volume: scaleVolumeBy(b.volume, m),
});

/**
 * D-1863: the raw bars of each code on the basis of D, and the codes left out for an unexplained price
 * break (reason `price_break`). Pure; the confirmed re-bases come from the caller.
 */
export function adjustForShortlist(
  codes: readonly string[],
  bars: ReadonlyMap<string, readonly DayBar[]>,
  rebases: ReadonlyMap<string, readonly Rebase[]>,
): { codes: string[]; bars: Map<string, DayBar[]>; left: string[] } {
  const kept: string[] = [];
  const left: string[] = [];
  const out = new Map<string, DayBar[]>();
  for (const code of codes) {
    const raw = bars.get(code) ?? [];
    const series = raw.map((b) => ({ d: b.d, c: Number(b.closeMicro), v: b.volume })); // money-float-ok: close ratios for the break guard only
    if (unexplainedBreaks(series, rebases.get(code)).length > 0) {
      left.push(code);
      continue;
    }
    kept.push(code);
    out.set(code, adjustSeries(raw, rebases.get(code), scaleDayBar));
  }
  return { codes: kept, bars: out, left };
}

/** A bar with a positive open and a low <= open, close <= high (anything else is unusable evidence). */
export function usableBar(b: DayBar): boolean {
  return (
    b.openMicro > 0n &&
    b.lowMicro > 0n &&
    b.lowMicro <= b.openMicro &&
    b.lowMicro <= b.closeMicro &&
    b.highMicro >= b.openMicro &&
    b.highMicro >= b.closeMicro
  );
}

export function prepareCodes(o: {
  codes: readonly string[];
  bars: ReadonlyMap<string, readonly DayBar[]>;
  tierOf: ReadonlyMap<string, Tier>;
}): { input: ShortlistCode[]; advMicro: Map<string, bigint> } {
  const advMicro = new Map<string, bigint>();
  const input: ShortlistCode[] = [];
  for (const code of o.codes) {
    const list = o.bars.get(code) ?? [];
    if (list.length === 0) continue;
    const last = list.slice(-ADV_N);
    let v = 0n;
    for (const b of last) v += b.closeMicro * BigInt(Math.round(b.volume)); // money-float-ok: whole shares
    advMicro.set(code, divFloor(v, BigInt(last.length)));
    input.push({ code, tier: o.tierOf.get(code)!, bars: list });
  }
  return { input, advMicro };
}

/** D-1866: the finished SL.v1 evidence trades of the liquid codes' bars, each with its decision day (validation). */
export function shortlistEvidenceFromBars(o: {
  lastD: string;
  tierOf: ReadonlyMap<string, Tier>;
  codes: readonly string[];
  bars: ReadonlyMap<string, readonly DayBar[]>;
  costProfile?: string;
}): EvidenceTrade[] {
  const { input, advMicro } = prepareCodes(o);
  return shortlistEvidence(input, {
    costProfile: getCostProfile(o.costProfile ?? "P5"),
    advMicro,
    lastD: o.lastD,
  });
}

/**
 * The pure tail of the nightly shortlist: tonight's candidates from the usable bars up to D of the
 * liquid codes. Shared with the pick scorecard replay (D-1062), which hands it bars it has cut at D.
 */
export function shortlistFromBars(o: {
  market: string;
  d: string;
  tierOf: ReadonlyMap<string, Tier>;
  codes: readonly string[];
  bars: ReadonlyMap<string, readonly DayBar[]>;
  exclude: ReadonlySet<string>;
  costProfile?: string;
  take?: number;
}): PickInput[] {
  const { input, advMicro } = prepareCodes(o);
  return shortlistInputs(input, {
    d: o.d,
    market: o.market,
    costProfile: getCostProfile(o.costProfile ?? "P5"),
    advMicro,
    exclude: o.exclude,
    take: o.take,
  });
}
