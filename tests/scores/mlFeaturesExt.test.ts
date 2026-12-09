// @vitest-environment node
// D-1879: the extended features (frog in the pan, residual momentum, turnover x return, calendar flags), the
// industry-relative label, the registry pinning (6 rows) and ML5/ML6 in the offline walk-forward. Synthetic bars from a
// fixed generator; no look-ahead; ML1 rows and models unchanged.
import { describe, expect, it } from "vitest";
import { addDays, isWeekend } from "@/lib/data/calendar";
import type { DayBar } from "@/lib/picks/shortlist";
import { mulberry32 } from "@/lib/picks/unprovenTrial";
import { buildHistory, windowStart } from "@/lib/scores/calendarFlags";
import { crossSection, indexBars, percentiles } from "@/lib/scores/mlFeatures";
import {
  crossSectionExt,
  EXT_WIDTH,
  frogInThePan,
  industryRelative,
  turnoverTimesReturn,
  type ExtraInputs,
} from "@/lib/scores/mlFeaturesExt";
import { trainAndRank } from "@/lib/scores/mlRanker";
import { walkForwardResearch } from "@/lib/scores/mlResearch";
import { loadCalendarHistory, loadIndustries } from "@/lib/scores/mlResearchLoad";
import { ML_LIVE, ML_TRIALS, ML_VARIANTS } from "@/lib/scores/mlVariants";

const M = 1_000_000;
const sessions = (n: number): string[] => {
  const out: string[] = [];
  for (let d = "2029-01-01"; out.length < n; d = addDays(d, 1)) if (!isWeekend(d)) out.push(d);
  return out;
};

function barsFrom(
  days: readonly string[],
  rets: readonly number[],
  vol: (i: number) => number,
): DayBar[] {
  let px = 10;
  return days.map((d, i) => {
    const prev = px;
    px *= 1 + rets[i]!;
    return {
      d,
      openMicro: BigInt(Math.round(prev * M)),
      highMicro: BigInt(Math.round(Math.max(prev, px) * 1.01 * M)),
      lowMicro: BigInt(Math.round(Math.min(prev, px) * 0.99 * M)),
      closeMicro: BigInt(Math.round(px * M)),
      volume: vol(i),
    };
  });
}

/** Companies with a steady drift plus noise, an index series and 6 industries of 10 codes. */
function world(nCodes: number, n: number, seed = 21) {
  const rand = mulberry32(seed);
  const days = sessions(n);
  const mkt = days.map(() => (rand() - 0.5) * 0.01);
  const closes = new Map<string, number>();
  let lvl = 7000;
  days.forEach((d, i) => {
    lvl *= 1 + mkt[i]!;
    closes.set(d, lvl);
  });
  const bars = new Map<string, DayBar[]>();
  const industry = new Map<string, string>();
  for (let c = 0; c < nCodes; c += 1) {
    const mu = (rand() - 0.5) * 0.006;
    const beta = 0.5 + rand();
    const rets = days.map((_, i) => mu + beta * mkt[i]! + (rand() - 0.5) * 0.02);
    const code = `C${String(c).padStart(3, "0")}`;
    bars.set(
      code,
      barsFrom(days, rets, (i) => 100_000 + Math.floor(rand() * 50_000) + i),
    );
    industry.set(code, `I${c % 6}`);
  }
  const extra: ExtraInputs = {
    indexCloses: closes,
    history: buildHistory({}),
    industry,
  };
  return { days, bars, codes: [...bars.keys()], extra, mkt };
}

describe("frogInThePan (D-1879)", () => {
  const days = sessions(300);
  it("continuous gains score low, one jump with small losses scores high, a falling stock is signed by its return", () => {
    const smooth = barsFrom(
      days,
      days.map(() => 0.001),
      () => 1,
    );
    expect(frogInThePan(smooth)).toBeCloseTo(-1, 9); // 252 up days, ret > 0: 1 x (0 - 1)
    const jump = barsFrom(
      days,
      days.map((_, i) => (i === 100 ? 0.5 : -0.0001)),
      () => 1,
    );
    expect(frogInThePan(jump.slice(0, 120))).toBeUndefined(); // fewer than 253 bars
    const r = frogInThePan(jump)!;
    expect(r).toBeGreaterThan(0.9); // the jump is before the window, 252 small losses ... ret over the window < 0
    const falling = barsFrom(
      days,
      days.map(() => -0.001),
      () => 1,
    );
    expect(frogInThePan(falling)).toBeCloseTo(-1, 9); // sign -1 x (252 down - 0) / 252 = -1
  });
});

