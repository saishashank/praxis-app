// @vitest-environment node
// Synthetic data only. Nothing here runs A-D1-02 or any real IN price (D-1912 hard rule).
import { describe, expect, it } from "vitest";
import { winsorise } from "@/lib/cortex/learn/outcomeBars";
import { neweyWest } from "@/lib/cortex/learn/prereg";
import {
  decide,
  decideTrades,
  ENTER_PCT,
  eligibleAt,
  hashUnit,
  MIN_UNIVERSE,
  nw,
  percentiles,
  placeboPasses,
  rankTurnover,
  randomScore,
  runVariant,
  shuffledScore,
  summarise,
  VARIANTS,
  winsorBounds,
  type BlockResult,
  type ScoreFn,
  type VariantSummary,
} from "@/lib/research/in/engine";
import { cleanPanel, synthEntity, synthDates, path, worldOf } from "./synth";

const [V1, V2, V3] = VARIANTS as [(typeof VARIANTS)[0], (typeof VARIANTS)[1], (typeof VARIANTS)[2]];

describe("statistics", () => {
  it("winsorBounds gives the cut-offs winsorise uses (portfolio and benchmark are clipped alike)", () => {
    const xs = Array.from({ length: 101 }, (_, i) =>
      i === 100 ? 50 : i === 0 ? -0.9 : (i - 50) / 100,
    );
    const b = winsorBounds(xs, 0.01)!;
    const w = winsorise(xs, 0.01);
    expect(Math.min(...w)).toBe(b.lo);
    expect(Math.max(...w)).toBe(b.hi);
    expect(b.hi).toBeLessThan(50);
    expect(winsorBounds([], 0.01)).toBeNull();
  });

  it("nw agrees with the library Newey-West t", () => {
    const xs = [0.01, -0.02, 0.03, 0.005, -0.01, 0.02, 0.0, 0.015, -0.005, 0.01];
    for (const lag of [0, 1, 3]) {
      const a = nw(xs, lag)!;
      const b = neweyWest(xs, lag)!;
      expect(a.mean).toBeCloseTo(b.mean, 12);
      expect(a.t).toBeCloseTo(b.t, 10);
      expect(a.t).toBeCloseTo(a.mean / a.se, 12);
    }
    expect(nw([1, 2], 1)).toBeNull();
    expect(nw([1, 1, 1, 1], 1)).toBeNull();
  });
  it("percentiles use average ranks over [0, 1]", () => {
    const p = percentiles(
      new Map([
        [1, 5],
        [2, 5],
        [3, 9],
        [4, 1],
        [5, NaN],
      ]),
    );
    expect(p.get(4)).toBe(0);
    expect(p.get(3)).toBe(1);
    expect(p.get(1)).toBeCloseTo(0.5, 12);
    expect(p.get(1)).toBe(p.get(2));
    expect(p.has(5)).toBe(false);
  });
  it("hashUnit is deterministic and roughly uniform", () => {
    expect(hashUnit("a")).toBe(hashUnit("a"));
    expect(hashUnit("a")).not.toBe(hashUnit("b"));
    let s = 0;
    for (let i = 0; i < 20000; i++) {
      const u = hashUnit(`k${i}`);
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThan(1);
      s += u;
    }
    expect(s / 20000).toBeGreaterThan(0.49);
    expect(s / 20000).toBeLessThan(0.51);
  });
  it("hashUnit streams for similar seed labels are uncorrelated (placebo seeds are independent)", () => {
    const n = 20000;
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < n; i++) {
      xs.push(hashUnit(`R|d1912-x1|${i % 97}|INE${String(i).padStart(6, "0")}01`));
      ys.push(hashUnit(`R|d1912-x2|${i % 97}|INE${String(i).padStart(6, "0")}01`));
    }
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let sxy = 0,
      sxx = 0,
      syy = 0;
    for (let i = 0; i < n; i++) {
      sxy += (xs[i]! - mx) * (ys[i]! - my);
      sxx += (xs[i]! - mx) ** 2;
      syy += (ys[i]! - my) ** 2;
    }
    expect(Math.abs(sxy / Math.sqrt(sxx * syy))).toBeLessThan(0.03);
  });
});

