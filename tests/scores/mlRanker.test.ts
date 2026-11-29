// @vitest-environment node
// D-1868: the point-in-time features, the walk-forward ranker (purge, embargo, no look-ahead, determinism, runtime)
// and the offline research. Synthetic bars from a fixed generator, synthetic dates.
import { describe, expect, it } from "vitest";
import { addDays, isWeekend } from "@/lib/data/calendar";
import { nthSessionAfter } from "@/lib/picks/generate";
import type { DayBar } from "@/lib/picks/shortlist";
import { mulberry32 } from "@/lib/picks/unprovenTrial";
import { crossSection, indexBars, percentiles, sessionsBetween } from "@/lib/scores/mlFeatures";
import { ML_EMBARGO, ML_TRAIN_DATES, trainAndRank, trainingDates } from "@/lib/scores/mlRanker";
import { walkForwardResearch } from "@/lib/scores/mlResearch";
import { ML_VARIANTS } from "@/lib/scores/mlVariants";

const START = "2029-01-01";
const sessions = (n: number): string[] => {
  const out: string[] = [];
  for (let d = START; out.length < n; d = addDays(d, 1)) if (!isWeekend(d)) out.push(d);
  return out;
};
const M = 1_000_000;

/** `nCodes` companies over `n` sessions: each has a steady drift (so past trend predicts the next week) plus noise. */
function world(nCodes: number, n: number, seed = 11) {
  const rand = mulberry32(seed);
  const days = sessions(n);
  const bars = new Map<string, DayBar[]>();
  for (let c = 0; c < nCodes; c += 1) {
    const mu = (rand() - 0.5) * 0.006;
    let px = 5 + rand() * 20;
    const list: DayBar[] = [];
    days.forEach((d, i) => {
      const prev = px;
      px *= 1 + mu + (rand() - 0.5) * 0.03;
      list.push({
        d,
        openMicro: BigInt(Math.round(prev * M)),
        highMicro: BigInt(Math.round(Math.max(prev, px) * 1.01 * M)),
        lowMicro: BigInt(Math.round(Math.min(prev, px) * 0.99 * M)),
        closeMicro: BigInt(Math.round(px * M)),
        volume: 100_000 + Math.floor(rand() * 50_000) + i,
      });
    });
    bars.set(`C${String(c).padStart(3, "0")}`, list);
  }
  return { days, bars, codes: [...bars.keys()] };
}

describe("percentiles", () => {
  it("ranks 0..1 with ties by code and a single value at the middle", () => {
    expect(percentiles(["b", "a", "c"], [1, 1, 5])).toEqual([1 / 2, 0, 1]);
    expect(percentiles(["x"], [3])).toEqual([0.5]);
  });
});

describe("crossSection (D-1868)", () => {
  const w = world(30, 300);
  const idx = indexBars(w.bars);
  const t = w.days[280]!;

  it("gives ranks in 0..1 per factor, skips codes with too few factors, labels from the next open", () => {
    const cs = crossSection(idx, w.codes, t, [], true);
    expect(cs.codes.length).toBe(30);
    for (const row of cs.x)
      for (const v of row) if (!Number.isNaN(v)) expect(v).toBeGreaterThanOrEqual(0);
    // 280 bars of history: mom (needs 253) is present, so every factor is present
    expect(cs.x.every((r) => r.every((v) => !Number.isNaN(v)))).toBe(true);
    expect(Math.min(...cs.y)).toBe(0);
    expect(Math.max(...cs.y)).toBe(1);
    const early = crossSection(idx, w.codes, w.days[100]!, [], false);
    expect(early.x.every((r) => Number.isNaN(r[0]!))).toBe(true); // 12-1 month trend needs 253 bars
    expect(early.x.every((r) => !Number.isNaN(r[1]!))).toBe(true);
    expect(crossSection(idx, w.codes, w.days[30]!, [], false).codes).toEqual([]); // fewer than 4 factors
  });

  it("uses bars up to t only: later bars change no feature", () => {
    const cut = new Map([...w.bars].map(([c, b]) => [c, b.slice(0, 281)] as const));
    const a = crossSection(idx, w.codes, t, [], false);
    const b = crossSection(indexBars(cut), w.codes, t, [], false);
    expect(b.x).toEqual(a.x);
  });

  it("has no label when the window is incomplete or holds a 2x jump", () => {
    const last = crossSection(idx, w.codes, w.days[299]!, [], true);
    expect(last.y.every((v) => Number.isNaN(v))).toBe(true);
    const jumped = new Map(w.bars);
    const list = [...jumped.get("C000")!];
    const i = 285; // the close of the 5th session after t
    list[i] = { ...list[i]!, closeMicro: list[i]!.closeMicro * 3n };
    jumped.set("C000", list);
    const cs = crossSection(indexBars(jumped), w.codes, t, [], true);
    expect(Number.isNaN(cs.y[cs.codes.indexOf("C000")]!)).toBe(true);
    expect(Number.isNaN(cs.y[cs.codes.indexOf("C001")]!)).toBe(false);
  });
});

