// D-1921: the forward switch-off monitors of the verified risk lines (usual swing, the five together, move against stop,
// liquidity fit). Each stays idle until its history test passed (`passedTest`) and the forward lock date is set; then it
// stores what the night knew, scores each finished non-overlapping 20-session block ONCE, and runs a betting process
// against the claim: coverage at least 0.74 (both swing lines), a traded-enough share at least 0.90 (liquidity), each
// band's move rate within 0.10 of the published rate (six one-sided processes, averaged). H >= 20 sets the line's latch.
// There is no pass side. Stored under `proof-monitor:`; nothing is stored while idle.
import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import { priceMicro } from "@/lib/arena/marketData";
import { decisionCutoffOf, loadRebases } from "@/lib/data/adjustLoad";
import { priceMultiplier, scaleMicroBy, type Rebase } from "@/lib/data/adjustBars";
import type { CalendarRow } from "@/lib/data/calendar";
import { evidenceRows, passedTest, type EvidenceRow } from "@/lib/proof/evidence";
import { setLatch, type LatchId } from "@/lib/proof/latch";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { PROOF_FORWARD_LOCK_D } from "./harmAlarm";
import { shortlistReplayKit, TAKE_PER_DAY } from "./shortlist";
import { prepareCodes, type LoadedBars } from "./shortlistLoad";
import { buildBlocks, eProcess, type Block } from "./sl52hTrial";
import { dailyVol60, VOL_SESSIONS } from "./volSizing";
import type { Tier } from "./types";

type Db = Pick<Client, "execute">;

export const MONITOR_JOB = "proof-monitor";
export const MONITOR_BLOCK_JOB = "proof-monitor-block";
export const monitorKey = (market: string, d: string): string => `${MONITOR_JOB}:${market}:${d}`;
export const monitorBlockKey = (market: string, d: string): string =>
  `${MONITOR_JOB}:${market}:block:${d}`;

export const MONITORS: readonly { readonly test: string; readonly latch: LatchId }[] = [
  { test: "T2", latch: "risk-range" },
  { test: "P1b", latch: "basket-range" },
  { test: "S-move", latch: "move-rate" },
  { test: "L-fit", latch: "liquidity-fit" },
];

export const COVERAGE_BOUND = 0.74; // threshold-ok: D-1921 coverage claim of both swing lines
export const LIQUID_BOUND = 0.9; // threshold-ok: D-1921 traded-enough share
export const MOVE_TOLERANCE = 0.1; // threshold-ok: D-1921 a band's rate stays within 0.10 of the published one
export const MONITOR_H = 20; // threshold-ok: D-1921 the latch line
export const BASKETS = 200; // threshold-ok: D-1921 seeded baskets per block
export const MIN_BASKET_POOL = 10; // threshold-ok: D-1921 survivors needed for baskets
export const MIN_BAND_NAMES = 5; // threshold-ok: D-1921 names a band needs, as the history test (D-1922)
export const PARCEL_AUD = 2000; // threshold-ok: D-1921 the parcel of the liquidity claim
export const ADV_MULTIPLE = 200; // threshold-ok: D-1921 qualifying average daily traded value: 200 x the parcel
export const DAY_MULTIPLE = 20; // threshold-ok: D-1921 a session trades enough at 20 x the parcel
export const HOLD = 20; // threshold-ok: D-1921 sessions of a block
const ADV_SESSIONS = 20; // threshold-ok: D-1921 average daily traded value window
const MICRO = 1_000_000; // threshold-ok: micro per dollar
const CHUNK = 200; // threshold-ok: codes per batched query
const PAGE = 400; // threshold-ok: rows per keyset page
const SQRT_H = Math.sqrt(HOLD);

export type MonitorNight = {
  readonly d: string;
  /** code, daily volatility of 60 sessions, average daily traded value in dollars. */
  readonly pool: readonly (readonly [string, number | null, number])[];
  /** code, close (micro), stop (micro), volatility. */
  readonly survivors: readonly (readonly [string, string, string, number | null])[];
  /** Five survivor positions and the basket's daily volatility. */
  readonly baskets: readonly (readonly [readonly number[], number])[];
};

