// D-1921: the HARM alarm on the published shortlist picks (docs/research/prereg/PC-HARM.json). It has NO pass side: it can
// only hide new parcels. Modelled on the D-1908 forward trial (./sl52hTrial.ts, which is not edited):
//  - non-overlapping blocks over the stored nights: entry at the open of the 1st session after the night, exit at the close
//    of the 20th;
//  - x = mean net return of the published SL.v1 top 5 of the block's first night minus the mean of that night's SL.v1
//    survivors, both under the same paper rule (bought only when the open is at or below the buy limit, else left out) and
//    both net of each company's own modelled round-trip cost (A$2,000 parcel, profile P6); x = 0 when a side is empty;
//    closes and opens on one share basis (confirmed share changes, D-1863);
//  - x clipped to +/- 0.10, y = x / 0.10; H is the betting process on -y (bet at most 0.5, predictable); HARM at H >= 20;
//  - placebo: the same process on 20 sha256-seeded random fives of the survivors; more than 1 of them reaching 20 by then
//    voids the alarm as mis-built. A 2x cost stress line is reported.
// The verdict is stored ONCE; a HARM sets the latch "harm-alarm". Nothing runs before the forward lock date. No randomness
// beyond the hashes, no clock.
import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import { costProfileByCode } from "@/lib/arena/costs";
import { priceMicro } from "@/lib/arena/marketData";
import { slippageFill } from "@/lib/arena/slippage";
import { ADV_FLOOR_PER_PARCEL_MICRO } from "@/lib/cortex/economics/cost";
import { getConfig } from "@/lib/config/store";
import { decisionCutoffOf, loadRebases } from "@/lib/data/adjustLoad";
import { priceMultiplier, scaleMicroBy, type Rebase } from "@/lib/data/adjustBars";
import type { CalendarRow } from "@/lib/data/calendar";
import { readLatches, setLatch } from "@/lib/proof/latch";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { loadCodeCosts, type CodeCost } from "./netCostTrial";
import { tierRoundTripPpm } from "./netCost";
import { shortlistReplayKit, SHORTLIST_RULE, TAKE_PER_DAY } from "./shortlist";
import { prepareCodes, type LoadedBars } from "./shortlistLoad";
import { buildBlocks, eProcess } from "./sl52hTrial";
import type { Tier } from "./types";

type Db = Pick<Client, "execute">;

/**
 * The first night the forward alarm and monitors may store (planned as the first night after the deploy; a later deploy
 * starts them later). Null: not started, the jobs store nothing. Set once, with the pre-registration hash, never moved back.
 */
export const PROOF_FORWARD_LOCK_D: string | null = "2027-01-05";

export const HARM_JOB = "pick-harm";
export const HARM_VERDICT_JOB = "pick-harm-verdict";
export const HARM_VERSION = "PC-HARM.v1";
export const harmKey = (market: string, d: string): string => `${HARM_JOB}:${market}:${d}`;
export const harmVerdictKey = (market: string): string => `${HARM_JOB}:${market}:verdict`;

export const X_CLIP = 0.1; // threshold-ok: D-1921 the block value is clipped to +/- 10 %
export const HARM_H = 20; // threshold-ok: D-1921 the harm process fires at 20
export const PLACEBO_N = 20; // threshold-ok: D-1921 sha256 seeded random fives
export const PLACEBO_MAX_FIRED = 1; // threshold-ok: D-1921 more than one placebo firing voids the alarm
export const COST_STRESS = 2; // threshold-ok: D-1921 the doubled cost stress line
export const HARM_PARCEL_MICRO = 2_000_000_000n; // threshold-ok: D-1921 A$2,000
export const HARM_PROFILE = "P6";
const PPM = 1_000_000; // threshold-ok: parts per million
const PAGE = 400; // threshold-ok: stored nights per keyset page
const CHUNK = 200; // threshold-ok: codes per batched query
const MAX_PICK_ROWS = 200; // threshold-ok: D-1921 pick rows of one night

