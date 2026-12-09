// @vitest-environment node
// D-1880: the take-or-skip model on picks: features, no look-ahead, the 100-closed gate, determinism, the report maths.
import { describe, expect, it } from "vitest";
import {
  META_MIN_CLOSED,
  closedBefore,
  metaFeatures,
  metaLabelReport,
  metaLine,
  pToPpm,
  ruleVersionsOf,
  scoreMeta,
  type ClosedMetaPick,
  type MetaPick,
} from "@/lib/picks/metaLabel";

const pick = (o: Partial<MetaPick> = {}): MetaPick => ({
  d: "2031-01-10",
  profile: "balanced",
  rank: 1,
  code: "AAA",
  family: "F1",
  ruleVersion: "F1.v1",
  referenceMicro: 10_000_000n,
  stopMicro: 9_200_000n,
  aimMicro: 11_000_000n,
  nSimilar: 50,
  regime: "RISK-ON",
  relReturn5: null,
  turnover: null,
  ml1: null,
  usMovePpm: null,
  ...o,
});

/** n closed picks; the winners have a wide aim (aim distance 20 %), the losers a narrow one (5 %). */
function closed(n: number, exitAfter = "2031-01-20"): ClosedMetaPick[] {
  return Array.from({ length: n }, (_, i) => {
    const win = i % 2 === 0;
    return {
      ...pick({
        d: `2030-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 27) + 1).padStart(2, "0")}`,
        rank: (i % 9) + 1,
        profile: `p${i}`,
        code: `C${i}`,
        aimMicro: win ? 12_000_000n : 10_500_000n,
      }),
      exitD: exitAfter,
      netMicro: win ? 50_000n : -30_000n,
    };
  });
}

describe("metaFeatures (D-1880)", () => {
  it("has a fixed order: families, rule version, regimes, aim %, stop %, n_similar, relReturn5, turnover, ML1, US move", () => {
    const f = metaFeatures(pick({ family: "F2" }), ["F1.v1", "F2.v1"]);
    expect(f.slice(0, 6)).toEqual([0, 1, 0, 0, 0, 0]); // F1..F6
    expect(f[6]).toBe(0); // "F1.v1" is index 0 of the sorted versions
    expect(f.slice(7, 11)).toEqual([0, 0, 1, 0]); // SHOCK, RISK-OFF, RISK-ON, NEUTRAL
    expect(f[11]).toBeCloseTo(0.1, 12); // aim distance
    expect(f[12]).toBeCloseTo(0.08, 12); // stop distance
    expect(f[13]).toBe(50);
    expect(f.slice(14).every(Number.isNaN)).toBe(true); // not stored: missing, never filled
  });
  it("uses the stored ML1 percentile and US move when given, and marks an unknown regime or version missing", () => {
    const f = metaFeatures(pick({ ml1: 83, usMovePpm: -21_000, regime: null, ruleVersion: "X" }), [
      "F1.v1",
    ]);
    expect(f[6]).toBeNaN();
    expect(f.slice(7, 11).every(Number.isNaN)).toBe(true);
    expect(f[16]).toBe(83);
    expect(f[17]).toBe(-21_000);
  });
  it("orders rule versions as a sorted distinct list", () => {
    expect(
      ruleVersionsOf([pick({ ruleVersion: "B" }), pick({ ruleVersion: "A" }), pick()]),
    ).toEqual(["A", "B", "F1.v1"]);
  });
});