describe("holding rule", () => {
  const pct = new Map<number, number>();
  for (let i = 0; i < 40; i++) pct.set(i, i / 39);
  const all = new Set(pct.keys());
  it("enters at the entry percentile and exits below the variant's level", () => {
    const held = new Map([
      [10, { entryS: 0 }], // 0.256: below 0.50 and below 0.70
      [30, { entryS: 0 }], // 0.769: kept by V1 (>= 0.70)? yes; kept by V2
      [25, { entryS: 0 }], // 0.641: V1 exits (< 0.70), V2 keeps (>= 0.50)
    ]);
    const a = decideTrades(held, pct, all, 100, V1);
    expect(a.rule.sort((x, y) => x - y)).toEqual([10, 25]);
    const b = decideTrades(held, pct, all, 100, V2);
    expect(b.rule).toEqual([10]);
    const entered = a.entries;
    expect(entered.every((id) => pct.get(id)! >= ENTER_PCT)).toBe(true);
    expect(entered).not.toContain(30);
    expect(entered).toEqual([36, 37, 38, 39]);
  });
  it("V3 keeps a name for the minimum hold; a forced exit ignores it", () => {
    const held = new Map([[10, { entryS: 50 }]]);
    expect(decideTrades(held, pct, all, 100, V3).rule).toEqual([]); // 50 sessions held
    expect(decideTrades(held, pct, all, 170, V3).rule).toEqual([10]); // 120 held
    const left = new Set([...all].filter((i) => i !== 10));
    expect(decideTrades(held, pct, left, 100, V3).forced).toEqual([10]);
  });
  it("does not trade a universe below the minimum, but still sells forced names", () => {
    const small = new Map([
      [1, 0.99],
      [2, 0.5],
    ]);
    expect(small.size).toBeLessThan(MIN_UNIVERSE);
    const r = decideTrades(new Map([[7, { entryS: 0 }]]), small, new Set([1, 2]), 100, V1);
    expect(r.entries).toEqual([]);
    expect(r.forced).toEqual([7]);
  });
  it("rank-only turnover: a fixed ranking has none after the first review; V1 >= V2 >= V3 on a noisy one", () => {
    const ids = Array.from({ length: 60 }, (_, i) => i);
    const fixed = Array.from({ length: 10 }, (_, k) => ({
      t: k * 20,
      scores: new Map(ids.map((i) => [i, i])),
    }));
    const t = rankTurnover(fixed, V1);
    expect(t[0]!.turnover).toBe(1);
    expect(t.slice(1).every((x) => x.turnover === 0)).toBe(true);
    const noisy = Array.from({ length: 60 }, (_, k) => ({
      t: k * 20,
      scores: new Map(ids.map((i) => [i, i + 40 * hashUnit(`n${k}|${i}`)])),
    }));
    const m = (v: typeof V1): number => {
      const x = rankTurnover(noisy, v);
      return x.reduce((a, b) => a + b.turnover, 0) / x.length;
    };
    expect(m(V1)).toBeGreaterThan(m(V2));
    expect(m(V2)).toBeGreaterThanOrEqual(m(V3));
  });
});

// ---- the price engine on a synthetic world -------------------------------------------------------------------------

const NS = 500;
const NE = 50;
const REVIEWS = [260, 280, 300, 320, 340, 360, 380, 400, 420, 440, 460];
const drift = (i: number): number => (i - 25) * 0.00004;

function world(
  mod?: (i: number, closes: number[]) => { closes: number[]; extra?: object; start?: number },
) {
  const ents = Array.from({ length: NE }, (_, i) => {
    const base = path(NS, 200, drift(i), 0.002, i);
    const m = mod?.(i, base);
    return synthEntity({
      id: `E${String(i).padStart(2, "0")}`,
      closes: m?.closes ?? base,
      ...(m?.extra ?? {}),
    });
  });
  return worldOf(cleanPanel({ sessions: synthDates(NS), entities: ents }), REVIEWS);
}

const oracle =
  (w: { panel: { entities: readonly { id: string }[] } }): ScoreFn =>
  (_t, ents) =>
    ents.map((e) => drift(Number(w.panel.entities[e]!.id.slice(1))));