export type HarmName = { readonly code: string; readonly buyMaxMicro: string };
export type StoredHarmNight = {
  readonly version: string;
  readonly d: string;
  /** The published SL.v1 picks of the top 5, with their published buy limits. */
  readonly picks: readonly HarmName[];
  /** Every company passing the trend filters and the top-fifth cut that night, with the rule's buy limit. */
  readonly survivors: readonly HarmName[];
};

export type HarmBar = { readonly o: bigint; readonly c: bigint };
export const harmBarKey = (code: string, d: string): string => `${code}|${d}`;

export type HarmCost = (code: string, entryOpenMicro: bigint) => number;

export type HarmInput = {
  /** Every stored night date, any order. */
  readonly nightDates: readonly string[];
  /** The stored row of each block's first night (others are not needed). */
  readonly nights: ReadonlyMap<string, StoredHarmNight>;
  /** Opens and closes on one share basis. */
  readonly bars: ReadonlyMap<string, HarmBar>;
  /** The multiplier that puts a price of a date on that basis. */
  readonly basis: (code: string, d: string, micro: bigint) => bigint;
  readonly calendar: readonly CalendarRow[];
  readonly asOfD: string;
  readonly costOf: HarmCost;
};

export type HarmVerdict =
  | { readonly state: "watching"; readonly blocks: number }
  | {
      readonly state: "decided";
      readonly verdict: "HARM" | "VOID";
      readonly blocks: number;
      readonly H: number;
      readonly decidedD: string;
    };

export type HarmReport = {
  readonly blocks: number;
  readonly H: number;
  /** H under doubled costs. */
  readonly stressH: number;
  readonly blockMeanX: number | null;
  /** Random fives that reached the harm line. */
  readonly placeboFired: number;
};

export type HarmState = { readonly result: HarmVerdict; readonly report: HarmReport };

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
export const harmY = (x: number): number => Math.max(-X_CLIP, Math.min(X_CLIP, x)) / X_CLIP;

/** Net returns of the names bought under the paper rule; names not bought or without both bars are left out. */
function netReturns(
  names: readonly HarmName[],
  d: string,
  entryD: string,
  exitD: string,
  inp: Pick<HarmInput, "bars" | "basis" | "costOf">,
  costMult: number,
): number[] {
  return names.flatMap((n) => {
    const a = inp.bars.get(harmBarKey(n.code, entryD));
    const b = inp.bars.get(harmBarKey(n.code, exitD));
    if (a === undefined || b === undefined || a.o <= 0n) return [];
    if (a.o > inp.basis(n.code, d, BigInt(n.buyMaxMicro))) return [];
    return [Number(b.c) / Number(a.o) - 1 - costMult * inp.costOf(n.code, a.o)]; // money-float-ok: statistic, never a price
  });
}

/** The first five of the survivors in the order of sha256(night, seed, code): a random draw from the same shares. */
export function randomFive(night: StoredHarmNight, seed: number): HarmName[] {
  return night.survivors
    .map((s) => ({
      s,
      k: createHash("sha256").update(`${HARM_JOB}|${night.d}|${seed}|${s.code}`).digest("hex"),
    }))
    .sort((a, b) => (a.k < b.k ? -1 : 1))
    .slice(0, TAKE_PER_DAY)
    .map((x) => x.s);
}

