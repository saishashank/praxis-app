// Synthetic data for the D-1917 / D-1918 pick-card tests (ZZ codes only): a history of weekday bars before the loader
// world's night, the night's universe rows, and the evidence rows of history tests that "passed" on planted constants.
import { fullWorld, D, type World } from "../loaders/world";
import { setConfig } from "@/lib/config/store";
import { invalidateConfigCache } from "@/lib/config/runtime";
import type { ConfigKey } from "@/lib/config/keys";
import { addDays, isWeekend } from "@/lib/data/calendar";
import type { NightHealthView } from "@/lib/picks/nightHealthTypes";
import type { EvidenceRow } from "@/lib/proof/evidence";

export const COMPLETE: NightHealthView = {
  d: D,
  state: "complete",
  reasons: [],
  parityPending: false,
  lastCompleteD: D,
};

const row = (test: string, values?: Record<string, number>): EvidenceRow => ({
  test,
  measure: null,
  claim: "range",
  preregSha256: "b".repeat(64),
  window: "W1",
  verdict: "PASS",
  lookedOn: "2026-10-01",
  ...(values === undefined ? {} : { values }),
});

export const PASSED: readonly EvidenceRow[] = [
  row("T2", { q: 1.3 }),
  row("P1b", { qb: 1.3 }),
  row("S-move", { edge1: 0.5, edge2: 1, rate1: 0.8, rate2: 0.6, rate3: 0.4 }),
  row("L-fit"),
  row("R-regime"),
  row("K-pairs", { hi: 0.3 }),
];

export async function setKey(w: World, key: ConfigKey, value: number | string): Promise<void> {
  await setConfig(w.main, {
    key,
    value,
    userId: null,
    reason: "test",
    now: "2026-10-01T00:00:00.000Z",
  });
  invalidateConfigCache();
}

export async function addBar(
  w: World,
  code: string,
  d: string,
  c: number,
  v = 1000,
): Promise<void> {
  await w.main.execute({
    sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
          VALUES ('AU', ?, ?, ?, ?, ?, ?, ?, 'test', ?, ?)`,
    args: [code, d, c, c, c, c, v, `${d}T06:00:00.000Z`, `${d}T06:05:00.000Z`],
  });
}

/** `n` weekdays of gently alternating closes before 16 October 2026 (the first bar of the loader world). */
export async function addHistory(w: World, code: string, base: number, n = 90): Promise<void> {
  let d = "2026-10-16";
  for (let i = 0; i < n;) {
    d = addDays(d, -1);
    if (isWeekend(d)) continue;
    await addBar(w, code, d, i % 2 === 0 ? base : base * 1.02);
    i += 1;
  }
}

export async function snapshot(
  w: World,
  code: string,
  adv: number | null,
  halted = 0,
): Promise<void> {
  await w.main.execute({
    sql: `INSERT INTO universe_snapshot (market, d, code, status, tier, adv, halted)
          VALUES ('AU', ?, ?, 'active', 'U1', ?, ?)`,
    args: [D, code, adv, halted],
  });
}

/** The loader world (two Balanced picks, ZZUP and ZZOTH) with 90 sessions of history and a universe row each. */
export async function checksWorld(o: { adv?: number | null } = {}): Promise<World> {
  const w = await fullWorld();
  await addHistory(w, "ZZUP", 10);
  await addHistory(w, "ZZOTH", 2);
  const adv = o.adv === undefined ? 5_000_000 : o.adv;
  await snapshot(w, "ZZUP", adv);
  await snapshot(w, "ZZOTH", adv);
  return w;
}

export { D };