describe("runVariant", () => {
  it("an oracle ranking earns a positive excess, buys once, and a fixed ranking never churns", () => {
    const w = world();
    expect(eligibleAt(w.panel, 260)).toHaveLength(NE);
    for (const v of VARIANTS) {
      const blocks = runVariant(w, oracle(w), v);
      expect(blocks).toHaveLength(REVIEWS.length - 1);
      expect(blocks[0]!.turnover).toBe(1);
      expect(blocks[0]!.held).toBe(5); // ranks 46..50 of 50 are at or above the 0.90 percentile
      expect(blocks.slice(1).every((b) => b.turnover === 0 && b.entered === 0)).toBe(true);
      for (const b of blocks) {
        expect(b.excess).toBeGreaterThan(0.008);
        expect(b.excess).toBeLessThan(0.03);
        expect(b.ic!).toBeGreaterThan(0.8);
      }
    }
  });

  it("the oracle's block return is the mean of the held names' open-to-open returns", () => {
    const w = world();
    const b = runVariant(w, oracle(w), V1)[1]!;
    const held = [45, 46, 47, 48, 49].map((i) => w.panel.entities[i]!);
    const r = held.map((e) => {
      const a = e.o[REVIEWS[1]! + 1]!;
      const z = e.o[REVIEWS[2]! + 1]!;
      return z / a - 1;
    });
    expect(b.gross).toBeCloseTo(r.reduce((x, y) => x + y, 0) / 5, 10);
  });

  it("a random ranking churns and a shuffled one (fixed) does not", () => {
    const w = world();
    const rnd = runVariant(w, randomScore(w, "t"), V1);
    expect(rnd.slice(1).some((b) => b.turnover > 0)).toBe(true);
    const shf = runVariant(w, shuffledScore(w, "t"), V1);
    expect(shf.slice(1).every((b) => b.turnover === 0)).toBe(true);
    expect(rnd[0]!.ic).not.toBeNull();
  });

  it("V3 holds through a ranking reversal until 120 sessions have passed; V1 sells at once", () => {
    const w = world();
    const flip: ScoreFn = (t, ents) =>
      ents.map((e) => {
        const g = drift(Number(w.panel.entities[e]!.id.slice(1)));
        return t >= REVIEWS[0]! + 60 ? -g : g;
      });
    const v1 = runVariant(w, flip, V1);
    const v3 = runVariant(w, flip, V3);
    // the flip is first seen at review index 3 (t = 320); block 3 starts there
    expect(v1[3]!.exited).toBe(5);
    expect(v1[3]!.entered).toBe(5);
    expect(v3[3]!.exited).toBe(0);
    expect(v3.slice(0, 6).every((b) => b.exited === 0)).toBe(true);
    expect(v3[6]!.exited).toBe(5); // 260 + 120 = 380 is review index 6
  });

  it("a name that stops trading is sold even under the minimum hold, closed at its last adjusted close", () => {
    const ents = Array.from({ length: NE }, (_, i) => {
      const closes = path(i === 49 ? 330 : NS, 200, drift(i), 0.002, i);
      return synthEntity({ id: `E${String(i).padStart(2, "0")}`, closes });
    });
    const w = worldOf(cleanPanel({ sessions: synthDates(NS), entities: ents }), REVIEWS);
    const blocks = runVariant(w, oracle(w), V3);
    const first = blocks.findIndex((b) => b.exited > 0);
    expect(REVIEWS[first]).toBeGreaterThanOrEqual(340);
    expect(blocks[first]!.exited).toBe(1);
    expect(blocks[first - 1]!.held).toBe(5);
  });

  it("a block that spans a residual break keeps the raw price path: the crash is a loss, on both sides", () => {
    const w = world((i, closes) =>
      i === 49 ? { closes: closes.map((c, k) => (k >= 350 ? c * 0.5 : c)) } : { closes },
    );
    const blocks = runVariant(w, oracle(w), V1);
    expect(blocks.reduce((a, b) => a + b.spanBreaks, 0)).toBe(1);
    const spanning = blocks.find((b) => b.spanBreaks > 0)!;
    expect(spanning.review).toBe(340); // the block 340 to 360 holds session 350
    // five names held, four rising about 2 % and one halving: the block loses about 9 %, never the zero a dropped name would give
    expect(spanning.gross).toBeLessThan(-0.05);
    // the benchmark carries the same crash (one of fifty names at -50 %)
    expect(spanning.bench).toBeLessThan(-0.005);
    // the break still bars the name afterwards: it is sold at the next review
    const next = blocks.find((b) => b.review === 360)!;
    expect(next.exited).toBeGreaterThanOrEqual(1);
  });

  it("a lock-limit day defers the fill; the order is dropped after the deferral window", () => {
    const flat = (k: number) => ({ open: { [k]: 150 }, high: { [k]: 150 }, low: { [k]: 150 } });
    const w = world((i, closes) => (i === 49 ? { closes, extra: flat(261) } : { closes }));
    const b0 = runVariant(w, oracle(w), V1)[0]!;
    expect(b0.held).toBe(5);
    expect(b0.noFillSkips).toBe(1);
    const all = (k: number[]) => ({
      open: Object.fromEntries(k.map((x) => [x, 150])),
      high: Object.fromEntries(k.map((x) => [x, 150])),
      low: Object.fromEntries(k.map((x) => [x, 150])),
    });
    const w2 = world((i, closes) =>
      i === 49 ? { closes, extra: all([261, 262, 263, 264, 265]) } : { closes },
    );
    const first = runVariant(w2, oracle(w2), V1)[0]!;
    expect(first.held).toBe(4);
    // a later review picks the name up again
    expect(runVariant(w2, oracle(w2), V1)[1]!.held).toBe(5);
  });
});