export type MonitorBar = {
  readonly d: string;
  readonly o: bigint;
  readonly h: bigint;
  readonly l: bigint;
  readonly c: bigint;
  readonly volume: number;
  /** Traded value in dollars (raw close x raw volume, unchanged by a share change). */
  readonly value: number;
};

export type BlockScore = {
  readonly d: string;
  readonly coverage: number | null;
  readonly basket: number | null;
  readonly liquidity: number | null;
  /** Move rates of the three bands, null below the minimum count. */
  readonly bands: readonly (number | null)[] | null;
};

const mean = (xs: readonly number[]): number | null =>
  xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
const share = (xs: readonly boolean[]): number | null => mean(xs.map((x) => (x ? 1 : 0)));

const sd = (xs: readonly number[]): number => {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
};

/** The 60 daily simple returns ending at the last close, or null with too few or a zero price. */
function returns60(closes: readonly bigint[]): number[] | null {
  if (closes.length <= VOL_SESSIONS) return null;
  const tail = closes.slice(-(VOL_SESSIONS + 1));
  if (tail.some((c) => c <= 0n)) return null;
  return tail.slice(1).map((c, i) => Number(c) / Number(tail[i]!) - 1); // money-float-ok: return statistic
}

/** What the night knew, from the bars the shortlist loaded; only the parts a passed test needs. */
export function monitorNight(o: {
  d: string;
  loaded: LoadedBars;
  needs: ReadonlySet<string>;
}): MonitorNight {
  const tierOf = new Map<string, Tier>(o.loaded.tierOf ?? []);
  const codes = o.loaded.codes.filter((c) => !o.loaded.left.has(c)).sort();
  const { input } = prepareCodes({
    codes,
    bars: o.loaded.bars,
    tierOf: new Map(codes.map((c) => [c, tierOf.get(c) ?? "U2"])),
  });
  const tonight = input.filter((c) => c.bars.at(-1)?.d === o.d);
  const sigma = new Map<string, number | null>(
    tonight.map((c) => {
      const closes = c.bars.map((b) => b.closeMicro);
      return [c.code, dailyVol60(closes, closes.length - 1)];
    }),
  );
  const pool =
    o.needs.has("T2") || o.needs.has("L-fit")
      ? tonight.map((c) => {
          const last = c.bars.slice(-ADV_SESSIONS);
          const adv =
            last.reduce((a, b) => a + (Number(b.closeMicro) / MICRO) * b.volume, 0) / last.length; // money-float-ok: a traded value threshold
          return [c.code, sigma.get(c.code) ?? null, Math.round(adv)] as const;
        })
      : [];
  const wantSurvivors = o.needs.has("S-move") || o.needs.has("P1b");
  const chosen = wantSurvivors
    ? shortlistReplayKit(input).select(o.d, Number.MAX_SAFE_INTEGER)
    : [];
  const survivors = chosen.map(
    (x) =>
      [
        x.s.code,
        x.s.bars[x.i]!.closeMicro.toString(),
        x.stopMicro.toString(),
        sigma.get(x.s.code) ?? null,
      ] as const,
  );
  const baskets: [number[], number][] = [];
  if (o.needs.has("P1b") && chosen.length >= MIN_BASKET_POOL) {
    const rets = chosen.map((x) => returns60(x.s.bars.map((b) => b.closeMicro)));
    for (let i = 0; i < BASKETS; i += 1) {
      const members = chosen
        .map((x, at) => ({
          at,
          k: createHash("sha256").update(`basket|${o.d}|${i}|${x.s.code}`).digest("hex"),
        }))
        .filter((x) => rets[x.at] !== null)
        .sort((a, b) => (a.k < b.k ? -1 : 1))
        .slice(0, TAKE_PER_DAY)
        .map((x) => x.at);
      if (members.length < TAKE_PER_DAY) continue;
      const daily = rets[members[0]!]!.map((_, t) => mean(members.map((m) => rets[m]![t]!))!);
      baskets.push([members, sd(daily)]);
    }
  }
  return { d: o.d, pool, survivors, baskets };
}