export function runHarmAlarm(inp: HarmInput): HarmState {
  const blocks = buildBlocks(inp.nightDates, inp.calendar, inp.asOfD);
  const value = (names: (n: StoredHarmNight) => readonly HarmName[], costMult: number): number[] =>
    blocks.map((bl) => {
      const night = inp.nights.get(bl.d);
      if (night === undefined) return 0;
      const a = netReturns(names(night), bl.d, bl.entryD, bl.exitD, inp, costMult);
      const b = netReturns(night.survivors, bl.d, bl.entryD, bl.exitD, inp, costMult);
      return a.length === 0 || b.length === 0 ? 0 : mean(a) - mean(b);
    });
  const harm = (xs: readonly number[]): number[] => eProcess(xs.map((x) => -harmY(x)));
  const xs = value((n) => n.picks, 1);
  const H = harm(xs);
  const stress = harm(value((n) => n.picks, COST_STRESS));
  // the block at which each random five first reaches the line (blocks.length when never)
  const placeboAt = Array.from({ length: PLACEBO_N }, (_, seed) => {
    const path = harm(value((n) => randomFive(n, seed), 1));
    const at = path.findIndex((h) => h >= HARM_H);
    return at < 0 ? blocks.length : at;
  });
  let result: HarmVerdict = { state: "watching", blocks: blocks.length };
  for (let i = 0; i < blocks.length; i += 1) {
    if (H[i]! >= HARM_H) {
      const voided = placeboAt.filter((at) => at <= i).length > PLACEBO_MAX_FIRED;
      result = {
        state: "decided",
        verdict: voided ? "VOID" : "HARM",
        blocks: i + 1,
        H: H[i]!,
        decidedD: blocks[i]!.exitD,
      };
      break;
    }
  }
  return {
    result,
    report: {
      blocks: blocks.length,
      H: H.at(-1) ?? 1,
      stressH: stress.at(-1) ?? 1,
      blockMeanX: xs.length === 0 ? null : mean(xs),
      placeboFired: placeboAt.filter((at) => at < blocks.length).length,
    },
  };
}

/** The cost of one trade as a fraction, at each company's tier and traded value (no snapshot row: the dearest tier). */
export function harmCostFn(costs: ReadonlyMap<string, CodeCost>): HarmCost {
  const profile = costProfileByCode(HARM_PROFILE);
  return (code, open) => {
    const c = costs.get(code) ?? { tier: "U3" as const, advMicro: ADV_FLOOR_PER_PARCEL_MICRO };
    return (
      tierRoundTripPpm({
        profile,
        tier: c.tier,
        advMicro: c.advMicro,
        parcelMicro: HARM_PARCEL_MICRO,
        priceMicro: open > 0n ? open : 1n,
      }) / PPM
    );
  };
}

// ---- store ----

const parse = <T>(json: unknown): T | null => {
  try {
    return JSON.parse(String(json)) as T;
  } catch {
    return null;
  }
};

/** Stored night dates up to asOfD, keyset pages (no OFFSET). */
async function nightDates(db: Db, market: string, asOfD: string): Promise<string[]> {
  const out: string[] = [];
  let after = "";
  for (;;) {
    const r = await db.execute({
      sql: `SELECT scheduled_for FROM run_record WHERE job = ? AND market = ? AND status = 'success'
              AND scheduled_for > ? AND scheduled_for <= ? ORDER BY scheduled_for LIMIT ?`,
      args: [HARM_JOB, market, after, asOfD, PAGE],
    });
    for (const x of r.rows) out.push(String(x.scheduled_for));
    if (r.rows.length < PAGE) return out;
    after = out[out.length - 1]!;
  }
}