describe("scoreMeta (D-1880)", () => {
  it("waits under 100 closed picks and says how many are closed", () => {
    const s = scoreMeta(closed(META_MIN_CLOSED - 1), [pick()], "2031-02-01");
    expect(s).toEqual({ status: "waiting", closed: 99 });
    expect(metaLine(s, 1)).toBe("waiting: 99 closed");
  });
  it("counts only picks closed BEFORE the night (no look-ahead): an exit on the night itself is not used", () => {
    const all = closed(120, "2031-02-01");
    expect(scoreMeta(all, [pick()], "2031-02-01")).toEqual({ status: "waiting", closed: 0 });
    expect(closedBefore(all, "2031-02-02")).toHaveLength(120);
    const mixed = [...closed(100, "2031-01-20"), ...closed(30, "2031-03-01")];
    expect(scoreMeta(mixed, [pick()], "2031-02-01")).toMatchObject({
      status: "scored",
      closed: 100,
    });
  });
  it("the label of a training pick is its closed result after costs above zero", () => {
    // a wide aim wins and a narrow one loses: the model should rank the wide one higher
    const s = scoreMeta(
      closed(120),
      [pick({ aimMicro: 12_000_000n }), pick({ aimMicro: 10_500_000n })],
      "2031-02-01",
    );
    expect(s.status).toBe("scored");
    if (s.status === "scored") {
      expect(s.p[0]).toBeGreaterThan(0.5);
      expect(s.p[1]).toBeLessThan(0.5);
      expect(s.p.every((p) => p >= 0 && p <= 1)).toBe(true);
    }
  });
  it("is deterministic and independent of the input order", () => {
    const rows = closed(130);
    const a = scoreMeta(rows, [pick()], "2031-02-01");
    expect(scoreMeta([...rows], [pick()], "2031-02-01")).toEqual(a);
    expect(scoreMeta([...rows].reverse(), [pick()], "2031-02-01")).toEqual(a);
  });
  it("a later-closing pick changes nothing for an earlier night", () => {
    const base = closed(110, "2031-01-20");
    const a = scoreMeta(base, [pick()], "2031-02-01");
    const withFuture = [...base, ...closed(40, "2031-02-15")];
    expect(scoreMeta(withFuture, [pick()], "2031-02-01")).toEqual(a);
  });
  it("stores a probability as parts per million", () => {
    expect(pToPpm(0.123456789)).toBe(123_457);
    expect(metaLine({ status: "scored", closed: 120, p: [0.5] }, 1)).toBe(
      "scored: 1 picks, 120 closed",
    );
  });
});

describe("metaLabelReport (D-1880)", () => {
  const r = (p: number, win: boolean, regime: string | null) => ({ p, win, regime });
  it("gives coverage and hit rate of taken against all picks, overall and per regime", () => {
    const rep = metaLabelReport([
      r(0.9, true, "RISK-ON"),
      r(0.6, false, "RISK-ON"),
      r(0.5, true, "RISK-ON"), // 0.5 is taken
      r(0.2, false, "RISK-ON"),
      r(0.8, true, "RISK-OFF"),
      r(0.1, true, "RISK-OFF"),
      r(0.3, false, null),
    ]);
    expect(rep.all).toEqual({
      n: 7,
      taken: 4,
      coveragePct: 57,
      hitAllPct: 57, // 4 wins of 7
      hitTakenPct: 75, // wins among the 4 taken: 3
    });
    expect([...rep.byRegime.keys()]).toEqual(["RISK-OFF", "RISK-ON", "unknown"]);
    expect(rep.byRegime.get("RISK-ON")).toEqual({
      n: 4,
      taken: 3,
      coveragePct: 75,
      hitAllPct: 50,
      hitTakenPct: 67,
    });
    expect(rep.byRegime.get("RISK-OFF")).toEqual({
      n: 2,
      taken: 1,
      coveragePct: 50,
      hitAllPct: 100,
      hitTakenPct: 100,
    });
    expect(rep.byRegime.get("unknown")).toEqual({
      n: 1,
      taken: 0,
      coveragePct: 0,
      hitAllPct: 0,
      hitTakenPct: null,
    });
  });
  it("is empty-safe", () => {
    expect(metaLabelReport([]).all).toEqual({
      n: 0,
      taken: 0,
      coveragePct: 0,
      hitAllPct: null,
      hitTakenPct: null,
    });
  });
});