describe("turnoverTimesReturn (D-1879)", () => {
  const days = sessions(80);
  it("is the D-1876 turnover ratio times the 5-session return, and missing with too few bars", () => {
    const vol = (i: number) => (i >= 75 ? 4000 : 1000);
    const bars = barsFrom(
      days,
      days.map((_, i) => (i >= 75 ? 0.01 : 0)),
      vol,
    );
    const r = turnoverTimesReturn(bars)!;
    const ret5 = Number(bars[79]!.closeMicro) / Number(bars[74]!.closeMicro) - 1;
    expect(r).toBeCloseTo(4 * ret5, 9);
    expect(turnoverTimesReturn(bars.slice(0, 60))).toBeUndefined();
  });
});

describe("industryRelative (D-1879, ML6 label)", () => {
  const codes = ["A1", "A2", "A3", "A4", "A5", "B1", "B2", "B3", "B4", "B5", "C1", "C2", "U1"];
  const rets = [0.1, 0.11, 0.12, 0.13, 0.14, 0.0, 0.01, 0.02, 0.03, 0.05, 0.2, 0.0, 0.07];
  const industry = new Map(codes.slice(0, 12).map((c) => [c, c[0]!]));
  const rel = industryRelative(codes, rets, industry);

  it("subtracts the industry median when the industry has 5 labelled codes, else the median of all", () => {
    expect(rel[4]).toBeCloseTo(0.14 - 0.12, 12); // A: median 0.12
    expect(rel[9]).toBeCloseTo(0.05 - 0.02, 12); // B: median 0.02
    const broad = [...rets].sort((a, b) => a - b)[6]!; // 13 values: the 7th
    expect(rel[10]).toBeCloseTo(0.2 - broad, 12); // C has 2 codes: the broad median
    expect(rel[12]).toBeCloseTo(0.07 - broad, 12); // unknown industry: the broad median
  });

  it("changes the order: the best code of the weak industry beats the best of the strong one", () => {
    const market = percentiles(codes, rets);
    const byIndustry = percentiles(codes, rel);
    expect(market[4]!).toBeGreaterThan(market[9]!);
    expect(byIndustry[9]!).toBeGreaterThan(byIndustry[4]!);
  });

  it("keeps NaN as NaN and the broad median ignores it", () => {
    const r = industryRelative(["A", "B", "C"], [0.1, NaN, 0.3], new Map());
    expect(Number.isNaN(r[1]!)).toBe(true);
    expect(r[0]).toBeCloseTo(0.1 - 0.2, 12);
  });
});

