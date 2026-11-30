// @vitest-environment node
// D-1874 (Owner): the strategy tiles show the real picture: what is invested (cost of the open shares),
// what those shares are worth now, the cash not invested and the total beside the starting budget.
// A masked viewer sees counts and percentages only (DAT-124).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupTempDbs } from "../db/helpers";
import { holdingOf, loadStrategies } from "@/lib/ui/loaders/strategies";
import { deps, emptyDbs, OWNER, seedPopulated, VIEWER, type Both } from "../loaders/seed";

afterAll(cleanupTempDbs);

describe("holdingOf", () => {
  it("sums invested, worth now, cash and total; the gain is on the invested money", () => {
    const h = holdingOf(
      { count: 2, cost: 120_000_000, worth: 123_400_000, total: 630_000_000, seed: 600_000_000 },
      "AUD",
      false,
    );
    expect(h.invested?.micro).toBe(120_000_000);
    expect(h.worth?.micro).toBe(123_400_000);
    expect(h.gain?.micro).toBe(3_400_000);
    expect(h.gainPpm).toBe(28_333);
    expect(h.cash?.micro).toBe(506_600_000);
    expect(h.cashPpm).toBe(804_127);
    expect(h.total?.micro).toBe(630_000_000);
    expect(h.sinceStartPpm).toBe(50_000);
  });

  it("nothing held: no gain on invested; a masked viewer keeps percentages only", () => {
    const none = holdingOf(
      { count: 0, cost: 0, worth: 0, total: 600_000_000, seed: 600_000_000 },
      "AUD",
      false,
    );
    expect(none.gain).toBeNull();
    expect(none.gainPpm).toBeNull();
    expect(none.cashPpm).toBe(1_000_000);
    const m = holdingOf(
      { count: 2, cost: 120_000_000, worth: 123_400_000, total: 630_000_000, seed: 600_000_000 },
      "AUD",
      true,
    );
    expect(m).toMatchObject({
      invested: null,
      worth: null,
      gain: null,
      cash: null,
      total: null,
      seed: null,
      count: 2,
      gainPpm: 28_333,
    });
  });
});

describe("tile holding from the stored rows", () => {
  let db: Both;
  beforeAll(async () => {
    db = await emptyDbs();
    await seedPopulated(db);
    // E01 holds ZZUP (bought 10 x 12.00); its newest valued session has the shares at 12.34
    await db.main.execute(
      `INSERT INTO nav_daily (cohort_id, d, cash_settled_micro, recv_micro, pay_micro, positions_micro,
         div_recv_micro, sleeve_margin_micro, sleeve_unreal_micro, fin_accrued_micro, nav_micro,
         liq_nav_micro, open_positions, invariants_ok)
       SELECT cohort_id, '2026-10-20', 506600000, 0, 0, 123400000, 0, 0, 0, 0, 630000000, 630000000, 1, 1
       FROM nav_daily WHERE cohort_id LIKE 'E01@%' LIMIT 1`,
    );
  });

  it("the owner sees invested, worth now, cash and the total", async () => {
    const t = (await loadStrategies(deps(db, OWNER))).data.tiles.find(
      (x) => x.execution === "E01",
    )!;
    expect(t.holding).toMatchObject({
      count: 1,
      invested: { micro: 120_000_000 },
      worth: { micro: 123_400_000 },
      gain: { micro: 3_400_000 },
      gainPpm: 28_333,
      cash: { micro: 506_600_000 },
      total: { micro: 630_000_000 },
      seed: { micro: 600_000_000 },
      sinceStartPpm: 50_000,
    });
  });

  it("a masked viewer gets no amounts", async () => {
    const t = (await loadStrategies(deps(db, VIEWER))).data.tiles.find(
      (x) => x.execution === "E01",
    )!;
    expect(t.holding).toMatchObject({ count: 1, gainPpm: 28_333, invested: null, cash: null });
    expect(JSON.stringify(t.holding)).not.toMatch(/120000000|123400000|506600000/);
  });

  it("a strategy with nothing open reads as all cash", async () => {
    const t = (await loadStrategies(deps(db, OWNER))).data.tiles.find(
      (x) => x.execution === "E02",
    )!;
    expect(t.holding).toMatchObject({ count: 0, gain: null, gainPpm: null });
  });
});
