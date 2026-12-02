// @vitest-environment node
// D-1866 momentum crash filter: the scale, the as-of regime lookup (no look-ahead), the pick generator
// halving the size of trend and breakout picks on a RISK-OFF night, the stored-regime reader. ZZ data.
import type { Client } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generatePicks, sizeForAmount, type GenerateContext } from "@/lib/picks/generate";
import {
  isMomentumPick,
  momentumScale,
  regimeAsOf,
  RISK_OFF_BASED_ON,
} from "@/lib/picks/momentumScale";
import { loadRegimeLabel, loadRegimeRows } from "@/lib/picks/regimeLoad";
import type { PickInput, UniverseCode } from "@/lib/picks/types";
import { cleanupTempDbs } from "../db/helpers";
import { params, world } from "./harness";

const D = "2030-03-22"; // a Friday

describe("momentumScale (D-1866)", () => {
  it("RISK-OFF is 1/2; every other label, unknown, null and undefined are 1", () => {
    expect(momentumScale("RISK-OFF")).toEqual({ num: 1n, den: 2n });
    for (const l of ["RISK-ON", "NEUTRAL", "SHOCK", "unknown", "", null, undefined]) {
      const s = momentumScale(l);
      expect(s.num).toBe(s.den);
    }
  });

  it("applies to rule versions starting SL and to family F1 only", () => {
    expect(isMomentumPick("F1", "SL.v1")).toBe(true);
    expect(isMomentumPick("F1", "F1.v1")).toBe(true);
    expect(isMomentumPick("F3", "SL.v2")).toBe(true);
    expect(isMomentumPick("F3", "F3.v1")).toBe(false);
    expect(isMomentumPick("F4", "CAND.v1")).toBe(false);
  });
});

describe("regimeAsOf (no look-ahead)", () => {
  const rows = [
    { d: "2030-03-18", state: "RISK-ON" },
    { d: "2030-03-20", state: "RISK-OFF" },
    { d: "2030-03-25", state: "NEUTRAL" },
  ];
  it("takes the row for D or the latest before it, never one dated after", () => {
    expect(regimeAsOf(rows, "2030-03-20")).toBe("RISK-OFF");
    expect(regimeAsOf(rows, "2030-03-22")).toBe("RISK-OFF");
    expect(regimeAsOf(rows, "2030-03-17")).toBeNull();
    expect(regimeAsOf([], D)).toBeNull();
  });
  it("strictly before: the row of the day itself is not used", () => {
    expect(regimeAsOf(rows, "2030-03-20", true)).toBe("RISK-ON");
    expect(regimeAsOf(rows, "2030-03-18", true)).toBeNull();
  });
});

function mk(over: Partial<PickInput> & { code: string }): PickInput {
  return {
    signalId: `sig:${over.code}`,
    cardId: `card:${over.code}`,
    family: "F1",
    ruleVersion: "SL.v1",
    variant: "S",
    tier: "U3",
    rankScore: "5/1",
    label: "UNVALIDATED",
    referenceMicro: 10_000_000n,
    stopMicro: 9_200_000n,
    advValueMicro: 5_000_000_000n,
    vol: 0.01,
    scenario: { n: 87, badPpm: -60_000, typicalPpm: 30_000, goodPpm: 110_000 },
    aimReachPpm: 400_000,
    holdMedianSessions: 15,
    medianDropPpm: 50_000,
    factors: [],
    basedOn: ["a", "b", "c"],
    ...over,
  };
}
const universe: UniverseCode[] = [
  { code: "ZZ01", tier: "U3", vol: 0.01 },
  { code: "ZZ02", tier: "U3", vol: 0.02 },
  { code: "ZZ03", tier: "U3", vol: 0.03 },
];
const ctx = (over: Partial<GenerateContext> = {}): GenerateContext => ({
  market: "AU",
  d: D,
  calendar: [],
  picks: params.picks,
  universe,
  createdAt: "2030-03-22T07:00:00.000Z",
  ...over,
});
const inputs = (): PickInput[] => [
  mk({ code: "ZZ01", rankScore: "9/1" }), // shortlist (SL.v1, family F1)
  mk({ code: "ZZ02", rankScore: "8/1", ruleVersion: "F1.v1" }), // breakout family
  mk({ code: "ZZ03", rankScore: "7/1", family: "F3", ruleVersion: "F3.v1" }), // not momentum
];
const byCode = (ps: ReturnType<typeof generatePicks>, profile = "aggressive") =>
  new Map(ps.filter((p) => p.profile === profile).map((p) => [p.code, p]));