describe("trainingDates (D-1868)", () => {
  const days = sessions(400);
  it("ends 10 sessions before D (purge 5 + embargo 5) and takes at most 120 dates", () => {
    const d = days[300]!;
    const t = trainingDates(days, d);
    expect(t.length).toBe(ML_TRAIN_DATES);
    expect(t[t.length - 1]).toBe(days[290]);
    expect(t[0]).toBe(days[171]);
    // the label window of the last training date ends 5 sessions before D, never touching it
    expect(nthSessionAfter(t[t.length - 1]!, 5, [])).toBe(days[295]);
    expect(ML_EMBARGO).toBe(5);
  });
  it("uses what there is when fewer than 120 exist, and nothing within 10 sessions of the start", () => {
    expect(trainingDates(days, days[50]!).length).toBe(41);
    expect(trainingDates(days, days[10]!)).toEqual([days[0]]);
    expect(trainingDates(days, days[9]!)).toEqual([]);
  });
  it("ignores sessions after D", () => {
    expect(trainingDates(days, days[300]!)).toEqual(trainingDates(days.slice(0, 301), days[300]!));
  });
});

describe("trainAndRank (D-1868)", () => {
  const w = world(80, 330);
  const d = w.days[329]!;
  const run = (bars: ReadonlyMap<string, readonly DayBar[]>) =>
    trainAndRank({ d, codes: w.codes, index: indexBars(bars), calendar: [] });

  it("ranks every company 0..100 and is exactly reproducible", () => {
    const a = run(w.bars)!;
    const b = run(w.bars)!;
    expect(a.ranking.ranks.size).toBe(80);
    expect(Math.min(...a.ranking.ranks.values())).toBe(0);
    expect(Math.max(...a.ranking.ranks.values())).toBe(100);
    expect(a.ranking.trainDates).toBe(ML_TRAIN_DATES);
    expect(a.ranking.variant).toBe("ML1");
    expect(JSON.stringify(a.model)).toBe(JSON.stringify(b.model));
    expect([...b.ranking.ranks]).toEqual([...a.ranking.ranks]);
  });

  it("is not changed by bars after D (no look-ahead)", () => {
    const more = world(80, 340);
    const cut = new Map([...more.bars].map(([c, l]) => [c, l.slice(0, 330)] as const));
    const a = trainAndRank({ d, codes: more.codes, index: indexBars(cut), calendar: [] })!;
    const b = trainAndRank({ d, codes: more.codes, index: indexBars(more.bars), calendar: [] })!;
    expect([...b.ranking.ranks]).toEqual([...a.ranking.ranks]);
    expect(JSON.stringify(b.model)).toBe(JSON.stringify(a.model));
  });

  it("is not changed by the last 9 sessions' labels: only dates up to D - 10 train", () => {
    // change the closes of sessions 321..328 by a lot; features of D (329) use them, but with the closes of
    // sessions before 320 unchanged the training rows are the same: compare the models, not the ranks
    const alt = new Map([...w.bars].map(([c, b]) => [c, b.map((x) => x)] as const));
    for (const [c, list] of alt) {
      const l = [...list];
      for (let i = 321; i <= 328; i += 1) l[i] = { ...l[i]!, openMicro: l[i]!.openMicro / 2n };
      alt.set(c, l);
    }
    const a = run(w.bars)!;
    const b = run(alt)!;
    // the labels of the last training date (session 319) end on session 324; they read the open of session 320 and the
    // close of 324, which this change leaves alone, so the trees are identical
    expect(JSON.stringify(b.model)).toBe(JSON.stringify(a.model));
  });

  it("returns null with too little history", () => {
    const short = world(80, 60);
    expect(
      trainAndRank({
        d: short.days[59]!,
        codes: short.codes,
        index: indexBars(short.bars),
        calendar: [],
      }),
    ).toBeNull();
  });

  it("finds the drift: the top fifth beats the bottom fifth on later nights", () => {
    const wide = world(80, 345);
    const idx = indexBars(wide.bars);
    let wins = 0;
    for (const i of [329, 330, 331, 332, 333]) {
      const t = wide.days[i]!;
      const r = trainAndRank({ d: t, codes: wide.codes, index: idx, calendar: [] })!;
      const rows = [...r.ranking.ranks].map(([code, rank]) => {
        const b = wide.bars.get(code)!;
        return { rank, ret: Number(b[i + 5]!.closeMicro) / Number(b[i + 1]!.openMicro) - 1 };
      });
      rows.sort((a, b) => b.rank - a.rank);
      const mean = (xs: typeof rows) => xs.reduce((a, x) => a + x.ret, 0) / xs.length;
      if (mean(rows.slice(0, 16)) > mean(rows.slice(-16))) wins += 1;
    }
    expect(wins).toBeGreaterThanOrEqual(4);
  });

  it("trains one night of about 450 companies over 120 dates in a few seconds", () => {
    const big = world(450, 330, 5);
    const t0 = performance.now();
    const r = trainAndRank({
      d: big.days[329]!,
      codes: big.codes,
      index: indexBars(big.bars),
      calendar: [],
    })!;
    const ms = performance.now() - t0;
    console.log(`D-1868 one night: ${Math.round(ms)} ms, ${r.ranking.trainRows} training rows`);
    expect(r.ranking.ranks.size).toBe(450);
    expect(ms).toBeLessThan(10_000); // measured about 3.5 s on the build machine; the margin keeps a busy runner green
  }, 30_000);
});

