// D-1889: the nightly turnover and hold-band shadow. Stores ONCE per night (job `turnover-band`, key
// `turnover-band:<market>:<d>`, no migration), per rule version: the churn against the prior night's list, the rolling
// mean churn of the last 20 nights (from this job's earlier rows, one bounded query), the one-sided turnover estimate,
// and the hold-band list against the list actually published. Nothing live reads it.
import type { Client } from "@libsql/client";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import type { NightPick } from "./nightPicks";
import { shortlistReplayKit, TAKE_PER_DAY } from "./shortlist";
import { prepareCodes, type LoadedBars } from "./shortlistLoad";
import {
  BAND_FACTOR,
  ROLLING_NIGHTS,
  TURNOVER_JOB,
  bandList,
  churn,
  meanOf,
  turnoverEstimate,
} from "./turnover";
import type { Tier } from "./types";

const PRIOR_ROWS = 25; // threshold-ok: D-1889 earlier rows of this job read for the rolling mean (20 nights plus a margin)

export const turnoverKey = (market: string, d: string): string => `${TURNOVER_JOB}:${market}:${d}`;

export type TurnoverRule = {
  readonly family: string;
  /** Tonight's published names for the rule (all profiles, one entry per company). */
  readonly actual: readonly string[];
  /** The prior night's names for the rule. */
  readonly prior: readonly string[];
  readonly churn: number | null;
  readonly rolling20: number | null;
  readonly monthlyOneSided: number | null;
  readonly annualOneSided: number | null;
  /** The hold-band list (kept while rank <= 2 x N), against `actual`; equals `actual` where no wider ranking exists. */
  readonly band: readonly string[];
  readonly bandChurn: number | null;
  /** True when the band list came from the shortlist's own wider ranking (SL rules), false when only the published order was available. */
  readonly widerRanking: boolean;
};

export type StoredTurnover = {
  readonly d: string;
  readonly priorD: string | null;
  readonly rules: Readonly<Record<string, TurnoverRule>>;
};

export type TurnoverNight = {
  readonly rules: number;
  /** The highest rolling mean churn of any rule, null when none. */
  readonly worstRolling20: number | null;
  readonly written: number;
};

const uniq = (xs: readonly string[]): string[] => [...new Set(xs)];

export async function runTurnoverNight(
  db: Pick<Client, "execute">,
  o: {
    market: string;
    d: string;
    picks: readonly NightPick[];
    prior: { d: string; picks: readonly NightPick[] } | null;
    loaded: LoadedBars | null;
    now: string;
  },
): Promise<TurnoverNight> {
  const key = turnoverKey(o.market, o.d);
  // rows-ok: at most one stored row per night
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  const summary = (s: StoredTurnover, written: number): TurnoverNight => {
    const r = Object.values(s.rules).map((x) => x.rolling20 ?? 0);
    return {
      rules: r.length,
      worstRolling20: r.length === 0 ? null : Math.max(...r),
      written,
    };
  };
  if (have.rows.length > 0) {
    return summary(JSON.parse(String(have.rows[0]!.details_json)) as StoredTurnover, 0);
  }
  // this job's earlier nights (bounded, newest first)
  const hist = await db.execute({
    sql: `SELECT details_json FROM run_record
          WHERE job = ? AND market = ? AND status = 'success' AND scheduled_for < ?
          ORDER BY scheduled_for DESC LIMIT ?`,
    args: [TURNOVER_JOB, o.market, o.d, PRIOR_ROWS],
  });
  const past = hist.rows.map((r) => JSON.parse(String(r.details_json)) as StoredTurnover);

  // the wider SL ranking from the night's loaded bars (no extra read)
  let slRanked: string[] | null = null;
  if (o.loaded !== null) {
    const tierOf = new Map<string, Tier>(o.loaded.tierOf ?? []);
    const codes = o.loaded.codes.filter((c) => !o.loaded!.left.has(c));
    const { input } = prepareCodes({
      codes,
      bars: o.loaded.bars,
      tierOf: new Map(codes.map((c) => [c, tierOf.get(c) ?? "U2"])),
    });
    slRanked = shortlistReplayKit(input)
      .select(o.d, BAND_FACTOR * TAKE_PER_DAY)
      .map((x) => x.s.code);
  }

  const ruleNames = uniq(o.picks.map((p) => p.ruleVersion)).sort();
  const rules: Record<string, TurnoverRule> = {};
  for (const rule of ruleNames) {
    const mine = o.picks.filter((p) => p.ruleVersion === rule);
    const actual = uniq(mine.map((p) => p.code));
    const prior = uniq(
      (o.prior?.picks ?? []).filter((p) => p.ruleVersion === rule).map((p) => p.code),
    );
    const c = o.prior === null ? null : churn(actual, prior);
    const earlier = past
      .map((s) => s.rules[rule]?.churn ?? null)
      .filter((x): x is number => x !== null)
      .slice(0, ROLLING_NIGHTS - 1);
    const rolling20 = meanOf(c === null ? earlier : [c, ...earlier]);
    const est = turnoverEstimate(rolling20);
    const wider = rule.startsWith("SL") && slRanked !== null;
    const band =
      o.prior === null
        ? actual
        : bandList(wider ? slRanked! : actual, prior, wider ? TAKE_PER_DAY : actual.length);
    rules[rule] = {
      family: mine[0]!.family,
      actual,
      prior,
      churn: c,
      rolling20,
      monthlyOneSided: est?.monthly ?? null,
      annualOneSided: est?.annual ?? null,
      band,
      bandChurn: o.prior === null ? null : churn(band, prior),
      widerRanking: wider,
    };
  }
  const stored: StoredTurnover = { d: o.d, priorD: o.prior?.d ?? null, rules };
  await recordSuccessOnce(db, {
    job: TURNOVER_JOB,
    market: o.market,
    concurrencyKey: key,
    scheduledFor: o.d,
    now: o.now,
    itemsProcessed: ruleNames.length,
    details: stored,
  });
  return summary(stored, 1);
}