describe("generatePicks on a RISK-OFF night (D-1866)", () => {
  const full = byCode(generatePicks(inputs(), ctx()));
  const off = byCode(generatePicks(inputs(), ctx({ regime: "RISK-OFF" })));

  it("halves the size and the risk of SL and F1 picks, exactly as sizeForAmount with the 1/2 scale", () => {
    const spec = params.picks.profiles.aggressive!;
    const caps = {
      maxPct: String(spec.maxPctPerPick),
      riskPct: String(spec.riskPctPerPick),
      amountMicro: BigInt(params.picks.portfolioAmounts.aggressive!) * 1_000_000n,
    };
    for (const code of ["ZZ01", "ZZ02"]) {
      const a = full.get(code)!;
      const b = off.get(code)!;
      const buyMax = a.buyMaxMicro;
      const expected = sizeForAmount(caps, buyMax, buyMax - a.stopMicro, { num: 1n, den: 2n })!;
      expect(b.sizeMicro).toBe(expected.size);
      expect(b.riskMicro).toBe(expected.risk);
      expect(b.sizeMicro * 2n).toBeLessThanOrEqual(a.sizeMicro);
      expect(b.sizeMicro * 100n).toBeGreaterThan(a.sizeMicro * 49n);
      expect(b.basedOn).toContain(RISK_OFF_BASED_ON);
      expect(b.basedOn.length).toBeLessThanOrEqual(3);
      expect(b.pickSha).not.toBe(a.pickSha); // the hash covers the size
    }
  });

  it("leaves a non-momentum pick unchanged, and publishes every pick (nothing is blocked)", () => {
    expect(off.get("ZZ03")).toEqual(full.get("ZZ03"));
    expect([...off.keys()].sort()).toEqual([...full.keys()].sort());
  });

  it("a missing, null, unknown or other regime leaves everything unchanged", () => {
    for (const regime of [undefined, null, "unknown", "NEUTRAL", "RISK-ON"]) {
      expect(generatePicks(inputs(), ctx({ regime }))).toEqual(generatePicks(inputs(), ctx()));
    }
  });

  it("keeps the rerun path consistent: appended picks use the same scale", () => {
    const existing = new Map([["aggressive", [{ rank: 1, code: "ZZ09", family: "F5" }]]]);
    const rerun = byCode(generatePicks(inputs(), ctx({ regime: "RISK-OFF", existing })));
    expect(rerun.get("ZZ01")!.sizeMicro).toBe(off.get("ZZ01")!.sizeMicro);
    expect(rerun.get("ZZ03")!.sizeMicro).toBe(full.get("ZZ03")!.sizeMicro);
  });
});

describe("the stored regime reader (D-1866)", () => {
  let db: Client;
  beforeAll(async () => {
    ({ db } = await world());
    const reg = (d: string, state: string, version = 1) =>
      db.execute({
        sql: `INSERT INTO regime_daily (market, d, version, close_micro, raw_state, state, exit_streak)
              VALUES ('AU', ?, ?, 1, ?, ?, 0)`,
        args: [d, version, state, state],
      });
    await reg("2030-03-20", "RISK-ON");
    await reg("2030-03-21", "RISK-OFF");
    await reg("2030-03-21", "NEUTRAL", 2); // the newest version of the day wins
    await reg("2030-03-25", "RISK-OFF"); // after D: never used for D
  });
  afterAll(cleanupTempDbs);

  it("gives the row for D or the latest before it, newest version, never a later row", async () => {
    expect(await loadRegimeLabel(db, "AU", "2030-03-21")).toBe("NEUTRAL");
    expect(await loadRegimeLabel(db, "AU", D)).toBe("NEUTRAL");
    expect(await loadRegimeLabel(db, "AU", "2030-03-20")).toBe("RISK-ON");
    expect(await loadRegimeLabel(db, "AU", "2030-03-19")).toBeNull();
    expect(await loadRegimeLabel(db, "AU", "2030-06-01")).toBeNull(); // stale: no recent row
    expect(await loadRegimeLabel(db, "NZ", D)).toBeNull();
  });

  it("loads the window rows once, one per day, oldest first", async () => {
    expect(await loadRegimeRows(db, "AU", "2030-03-20", "2030-03-22")).toEqual([
      { d: "2030-03-20", state: "RISK-ON" },
      { d: "2030-03-21", state: "NEUTRAL" },
    ]);
  });
});