/** The trial as of `asOfD` from the stored nights (read only). */
export async function loadHarmState(
  db: Client,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[] },
): Promise<HarmState> {
  const dates = await nightDates(db, q.market, q.asOfD);
  const blocks = buildBlocks(dates, q.calendar, q.asOfD);
  const nights = new Map<string, StoredHarmNight>();
  for (let i = 0; i < blocks.length; i += CHUNK) {
    const keys = blocks.slice(i, i + CHUNK).map((b) => harmKey(q.market, b.d));
    const r = await db.execute({
      sql: `SELECT details_json FROM run_record WHERE status = 'success'
              AND concurrency_key IN (${keys.map(() => "?").join(",")})`,
      args: keys,
    });
    for (const x of r.rows) {
      const n = parse<StoredHarmNight>(x.details_json);
      if (n !== null) nights.set(n.d, n);
    }
  }
  // opens and closes of each block's two dates, one query per date and 200 codes
  const need = new Map<string, Set<string>>();
  for (const bl of blocks) {
    for (const d of [bl.entryD, bl.exitD]) {
      const s = need.get(d) ?? new Set<string>();
      for (const n of nights.get(bl.d)?.survivors ?? []) s.add(n.code);
      for (const n of nights.get(bl.d)?.picks ?? []) s.add(n.code);
      need.set(d, s);
    }
  }
  const rebases: ReadonlyMap<string, readonly Rebase[]> =
    blocks.length === 0
      ? new Map()
      : await loadRebases(db, {
          market: q.market,
          d: q.asOfD,
          fromD: blocks[0]!.d,
          cutoffIso: await decisionCutoffOf(db, q.market, q.asOfD),
        });
  const basis = (code: string, d: string, micro: bigint): bigint =>
    scaleMicroBy(micro, priceMultiplier(rebases.get(code) ?? [], d));
  const bars = new Map<string, HarmBar>();
  for (const d of [...need.keys()].sort()) {
    const codes = [...need.get(d)!].sort();
    for (let i = 0; i < codes.length; i += CHUNK) {
      const part = codes.slice(i, i + CHUNK);
      const r = await db.execute({
        sql: `SELECT code, o, c FROM price_bar
              WHERE market = ? AND d = ? AND code IN (${part.map(() => "?").join(", ")})`,
        args: [q.market, d, ...part],
      });
      for (const x of r.rows) {
        const code = String(x.code);
        bars.set(harmBarKey(code, d), {
          o: basis(code, d, priceMicro(x.o)),
          c: basis(code, d, priceMicro(x.c)),
        });
      }
    }
  }
  const codes = [...new Set([...need.values()].flatMap((s) => [...s]))];
  const costs = await loadCodeCosts(db, { market: q.market, asOfD: q.asOfD, codes });
  return runHarmAlarm({
    nightDates: dates,
    nights,
    bars,
    basis,
    calendar: q.calendar,
    asOfD: q.asOfD,
    costOf: harmCostFn(costs),
  });
}

/** The stored verdict of the market, or null while none is stored. */
export async function readHarmVerdict(
  db: Db,
  market: string,
): Promise<Extract<HarmVerdict, { state: "decided" }> | null> {
  // rows-ok: one stored verdict per market
  const r = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [harmVerdictKey(market)],
  });
  const v = parse<{ result?: HarmVerdict }>(r.rows[0]?.details_json ?? "null");
  return v?.result?.state === "decided" ? v.result : null;
}

/** The stored verdict when decided, else computed now; stored once, and a HARM sets the latch. */
export async function harmVerdict(
  db: Client,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[]; now: string },
): Promise<HarmVerdict> {
  let result: HarmVerdict | null = await readHarmVerdict(db, q.market);
  if (result === null) {
    const state = await loadHarmState(db, q);
    result = state.result;
    if (result.state === "decided") {
      await recordSuccessOnce(db, {
        job: HARM_VERDICT_JOB,
        market: q.market,
        concurrencyKey: harmVerdictKey(q.market),
        scheduledFor: q.asOfD,
        now: q.now,
        itemsProcessed: result.blocks,
        details: state,
      });
    }
  }
  // idempotent: a latch that could not be written on the night of the verdict is written on the next run
  if (result.state === "decided" && result.verdict === "HARM") {
    await setLatch(db, {
      market: q.market,
      id: "harm-alarm",
      d: result.decidedD,
      now: q.now,
      h: result.H,
    });
  }
  return result;
}

export type HarmNightResult =
  | { readonly state: "not_started" }
  | { readonly state: "ran"; readonly written: number; readonly verdict: string };