/**
 * One finished block scored from the night's row and the bars of its window. `bars` are on one share basis; `basis` puts a
 * price of the night on it.
 */
export function scoreBlock(o: {
  night: MonitorNight;
  block: Block;
  bars: ReadonlyMap<string, readonly MonitorBar[]>;
  basis: (code: string, micro: bigint) => bigint;
  evidence: readonly EvidenceRow[];
}): BlockScore {
  const { night, block } = o;
  const windowOf = (code: string): readonly MonitorBar[] =>
    (o.bars.get(code) ?? []).filter((b) => b.d >= block.entryD && b.d <= block.exitD);
  const r20 = (code: string): number | null => {
    const w = windowOf(code);
    const a = w[0];
    const b = w.at(-1);
    if (a?.d !== block.entryD || b?.d !== block.exitD || a.o <= 0n) return null;
    return Number(b.c) / Number(a.o) - 1; // money-float-ok: return statistic
  };
  const q = passedTest("T2", o.evidence)?.values?.q;
  const inside: boolean[] = [];
  if (q !== undefined)
    for (const [code, s] of night.pool) {
      const r = r20(code);
      if (r !== null && s !== null) inside.push(Math.abs(r) <= q * s * SQRT_H);
    }
  const liquid: number[] = [];
  if (passedTest("L-fit", o.evidence) !== null)
    for (const [code, , adv] of night.pool) {
      if (adv < ADV_MULTIPLE * PARCEL_AUD) continue;
      // a session with no bar counts as zero traded
      liquid.push(windowOf(code).filter((b) => b.value >= DAY_MULTIPLE * PARCEL_AUD).length / HOLD);
    }
  const qb = passedTest("P1b", o.evidence)?.values?.qb;
  const baskets: boolean[] = [];
  if (qb !== undefined)
    for (const [members, sigma] of night.baskets) {
      const rs = members.map((at) => r20(night.survivors[at]![0]));
      if (rs.some((r) => r === null)) continue;
      baskets.push(Math.abs(mean(rs as number[])!) <= qb * sigma * SQRT_H);
    }
  const move = passedTest("S-move", o.evidence)?.values;
  let bands: (number | null)[] | null = null;
  if (move?.edge1 !== undefined && move.edge2 !== undefined) {
    const hits: boolean[][] = [[], [], []];
    for (const [code, closeText, stopText, s] of night.survivors) {
      const close = BigInt(closeText);
      const stop = BigInt(stopText);
      const w = windowOf(code);
      const first = w[0];
      if (s === null || s <= 0 || close <= stop || first?.d !== block.entryD) continue;
      if (w.at(-1)?.d !== block.exitD) continue;
      const k = Number(close - stop) / Number(close) / (s * SQRT_H); // money-float-ok: a ratio
      const distance = o.basis(code, close - stop);
      const up = first.o + distance;
      const down = first.o - distance;
      const band = k <= move.edge1 ? 0 : k <= move.edge2 ? 1 : 2;
      hits[band]!.push(w.some((b) => b.h >= up || b.l <= down));
    }
    bands = hits.map((h) => (h.length >= MIN_BAND_NAMES ? share(h) : null));
  }
  return {
    d: block.d,
    coverage: share(inside),
    basket: share(baskets),
    liquidity: mean(liquid),
    bands,
  };
}

const clip1 = (x: number): number => Math.max(-1, Math.min(1, x));

/** The wealth of the bets against "value at least `bound`" after the blocks that have a value. */
export function boundH(values: readonly (number | null)[], bound: number): number {
  const ys = values.flatMap((v) => (v === null ? [] : [clip1(bound - v)]));
  return eProcess(ys).at(-1) ?? 1;
}

