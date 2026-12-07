// D-1888: the nightly crash-gate shadow. Stores ONCE per night (job `crash-gate`, key `crash-gate:<market>:<d>`, no
// migration) the gate's scale and inputs and the momentum picks (SL rules and family F1) that WOULD be scaled, against
// the RISK-OFF halving the night actually applied. Nothing live reads it: no pick or size changes.
import type { Client } from "@libsql/client";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import {
  CRASH_GATE_JOB,
  crashGateScale,
  crashState,
  indexReturnPpm,
  type CrashState,
} from "./crashGate";
import { isMomentumPick, RISK_OFF_LABEL } from "./momentumScale";
import type { NightPick } from "./nightPicks";
import type { NightIndexBars } from "./nightIndex";
import { loadRegimeVol } from "./regimeLoad";

export const crashGateKey = (market: string, d: string): string =>
  `${CRASH_GATE_JOB}:${market}:${d}`;

export type StoredCrashGate = {
  readonly d: string;
  readonly state: CrashState;
  /** The gate's scale as "num/den" ("1/1", "1/2" or "1/4"). */
  readonly scale: string;
  readonly volPct: number | null;
  readonly fall5Ppm: number | null;
  readonly ret63Ppm: number | null;
  /** The regime label the night used; the RISK-OFF halving applies to the same momentum picks when it is RISK-OFF. */
  readonly regime: string | null;
  readonly riskOffScale: string;
  /** Momentum picks of tonight: those the gate WOULD scale (same list for the halving actually applied). */
  readonly momentum: readonly { code: string; family: string; ruleVersion: string }[];
  readonly gateScaled: number;
  readonly riskOffScaled: number;
};

export type CrashGateNight = {
  readonly state: CrashState;
  readonly scale: string;
  readonly momentumPicks: number;
  /** 1 when tonight's row is new, 0 on a rerun (the first row is kept). */
  readonly written: number;
};

export async function runCrashGateNight(
  db: Pick<Client, "execute">,
  o: {
    market: string;
    d: string;
    index: NightIndexBars;
    picks: readonly NightPick[];
    regime: string | null;
    now: string;
  },
): Promise<CrashGateNight> {
  const key = crashGateKey(o.market, o.d);
  // rows-ok: at most one stored row per night
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  if (have.rows.length > 0) {
    const v = JSON.parse(String(have.rows[0]!.details_json)) as StoredCrashGate;
    return { state: v.state, scale: v.scale, momentumPicks: v.momentum.length, written: 0 };
  }
  const vol = await loadRegimeVol(db, o.market, o.d);
  const input = {
    volPct: vol?.volPct ?? null,
    fall5Ppm: vol?.fall5Ppm ?? null,
    ret63Ppm: indexReturnPpm(o.index.asx, o.d),
  };
  const sc = crashGateScale(input);
  const seen = new Set<string>();
  const momentum = o.picks
    .filter((p) => isMomentumPick(p.family, p.ruleVersion))
    .filter((p) => {
      const k = `${p.code}|${p.ruleVersion}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .map((p) => ({ code: p.code, family: p.family, ruleVersion: p.ruleVersion }));
  const stored: StoredCrashGate = {
    d: o.d,
    state: crashState(input),
    scale: `${sc.num}/${sc.den}`,
    ...input,
    regime: o.regime,
    riskOffScale: o.regime === RISK_OFF_LABEL ? "1/2" : "1/1",
    momentum,
    gateScaled: sc.num !== sc.den ? momentum.length : 0,
    riskOffScaled: o.regime === RISK_OFF_LABEL ? momentum.length : 0,
  };
  await recordSuccessOnce(db, {
    job: CRASH_GATE_JOB,
    market: o.market,
    concurrencyKey: key,
    scheduledFor: o.d,
    now: o.now,
    itemsProcessed: momentum.length,
    details: stored,
  });
  return { state: stored.state, scale: stored.scale, momentumPicks: momentum.length, written: 1 };
}