describe("crossSectionExt (D-1879)", () => {
  const w = world(30, 300);
  const idx = indexBars(w.bars);
  const t = w.days[280]!;

  it("keeps the six ML1 columns and the label exactly, adds five columns in range", () => {
    const base = crossSection(idx, w.codes, t, [], true);
    const ext = crossSectionExt(idx, w.codes, t, [], true, w.extra, "market");
    expect(ext.codes).toEqual(base.codes);
    expect(ext.y).toEqual(base.y);
    expect(ext.x.map((r) => r.slice(0, 6))).toEqual(base.x);
    for (const row of ext.x) {
      expect(row.length).toBe(EXT_WIDTH);
      for (const v of row.slice(6, 9)) {
        expect(Number.isNaN(v) || (v >= 0 && v <= 1)).toBe(true);
      }
      expect(row[9]).toBe(0);
      expect(row[10]).toBe(0);
    }
  });

  it("residual momentum: the code with an idiosyncratic run-up ranks top, turnover x return ranks the spike", () => {
    const days = sessions(300);
    const rand = mulberry32(5);
    const mkt = days.map(() => (rand() - 0.5) * 0.01);
    const closes = new Map<string, number>();
    let lvl = 7000;
    days.forEach((d, i) => {
      lvl *= 1 + mkt[i]!;
      closes.set(d, lvl);
    });
    const bars = new Map<string, DayBar[]>();
    for (let c = 0; c < 12; c += 1) {
      const eps = days.map(() => (rand() - 0.5) * 0.004);
      const rets = days.map(
        (_, i) =>
          mkt[i]! + eps[i]! + (c === 0 && i > 236 ? 0.004 : 0) + (c === 1 && i >= 295 ? 0.012 : 0),
      );
      bars.set(
        `K${String(c).padStart(2, "0")}`,
        barsFrom(days, rets, (i) => (c === 1 && i >= 295 ? 8000 : 1000 + (i % 7))),
      );
    }
    const x = crossSectionExt(
      indexBars(bars),
      [...bars.keys()],
      days[299]!,
      [],
      false,
      { indexCloses: closes, history: buildHistory({}), industry: new Map() },
      "market",
    );
    const row = (code: string) => x.x[x.codes.indexOf(code)]!;
    expect(row("K00")[6]).toBe(1); // residual momentum percentile
    expect(row("K01")[8]).toBe(1); // turnover x 5-session return percentile
  });

  it("calendar flags enter as 0/1 from the history", () => {
    const code = w.codes[3]!;
    const extra: ExtraInputs = {
      ...w.extra,
      history: buildHistory({
        div: new Map([[code, [addDays(windowStart(t, []), -365)]]]),
        results: new Map([[code, [addDays(windowStart(t, []), -182)]]]),
      }),
    };
    const x = crossSectionExt(idx, w.codes, t, [], false, extra, "market");
    const i = x.codes.indexOf(code);
    expect(x.x[i]!.slice(9)).toEqual([1, 1]);
    expect(x.x[(i + 1) % x.codes.length]!.slice(9)).toEqual([0, 0]);
  });

  it("uses no data after t: changing later bars, index closes and history leaves the row at t alone", () => {
    const a = crossSectionExt(idx, w.codes, t, [], false, w.extra, "market");
    const later = new Map<string, DayBar[]>();
    for (const [c, list] of w.bars) {
      later.set(
        c,
        list.map((b, i) =>
          i > 280
            ? { ...b, closeMicro: b.closeMicro * 3n, openMicro: b.openMicro * 2n, volume: 1 }
            : b,
        ),
      );
    }
    const closes = new Map(w.extra.indexCloses);
    for (const d of w.days.slice(281)) closes.set(d, 1);
    const hist = buildHistory({
      div: new Map(w.codes.map((c) => [c, [addDays(t, 1), addDays(t, 100)]])),
      results: new Map(w.codes.map((c) => [c, [addDays(t, 2)]])),
    });
    const b = crossSectionExt(
      indexBars(later),
      w.codes,
      t,
      [],
      false,
      { ...w.extra, indexCloses: closes, history: hist },
      "market",
    );
    expect(b.x).toEqual(a.x);
    expect(b.codes).toEqual(a.codes);
  });

  it("the industry label ranks within t by the industry-relative return", () => {
    const m = crossSectionExt(idx, w.codes, t, [], true, w.extra, "market");
    const r = crossSectionExt(idx, w.codes, t, [], true, w.extra, "industry");
    expect(r.x).toEqual(m.x);
    const rets = m.codes.map((c) => {
      const b = w.bars.get(c)!;
      const i = w.days.indexOf(t);
      return Number(b[i + 5]!.closeMicro) / Number(b[i + 1]!.openMicro) - 1;
    });
    const expected = percentiles(m.codes, industryRelative(m.codes, rets, w.extra.industry));
    r.y.forEach((v, i) => expect(v).toBeCloseTo(expected[i]!, 12));
    expect(r.y).not.toEqual(m.y);
  });
});

describe("registry (D-1879)", () => {
  it("has 6 rows with unique ids; ML1 to ML4 are exactly as registered; ML5 and ML6 are appended", () => {
    expect(ML_VARIANTS.map((v) => v.id)).toEqual(["ML1", "ML2", "ML3", "ML4", "ML5", "ML6"]);
    expect(new Set(ML_VARIANTS.map((v) => v.id)).size).toBe(6);
    expect(ML_TRIALS).toBe(6);
    const params = (i: number) => {
      const v = ML_VARIANTS[i]!;
      return [v.trees, v.depth, v.learningRate, v.minLeaf];
    };
    expect(params(0)).toEqual([60, 3, 0.1, 50]);
    expect(params(1)).toEqual([60, 2, 0.1, 50]);
    expect(params(2)).toEqual([60, 4, 0.1, 50]);
    expect(params(3)).toEqual([120, 3, 0.05, 50]);
    for (const i of [0, 1, 2, 3]) {
      expect(ML_VARIANTS[i]!.features).toBeUndefined();
      expect(ML_VARIANTS[i]!.label).toBeUndefined();
    }
    expect(params(4)).toEqual(params(0));
    expect(params(5)).toEqual(params(0));
    expect(ML_VARIANTS[4]!.features).toBe("ext");
    expect(ML_VARIANTS[4]!.label).toBeUndefined();
    expect(ML_VARIANTS[5]!.features).toBe("ext");
    expect(ML_VARIANTS[5]!.label).toBe("industry");
    expect(ML_LIVE.id).toBe("ML1");
  });
});