/** The average of the six one-sided processes against "each band's rate within 0.10 of the published one". */
export function moveH(
  scores: readonly BlockScore[],
  rates: readonly [number, number, number],
): number {
  const out = rates.flatMap((rate, j) => {
    const obs = scores.flatMap((s) => {
      const v = s.bands?.[j];
      return v === null || v === undefined ? [] : [v];
    });
    return [
      eProcess(obs.map((v) => clip1(rate - MOVE_TOLERANCE - v))).at(-1) ?? 1,
      eProcess(obs.map((v) => clip1(v - rate - MOVE_TOLERANCE))).at(-1) ?? 1,
    ];
  });
  return out.reduce((a, b) => a + b, 0) / out.length;
}

/** H of each monitor whose test passed. */
export function monitorH(
  scores: readonly BlockScore[],
  evidence: readonly EvidenceRow[],
): Map<LatchId, number> {
  const out = new Map<LatchId, number>();
  if (passedTest("T2", evidence) !== null)
    out.set(
      "risk-range",
      boundH(
        scores.map((s) => s.coverage),
        COVERAGE_BOUND,
      ),
    );
  if (passedTest("P1b", evidence) !== null)
    out.set(
      "basket-range",
      boundH(
        scores.map((s) => s.basket),
        COVERAGE_BOUND,
      ),
    );
  if (passedTest("L-fit", evidence) !== null)
    out.set(
      "liquidity-fit",
      boundH(
        scores.map((s) => s.liquidity),
        LIQUID_BOUND,
      ),
    );
  const v = passedTest("S-move", evidence)?.values;
  if (v?.rate1 !== undefined && v.rate2 !== undefined && v.rate3 !== undefined)
    out.set("move-rate", moveH(scores, [v.rate1, v.rate2, v.rate3]));
  return out;
}

// ---- store ----

const parse = <T>(json: unknown): T | null => {
  try {
    return JSON.parse(String(json)) as T;
  } catch {
    return null;
  }
};

async function storedRows(db: Db, job: string, market: string): Promise<unknown[]> {
  const out: unknown[] = [];
  let after = "";
  for (;;) {
    const r = await db.execute({
      sql: `SELECT scheduled_for, details_json FROM run_record WHERE job = ? AND market = ? AND status = 'success'
              AND scheduled_for > ? ORDER BY scheduled_for LIMIT ?`,
      args: [job, market, after, PAGE],
    });
    for (const x of r.rows) out.push(parse(x.details_json));
    if (r.rows.length < PAGE) return out.filter((x) => x !== null);
    after = String(r.rows.at(-1)!.scheduled_for);
  }
}

async function nightDates(db: Db, market: string, asOfD: string): Promise<string[]> {
  const out: string[] = [];
  let after = "";
  for (;;) {
    const r = await db.execute({
      sql: `SELECT scheduled_for FROM run_record WHERE job = ? AND market = ? AND status = 'success'
              AND scheduled_for > ? AND scheduled_for <= ? ORDER BY scheduled_for LIMIT ?`,
      args: [MONITOR_JOB, market, after, asOfD, PAGE],
    });
    for (const x of r.rows) out.push(String(x.scheduled_for));
    if (r.rows.length < PAGE) return out;
    after = out.at(-1)!;
  }
}

