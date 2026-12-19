// @vitest-environment node
// D-1887: the label-horizon sweep, over a stubbed evaluate(spec).
import { describe, expect, it } from "vitest";
import { horizonSweep, LABEL_HORIZONS, type HorizonSpec } from "@/lib/scores/mlResearch";
import { scopedPrng, uniform01 } from "@/lib/stats/rng";

function series(scope: string, n: number, drift: number): number[] {
  const rng = scopedPrng(scope);
  return Array.from({ length: n }, () => uniform01(rng) - 0.5 + drift);
}

describe("horizonSweep", () => {
  it("runs 3, 5, 10 and 20 with purge and embargo at least the horizon", () => {
    const seen: HorizonSpec[] = [];
    const r = horizonSweep({
      evaluate: (spec) => {
        seen.push(spec);
        return { sharpe: 0.1, deflatedSharpe: 0.5, series: series(`h${spec.horizon}`, 60, 0) };
      },
    });
    expect(seen.map((s) => s.horizon)).toEqual([...LABEL_HORIZONS]);
    for (const s of seen) {
      expect(s.purge).toBeGreaterThanOrEqual(s.horizon);
      expect(s.embargo).toBeGreaterThanOrEqual(s.horizon);
    }
    expect(r.horizons).toHaveLength(4);
    expect(r.horizons[0]).toMatchObject({ horizon: 3, nights: 60, deflatedSharpe: 0.5 });
  });

  it("reports PBO over the horizons; pure noise sits near one half", () => {
    const r = horizonSweep({
      evaluate: (spec) => ({
        sharpe: 0,
        deflatedSharpe: 0.1,
        series: series(`noise${spec.horizon}`, 200, 0),
      }),
    });
    expect(r.pbo.status).toBe("ok");
    if (r.pbo.status === "ok") {
      expect(r.pbo.variants).toBe(4);
      expect(r.pbo.pbo).toBeGreaterThan(0.2);
      expect(r.pbo.pbo).toBeLessThan(0.8);
    }
  });

  it("a horizon with a real edge in every block gives a low PBO", () => {
    const r = horizonSweep({
      evaluate: (spec) => ({
        sharpe: 1,
        deflatedSharpe: 0.99,
        series: series(`edge${spec.horizon}`, 200, spec.horizon === 10 ? 0.4 : 0),
      }),
    });
    expect(r.pbo.status === "ok" && r.pbo.pbo).toBeLessThan(0.1);
  });

  it("cuts to the shortest series, takes custom horizons and says n/a when too short", () => {
    const r = horizonSweep({
      horizons: [5, 10],
      evaluate: (spec) => ({
        sharpe: 0,
        deflatedSharpe: 0,
        series: series(`s${spec.horizon}`, spec.horizon === 5 ? 50 : 8, 0),
      }),
    });
    expect(r.horizons.map((h) => h.nights)).toEqual([50, 8]);
    expect(r.pbo.status).toBe("n/a");
  });
});