describe("summary and the pass rule", () => {
  const mk = (over: Partial<VariantSummary> = {}): VariantSummary => ({
    id: "V1",
    blocks: 90,
    grossMean: 0.02,
    grossSe: 0.005,
    grossT: 4,
    hit: 0.6,
    turnoverMean: 0.3,
    netMean: 0.015,
    netT: 3,
    p: 0.0013,
    icMean: 0.05,
    icT: 3,
    cStar: 0.05,
    cStarLower90: 0.04,
    eras: [
      { label: "a", blocks: 30, netMean: 0.01 },
      { label: "b", blocks: 30, netMean: 0.02 },
      { label: "c", blocks: 30, netMean: -0.001 },
    ],
    regimes: [
      { regime: "SHOCK", blocks: 20, netMean: 0.01, netT: 1 },
      { regime: "QUIET_DOWN", blocks: 20, netMean: 0.01, netT: 1 },
      { regime: "TURBULENT_UP", blocks: 20, netMean: 0.01, netT: 1 },
      { regime: "CALM_UP", blocks: 20, netMean: 0.01, netT: 1 },
    ],
    spanBreakBlocks: 0,
    ...over,
  });
  const three = (a: Partial<VariantSummary>): VariantSummary[] => [
    mk({ id: "V1", ...a }),
    mk({ id: "V2", p: 0.9, netT: -1 }),
    mk({ id: "V3", p: 0.8, netT: 0 }),
  ];
  it("passes when t, BH, two eras and the regime veto all hold", () => {
    const v = decide(three({}));
    expect(v[0]!.pass).toBe(true);
    expect(v[1]!.pass).toBe(false);
  });
  it("fails on one era, on a regime with net t <= -2 and enough blocks, on BH", () => {
    const oneEra = three({
      eras: [
        { label: "a", blocks: 30, netMean: 0.01 },
        { label: "b", blocks: 30, netMean: -0.02 },
        { label: "c", blocks: 30, netMean: -0.001 },
      ],
    });
    expect(decide(oneEra)[0]!.failed).toEqual(["eras"]);
    const shock = three({
      regimes: [{ regime: "SHOCK", blocks: 20, netMean: -0.02, netT: -2.1 }],
    });
    expect(decide(shock)[0]!.failed).toEqual(["regime"]);
    expect(decide(shock)[0]!.vetoRegimes).toEqual(["SHOCK"]);
    const thin = three({ regimes: [{ regime: "SHOCK", blocks: 3, netMean: -0.02, netT: -5 }] });
    expect(decide(thin)[0]!.pass).toBe(true); // too few blocks to veto
    const weak = decide(three({ netT: 1.2, p: 0.115 }));
    expect(weak[0]!.failed).toContain("t");
    expect(weak[0]!.failed).toContain("bh");
  });
  it("summarise turns blocks into the figures the rule reads", () => {
    const blocks: BlockResult[] = Array.from({ length: 30 }, (_, k) => ({
      k,
      review: k,
      date: "2020-01-01",
      held: 5,
      entered: k === 0 ? 5 : 1,
      exited: 0,
      gross: 0,
      bench: 0,
      excess: 0.01 + (k % 3) * 0.002,
      turnover: k === 0 ? 1 : 0.2,
      ic: 0.05,
      era: k < 15 ? "e1" : "e2",
      regime: k % 2 === 0 ? "CALM_UP" : "SHOCK",
      spanBreaks: 0,
      noFillSkips: 0,
    }));
    const s = summarise("V1", blocks);
    expect(s.blocks).toBe(30);
    expect(s.grossMean).toBeCloseTo(0.012, 10);
    expect(s.turnoverMean).toBeCloseTo((1 + 29 * 0.2) / 30, 10);
    expect(s.netMean).toBeCloseTo(s.grossMean - 0.016 * s.turnoverMean, 10);
    expect(s.cStar).toBeCloseTo(s.grossMean / s.turnoverMean, 10);
    expect(s.cStarLower90!).toBeLessThan(s.cStar!);
    expect(s.eras.map((e) => e.label)).toEqual(["e1", "e2"]);
    expect(s.hit).toBe(1);
    const cheap = summarise("V1", blocks, 0.005);
    expect(cheap.netMean).toBeGreaterThan(s.netMean);
  });
  it("placebo pass: mean within 2 SE and a hit rate near one half", () => {
    expect(placeboPasses(mk({ grossMean: 0.001, grossSe: 0.002, hit: 0.52 })).pass).toBe(true);
    expect(placeboPasses(mk({ grossMean: 0.01, grossSe: 0.002, hit: 0.5 })).pass).toBe(false);
    expect(placeboPasses(mk({ grossMean: 0.001, grossSe: 0.002, hit: 0.7 })).pass).toBe(false);
    expect(placeboPasses(mk({ grossSe: null })).pass).toBe(false);
  });
});