/** Scores one finished block from stored rows and price bars, and stores the score once. */
async function scoreAndStore(
  db: Client,
  q: { market: string; asOfD: string; now: string; evidence: readonly EvidenceRow[] },
  block: Block,
): Promise<BlockScore | null> {
  // rows-ok: one stored night by its key
  const r = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [monitorKey(q.market, block.d)],
  });
  const night = parse<MonitorNight>(r.rows[0]?.details_json ?? "null");
  if (night === null) return null;
  const codes = [
    ...new Set([...night.pool.map((x) => x[0]), ...night.survivors.map((x) => x[0])]),
  ].sort();
  const rebases: ReadonlyMap<string, readonly Rebase[]> = await loadRebases(db, {
    market: q.market,
    d: block.exitD,
    fromD: block.d,
    cutoffIso: await decisionCutoffOf(db, q.market, q.asOfD),
  });
  const basis = (code: string, d: string, micro: bigint): bigint =>
    scaleMicroBy(micro, priceMultiplier(rebases.get(code) ?? [], d));
  const bars = new Map<string, MonitorBar[]>();
  for (let i = 0; i < codes.length; i += CHUNK) {
    const part = codes.slice(i, i + CHUNK);
    // rows-ok: 200 codes over one 20-session window
    const res = await db.execute({
      sql: `SELECT code, d, o, h, l, c, volume FROM price_bar
            WHERE market = ? AND code IN (${part.map(() => "?").join(", ")}) AND d >= ? AND d <= ?
            ORDER BY code, d`,
      args: [q.market, ...part, block.entryD, block.exitD],
    });
    for (const x of res.rows) {
      const code = String(x.code);
      const d = String(x.d);
      const c = priceMicro(x.c);
      const volume = Number(x.volume); // money-float-ok: a share count
      const list = bars.get(code) ?? [];
      list.push({
        d,
        o: basis(code, d, priceMicro(x.o)),
        h: basis(code, d, priceMicro(x.h)),
        l: basis(code, d, priceMicro(x.l)),
        c: basis(code, d, c),
        volume,
        value: (Number(c) / MICRO) * volume, // money-float-ok: a traded value threshold
      });
      bars.set(code, list);
    }
  }
  const score = scoreBlock({
    night,
    block,
    bars,
    basis: (code, micro) => basis(code, block.d, micro),
    evidence: q.evidence,
  });
  await recordSuccessOnce(db, {
    job: MONITOR_BLOCK_JOB,
    market: q.market,
    concurrencyKey: monitorBlockKey(q.market, block.d),
    scheduledFor: block.d,
    now: q.now,
    itemsProcessed: 1,
    details: score,
  });
  return score;
}

export type MonitorResult =
  | { readonly state: "idle" }
  | { readonly state: "ran"; readonly blocks: number; readonly latched: readonly LatchId[] };

/** Tonight's row, the newly finished blocks, and the latches. Idle before the lock date or with no passed test. */
export async function runProofMonitors(
  db: Client,
  o: {
    market: string;
    d: string;
    loaded: LoadedBars;
    now: string;
    calendar: readonly CalendarRow[];
    lockD?: string | null;
    evidence?: readonly EvidenceRow[];
  },
): Promise<MonitorResult> {
  const lock = o.lockD === undefined ? PROOF_FORWARD_LOCK_D : o.lockD;
  const evidence = o.evidence ?? evidenceRows();
  const needs = new Set(
    MONITORS.filter((m) => passedTest(m.test, evidence) !== null).map((m) => m.test),
  );
  if (lock === null || o.d < lock || needs.size === 0) return { state: "idle" };
  const night = monitorNight({ d: o.d, loaded: o.loaded, needs });
  await recordSuccessOnce(db, {
    job: MONITOR_JOB,
    market: o.market,
    concurrencyKey: monitorKey(o.market, o.d),
    scheduledFor: o.d,
    now: o.now,
    itemsProcessed: night.pool.length + night.survivors.length,
    details: night,
  });
  const blocks = buildBlocks(await nightDates(db, o.market, o.d), o.calendar, o.d);
  const done = new Map(
    ((await storedRows(db, MONITOR_BLOCK_JOB, o.market)) as BlockScore[]).map((s) => [s.d, s]),
  );
  const scores: BlockScore[] = [];
  for (const block of blocks) {
    const s = done.get(block.d) ?? (await scoreAndStore(db, { ...o, asOfD: o.d, evidence }, block));
    if (s !== null) scores.push(s);
  }
  const latched: LatchId[] = [];
  for (const [id, h] of monitorH(scores, evidence)) {
    if (h < MONITOR_H) continue;
    await setLatch(db, { market: o.market, id, d: o.d, now: o.now, h });
    latched.push(id);
  }
  return { state: "ran", blocks: scores.length, latched };
}