/** Tonight's published shortlist picks and survivors, stored once; then the alarm. Never before the lock date. */
export async function runHarmNight(
  db: Client,
  o: {
    market: string;
    d: string;
    loaded: LoadedBars;
    now: string;
    calendar: readonly CalendarRow[];
    lockD?: string | null;
  },
): Promise<HarmNightResult> {
  const lock = o.lockD === undefined ? PROOF_FORWARD_LOCK_D : o.lockD;
  if (lock === null || o.d < lock) return { state: "not_started" };
  const key = harmKey(o.market, o.d);
  // rows-ok: at most one stored row per night
  const have = await db.execute({
    sql: "SELECT 1 FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  let written = 0;
  if (have.rows.length === 0) {
    const tierOf = new Map<string, Tier>(o.loaded.tierOf ?? []);
    const codes = o.loaded.codes.filter((c) => !o.loaded.left.has(c));
    const { input, advMicro } = prepareCodes({
      codes,
      bars: o.loaded.bars,
      tierOf: new Map(codes.map((c) => [c, tierOf.get(c) ?? "U2"])),
    });
    const all = shortlistReplayKit(input).select(o.d, Number.MAX_SAFE_INTEGER);
    const survivors = all.map((x) => ({
      code: x.s.code,
      buyMaxMicro: slippageFill(
        x.s.bars[x.i]!.closeMicro,
        "buy",
        advMicro.get(x.s.code) ?? 0n,
      ).fillMicro.toString(),
    }));
    const published = await db.execute({
      sql: `SELECT code, buy_max_micro FROM pick WHERE market = ? AND d = ? AND rule_version = ?
            ORDER BY rank, profile LIMIT ?`,
      args: [o.market, o.d, SHORTLIST_RULE, MAX_PICK_ROWS],
    });
    const limit = new Map<string, string>();
    for (const x of published.rows)
      if (!limit.has(String(x.code))) limit.set(String(x.code), String(x.buy_max_micro));
    // the published names among the top five of the rule: a reserve name is not covered
    const picks = all
      .slice(0, TAKE_PER_DAY)
      .filter((x) => limit.has(x.s.code))
      .map((x) => ({ code: x.s.code, buyMaxMicro: limit.get(x.s.code)! }));
    if (picks.length > 0) {
      const stored: StoredHarmNight = { version: HARM_VERSION, d: o.d, picks, survivors };
      await recordSuccessOnce(db, {
        job: HARM_JOB,
        market: o.market,
        concurrencyKey: key,
        scheduledFor: o.d,
        now: o.now,
        itemsProcessed: picks.length,
        details: stored,
      });
      written = 1;
    }
  }
  const v = await harmVerdict(db, {
    market: o.market,
    asOfD: o.d,
    calendar: o.calendar,
    now: o.now,
  });
  return {
    state: "ran",
    written,
    verdict: v.state === "decided" ? v.verdict : `watching ${v.blocks}`,
  };
}

// ---- what the Owner sees ----

export const harmBannerText = (sinceD: string): string =>
  `The harm alarm has fired. Since ${sinceD} the published shortlist picks have done worse than a random draw from the same shares, by more than a pre-set rule allows. Luck alone would trip this rule at most 1 time in 20. New parcels are hidden. Your open positions are yours to manage; this is not advice to sell. You can turn parcels back on in Settings; that choice is recorded.`;

/** The first stored night: the start of the record the alarm judges. */
export async function harmSinceD(db: Db, market: string): Promise<string | null> {
  const r = await db.execute({
    sql: `SELECT MIN(scheduled_for) AS d FROM run_record WHERE job = ? AND market = ? AND status = 'success'`,
    args: [HARM_JOB, market],
  });
  const d = r.rows[0]?.d;
  return d === null || d === undefined ? null : String(d);
}

export type HarmGate = { readonly hidden: boolean; readonly text: string | null };

/** Whether new parcels are hidden: the key is on and the alarm latch is set. */
export async function harmGate(
  db: Client,
  market: string,
  day: (d: string) => string = (d) => d,
): Promise<HarmGate> {
  if (Number(await getConfig(db, "picks_harm_alarm_gate")) !== 1)
    return { hidden: false, text: null }; // money-float-ok: a flag
  const latch = (await readLatches(db, market)).get("harm-alarm");
  if (latch === undefined) return { hidden: false, text: null };
  return { hidden: true, text: harmBannerText(day((await harmSinceD(db, market)) ?? latch.setOn)) };
}