describe("ML5 and ML6 offline (D-1879)", () => {
  const w = world(60, 345);
  const nights = [329, 333].map((i) => w.days[i]!);
  const ext = ML_VARIANTS.slice(4);

  it("walkForwardResearch runs both deterministically on a small synthetic set", () => {
    const o = { codes: w.codes, bars: w.bars, calendar: [], nights, variants: ext, extra: w.extra };
    const r = walkForwardResearch(o);
    expect(r.nTrials).toBe(6);
    expect(r.variants.map((v) => v.id)).toEqual(["ML5", "ML6"]);
    for (const v of r.variants) {
      expect(v.nights).toBe(2);
      expect(Number.isFinite(v.meanSpread)).toBe(true);
      expect(v.deflatedSharpe).toBeGreaterThanOrEqual(0);
      expect(v.deflatedSharpe).toBeLessThanOrEqual(1);
    }
    expect(walkForwardResearch(o)).toEqual(r);
  }, 120_000);

  it("ML5 and ML6 differ in the label only; an ext variant without extra inputs throws", () => {
    const idx = indexBars(w.bars);
    const a = trainAndRank({
      variant: ext[0]!,
      d: nights[0]!,
      codes: w.codes,
      index: idx,
      calendar: [],
      extra: w.extra,
    })!;
    const b = trainAndRank({
      variant: ext[1]!,
      d: nights[0]!,
      codes: w.codes,
      index: idx,
      calendar: [],
      extra: w.extra,
    })!;
    expect(a.ranking.trainRows).toBe(b.ranking.trainRows);
    expect(JSON.stringify(a.model)).not.toBe(JSON.stringify(b.model));
    expect(() =>
      trainAndRank({ variant: ext[0]!, d: nights[0]!, codes: w.codes, index: idx, calendar: [] }),
    ).toThrow(/extra/);
  }, 120_000);

  it("ML1 is unchanged: the same model with or without the extra inputs and a shared cache", () => {
    const idx = indexBars(w.bars);
    const plain = trainAndRank({ d: nights[0]!, codes: w.codes, index: idx, calendar: [] })!;
    const cache = new Map();
    trainAndRank({
      variant: ext[0]!,
      d: nights[0]!,
      codes: w.codes,
      index: idx,
      calendar: [],
      extra: w.extra,
      cache,
    });
    const again = trainAndRank({
      d: nights[0]!,
      codes: w.codes,
      index: idx,
      calendar: [],
      extra: w.extra,
      cache,
    })!;
    expect(JSON.stringify(again.model)).toBe(JSON.stringify(plain.model));
    expect([...again.ranking.ranks]).toEqual([...plain.ranking.ranks]);
    expect(plain.model.trees.length).toBeGreaterThan(0);
  }, 120_000);
});

describe("offline loader (D-1879)", () => {
  it("chunks the codes at 200, bounds every read, never uses OFFSET, pages by key", async () => {
    const calls: { sql: string; args: unknown[] }[] = [];
    const db = {
      execute: async (q: { sql: string; args: unknown[] }) => {
        calls.push(q);
        return { rows: [] };
      },
    };
    const codes = Array.from({ length: 450 }, (_, i) => `X${i}`);
    const h = await loadCalendarHistory(db as never, {
      market: "AU",
      codes,
      from: "2029-01-01",
      to: "2029-12-31",
    });
    expect(h.div.size).toBe(0);
    expect(calls.length).toBe(6); // 3 chunks x (dividends, results)
    for (const c of calls) {
      expect(c.sql).not.toMatch(/OFFSET/i);
      expect(c.sql).toMatch(/LIMIT/);
      expect((c.sql.match(/\?/g) ?? []).length).toBe(c.args.length);
      expect(c.args.length).toBeLessThanOrEqual(200 + 6);
    }
    calls.length = 0;
    await loadIndustries(db as never, { market: "AU", codes });
    expect(calls.length).toBe(3);
  });

  it("collects dividend ex-dates and results day 0s per code, ascending", async () => {
    const db = {
      execute: async (q: { sql: string }) =>
        q.sql.includes("vendor_action")
          ? {
              rows: [
                { code: "AAA", ex_date: "2029-03-01" },
                { code: "AAA", ex_date: "2028-03-01" },
              ],
            }
          : { rows: [{ code: "AAA", day0_d: "2028-08-20" }] },
    };
    const h = await loadCalendarHistory(db as never, {
      market: "AU",
      codes: ["AAA"],
      from: "2029-01-01",
      to: "2029-12-31",
    });
    expect(h.div.get("AAA")).toEqual(["2028-03-01", "2029-03-01"]);
    expect(h.results.get("AAA")).toEqual(["2028-08-20"]);
  });
});
