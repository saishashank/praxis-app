// @vitest-environment node
// D-1923: the E1 flag, blocks, statistic, verdict and placebos on made-up values. No real data.
import { describe, expect, it } from "vitest";
import { alignedDivMonth, buildHistory, calendarFlags } from "@/lib/scores/calendarFlags";
import { hashUnit } from "@/lib/research/in/engine";
import * as E from "@/lib/research/e1/engine";
import type { E1Data } from "@/lib/research/e1/data";
import { exDates } from "@/lib/research/e1/data";
import { gauss } from "../risk/synth";

const T = "2029-06-01"; // a Friday: the window starts Monday 2029-06-04
const flags = (ex: string) => {
  const h = buildHistory({ div: new Map([["AAA", [ex]]]) });
  return [alignedDivMonth(h, "AAA", T, []), calendarFlags(h, "AAA", T, []).divMonth];
};

describe("the aligned flag", () => {
  it("is 335 to 365 days before the window start; the committed flag is unchanged", () => {
    expect(flags("2028-07-05")).toEqual([0, 0]); // 334 days
    expect(flags("2028-07-04")).toEqual([1, 0]); // 335
    expect(flags("2028-06-19")).toEqual([1, 1]); // 350
    expect(flags("2028-06-04")).toEqual([1, 1]); // 365
    expect(flags("2028-06-03")).toEqual([0, 1]); // 366
    expect(alignedDivMonth(buildHistory({}), "ZZZ", T, [])).toBe(0);
  });

  it("payer: an ex-date known on D within 800 days; events need a positive amount", () => {
    const n = { t: 0, d: "2029-06-01", start: "2029-06-04" };
    expect(E.isPayer(["2027-03-27"], n)).toBe(true); // 800 days
    expect(E.isPayer(["2027-03-26"], n)).toBe(false);
    expect(E.isPayer(["2029-06-04"], n)).toBe(false);
    const ts = Date.UTC(2023, 0, 5, 3) / 1000;
    expect(
      exDates({ dividends: { a: { amount: 1, date: ts }, b: { amount: 0, date: ts + 86400 } } }),
    ).toEqual(["2023-01-05"]);
    expect(exDates({})).toEqual([]);
  });
});

/** 52 blocks of 100 payers; code i is flagged in block k when (i + k) % 3 == 0. */
function world(premium: number, o: { regime?: (k: number) => "RISK-ON" | "RISK-OFF" } = {}) {
  const secs: E.Valued[] = Array.from({ length: 52 }, (_, k) => {
    const d = new Date(Date.UTC(2022, 0, 3) + k * 30 * 86_400_000).toISOString().slice(0, 10);
    return {
      t: k * 21,
      d,
      start: d,
      regime: o.regime?.(k) ?? "RISK-ON",
      values: Array.from({ length: 100 }, (_, i) => ({
        code: `C${i}`,
        ret: 0.03 * gauss(`e1|${k}|${i}`) + ((i + k) % 3 === 0 ? premium : 0),
      })),
    };
  });
  const flag: E.Flagger = (code, n) => (Number(code.slice(1)) + n.t / 21) % 3 === 0;
  return { secs, flag };
}

describe("the statistic and the verdict", () => {
  it("a planted 45 bp premium passes; no premium fails; a loss is HARM", () => {
    const up = world(0.0045);
    const pass = E.judge(E.series(up.secs, up.flag));
    expect(pass.verdict).toBe("PASS");
    expect(pass.overall.mean).toBeGreaterThan(0.002);
    const zero = world(0);
    expect(E.judge(E.series(zero.secs, zero.flag)).verdict).toBe("FAIL");
    const down = world(-0.0045);
    expect(E.judge(E.series(down.secs, down.flag)).verdict).toBe("HARM");
  });

  it("fewer than 24 blocks is INCONCLUSIVE", () => {
    const up = world(0.02);
    expect(E.judge(E.series(up.secs.slice(0, 23), up.flag)).verdict).toBe("INCONCLUSIVE");
  });

  it("needs two eras with 8 blocks, and no regime with t <= -2", () => {
    const up = world(0.0045);
    const blocks = E.series(up.secs, up.flag);
    const oneEra = blocks.map((b) => ({ ...b, d: "2023-05-05" }));
    expect(E.judge(oneEra).verdict).toBe("FAIL");
    const vetoed = blocks.map((b, i) =>
      i % 4 === 0
        ? { ...b, regime: "RISK-OFF" as const, x: -0.004 - 0.001 * hashUnit(`v${i}`) }
        : b,
    );
    const r = E.judge(vetoed);
    expect(r.regimes.find((x) => x.id === "RISK-OFF")!.t).toBeLessThan(-2);
    expect(r.verdict).toBe("FAIL");
  });

  it("clips both groups to the same cut-offs and needs 20 a side", () => {
    const values = Array.from({ length: 200 }, (_, i) => ({ code: `C${i}`, ret: 0.01 }));
    values[0] = { code: "C0", ret: 50 };
    const f = values.map((_, i) => i < 100);
    expect(E.blockDiff(values, f)).toBeCloseTo(0, 12);
    expect(
      E.blockDiff(
        values,
        values.map((_, i) => i < 19),
      ),
    ).toBeNull();
  });

  it("a charge is taken off both groups", () => {
    const values = Array.from({ length: 60 }, (_, i) => ({ code: `C${i}`, ret: 0.01 }));
    const f = values.map((_, i) => i < 30);
    const cost = (v: { code: string }) => (Number(v.code.slice(1)) < 30 ? 0.006 : 0.002);
    expect(E.blockDiff(values, f, cost)).toBeCloseTo(-0.004, 12);
    expect(E.blockDiff(values, f, () => 0.005)).toBeCloseTo(0, 12);
  });
});

describe("placebos", () => {
  const data = (n: number): E1Data => ({
    dates: [],
    phase: 0,
    codes: new Map(
      Array.from({ length: n }, (_, i) => [
        `C${i}`,
        {
          code: `C${i}`,
          ex: [`2021-${String(1 + (i % 12)).padStart(2, "0")}-10`],
          bars: new Set<number>(),
          adj: null,
        },
      ]),
    ),
  });

  it("random flags keep the night's count; a shuffle borrows one code's dates for the whole window", () => {
    const { secs, flag } = world(0);
    const random = E.randomFlagger(secs, flag, 1);
    for (const s of secs.slice(0, 5))
      expect(s.values.filter((v) => random(v.code, s)).length).toBe(
        s.values.filter((v) => flag(v.code, s)).length,
      );
    // codes 100 to 149 paid too but are never in the universe: their dates are never borrowed, so the count stays whole
    const d = data(150);
    const inside = [...d.codes.keys()].slice(0, 100);
    const shuffled = E.shuffledFlagger(secs, d, 3);
    const night = { ...secs[0]!, d: "2022-01-03", start: "2022-01-04" };
    const on = inside.filter((c) => shuffled(c, night)).length;
    expect(on).toBe(inside.filter((c) => E.alignedAt(d.codes.get(c)!.ex, night)).length);
  });
});