describe("walkForwardResearch (D-1868)", () => {
  it("evaluates every registered variant with nTrials = the registry length", () => {
    const w = world(60, 345);
    const nights = [329, 333, 337].map((i) => w.days[i]!);
    const r = walkForwardResearch({
      codes: w.codes,
      bars: w.bars,
      calendar: [],
      nights,
      variants: ML_VARIANTS.slice(0, 2),
    });
    expect(r.nTrials).toBe(ML_VARIANTS.length);
    expect(r.variants.map((v) => v.id)).toEqual(["ML1", "ML2"]);
    for (const v of r.variants) {
      expect(v.nights).toBe(3);
      expect(v.deflatedSharpe).toBeGreaterThanOrEqual(0);
      expect(v.deflatedSharpe).toBeLessThanOrEqual(1);
    }
    expect(r.varSharpe).toBeGreaterThanOrEqual(0);
    const again = walkForwardResearch({
      codes: w.codes,
      bars: w.bars,
      calendar: [],
      nights,
      variants: ML_VARIANTS.slice(0, 2),
    });
    expect(again).toEqual(r);
  }, 60_000);

  it("sessionsBetween follows the calendar", () => {
    expect(sessionsBetween("2029-01-01", "2029-01-07", [])).toEqual([
      "2029-01-01",
      "2029-01-02",
      "2029-01-03",
      "2029-01-04",
      "2029-01-05",
    ]);
  });
});
