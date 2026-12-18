// D-1905 step 4: the pre-registered confirmation core. Known answers for Newey-West, a planted signal
// passes, pure noise does not (and its BH family stays fixed), money is net of turnover cost, eras and
// regimes veto as registered.
import { describe, expect, it } from "vitest";
import {
  neweyWest,
  nightObservation,
  preregVerdicts,
  type NightObs,
  type PreregSpec,
} from "@/lib/cortex/learn/prereg";
import { scopedPrng } from "@/lib/stats/rng";
import { normal } from "./fixtures";

const SPEC: PreregSpec = {
  id: "test",
  measures: [
    { angleId: "SIG", horizon: 20, orientation: 1 },
    { angleId: "NOISE", horizon: 20, orientation: 1 },
  ],
  familySize: 5,
  window: { from: "2022-01-01", to: "2026-05-19" },
  eras: [
    { label: "2022", from: "2022-01-01", to: "2022-12-31" },
    { label: "2023-24", from: "2023-01-01", to: "2024-12-31" },
    { label: "2025-26", from: "2025-01-01", to: "2026-05-19" },
  ],
  q: 0.05,
  tMin: 3,
  moneyTMin: 1.65,
  moneyEras: 2,
  costRoundTrip: 0.016,
  winsorQ: 0.01,
  minCodes: 20,
  regimeVetoT: -2,
  regimeMinNights: 30,
};

function days(n: number): string[] {
  const out: string[] = [];
  const t = new Date(Date.UTC(2022, 0, 3));
  while (out.length < n) {
    if (t.getUTCDay() !== 0 && t.getUTCDay() !== 6) out.push(t.toISOString().slice(0, 10));
    t.setUTCDate(t.getUTCDate() + 1);
  }
  return out;
}

/** AR(1)-ish overlapping series like a 20-day IC: a moving sum of 20 daily shocks. */
function series(
  seed: string,
  mu: number,
  sd: number,
  money: number,
  regime = "NEUTRAL",
): NightObs[] {
  const prng = scopedPrng(seed);
  const shocks = Array.from({ length: 1100 + 20 }, () => normal(prng));
  return days(1100).map((d, i) => {
    let s = 0;
    for (let j = 0; j < 20; j++) s += shocks[i + j]!;
    const x = mu + (sd * s) / Math.sqrt(20);
    return {
      d,
      ic: x,
      grossMoney: money + 0.01 * (s / Math.sqrt(20)),
      turnover: 0.2,
      netMoney: money - 0.016 * 0.2 + 0.01 * (s / Math.sqrt(20)),
      regime,
      n: 250,
    };
  });
}

describe("Newey-West", () => {
  it("lag 0 is the plain t; overlapping data shrinks the t once the lag covers the overlap", () => {
    const xs = [1, 2, 3, 4, 5, 6];
    const plain = neweyWest(xs, 0)!;
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - 3.5) ** 2, 0) / 6);
    expect(plain.t).toBeCloseTo(3.5 / (sd / Math.sqrt(6)), 10);
    const ov = series("ov", 0.02, 0.1, 0.01).map((x) => x.ic);
    expect(neweyWest(ov, 19)!.t).toBeLessThan(neweyWest(ov, 0)!.t / 2);
  });
});

describe("preregVerdicts (D-1905)", () => {
  it("a strong planted measure passes everything; pure noise fails, with BH over the fixed m = 5", () => {
    const v = preregVerdicts(
      SPEC,
      new Map([
        ["SIG", series("sig", 0.06, 0.1, 0.02)],
        ["NOISE", series("noise", 0, 0.1, 0)],
      ]),
    );
    const sig = v.find((x) => x.angleId === "SIG")!;
    const noise = v.find((x) => x.angleId === "NOISE")!;
    expect(sig.pass).toBe(true);
    expect(sig.df).toBe(Math.floor(1100 / 20) - 1);
    expect(noise.pass).toBe(false);
    expect(noise.failed).toContain("t");
    // the adjusted p uses m = 5 (three unregistered slots count as p = 1), never m = 2
    expect(sig.adjustedP).toBeGreaterThanOrEqual(sig.p * 2.5 - 1e-12);
  });

  it("money is net of the turnover cost: a 0.2 % gross edge with full turnover fails", () => {
    const s = series("cost", 0.06, 0.1, 0.002).map((x) => ({
      ...x,
      turnover: 1,
      netMoney: x.grossMoney - 0.016,
    }));
    const v = preregVerdicts(SPEC, new Map([["SIG", s]]))[0]!;
    expect(v.failed).toEqual(["money"]);
  });

  it("an era with the wrong sign, or a regime with t <= -2, fails as registered", () => {
    const s = series("era", 0.06, 0.1, 0.02).map((x) =>
      x.d >= "2023-01-01" && x.d <= "2024-12-31" ? { ...x, ic: -Math.abs(x.ic) } : x,
    );
    expect(preregVerdicts(SPEC, new Map([["SIG", s]]))[0]!.failed).toContain("eras");
    const r = series("reg", 0.06, 0.1, 0.02).map((x, i) =>
      i < 200 ? { ...x, regime: "RISK-OFF", ic: -0.08 + 0.01 * Math.sin(i) } : x,
    );
    expect(preregVerdicts(SPEC, new Map([["SIG", r]]))[0]!.failed).toContain("regime");
  });

  it("a measure with no nights counts as p = 1 and fails, never dropped from the family", () => {
    const v = preregVerdicts(SPEC, new Map([["SIG", series("sig", 0.06, 0.1, 0.02)]]));
    expect(v.find((x) => x.angleId === "NOISE")!.p).toBe(1);
    expect(v.find((x) => x.angleId === "NOISE")!.pass).toBe(false);
  });
});

describe("nightObservation (D-1905)", () => {
  it("a random-score placebo has IC ~ 0 and top excess ~ 0 over many nights", () => {
    const prng = scopedPrng("placebo");
    let ic = 0;
    let money = 0;
    const N = 300;
    for (let n = 0; n < N; n++) {
      const values = new Map<string, number>();
      const returns = new Map<string, number>();
      for (let k = 0; k < 250; k++) {
        values.set(`C${k}`, normal(prng));
        returns.set(`C${k}`, 0.05 * normal(prng) + (k === 7 ? 5 : 0)); // one outlier every night
      }
      const o = nightObservation(values, returns, null, {
        orientation: 1,
        winsorQ: 0.01,
        minCodes: 20,
        cost: 0,
      })!;
      ic += o.obs.ic;
      money += o.obs.grossMoney;
    }
    expect(Math.abs(ic / N)).toBeLessThan(0.01);
    expect(Math.abs(money / N)).toBeLessThan(0.005);
  });

  it("turnover is the share of tonight's top tenth that was not there one horizon earlier", () => {
    const values = new Map(Array.from({ length: 30 }, (_, k) => [`C${k}`, k] as const));
    const returns = new Map(
      Array.from({ length: 30 }, (_, k) => [`C${k}`, (k % 7) / 100] as const),
    );
    const o = nightObservation(values, returns, new Set(["C29", "C28", "C0"]), {
      orientation: 1,
      winsorQ: 0.01,
      minCodes: 20,
      cost: 0.016,
    })!;
    // top tenth of 30 = 3 codes: C29, C28, C27; C27 is new -> 1/3
    expect(o.obs.turnover).toBeCloseTo(1 / 3, 12);
    expect(o.obs.netMoney).toBeCloseTo(o.obs.grossMoney - 0.016 / 3, 12);
  });
});
