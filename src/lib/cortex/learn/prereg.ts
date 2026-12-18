// D-1905 step 4: the ONE pre-registered confirmation of a measure, on a window none of the measure tests
// has scored. Pure: the CLI feeds it, night by night, each measure's values and the outcome returns
// (total return, adjusted, segmented at unexplained breaks: outcomeBars.ts) at the measure's OWN horizon.
//
// Per night d and measure m (horizon h): the liquid codes with a value and an h-session forward return;
// the cross-section of returns is winsorised (q); IC = Spearman(value, return); the top tenth (ties at the
// edge share the slot) earns its mean return minus the mean of the scored pairs (gross money); turnover =
// share of tonight's top-tenth names that were not in the top tenth h sessions earlier; net money =
// gross - cost x turnover (one-way change charged the full round trip once per horizon period).
//
// Tests (fixed in the registration file before the single run, docs/research/prereg/D-1905.json):
//   significance: one-sided Newey-West t (Bartlett, lag h-1) of the daily IC >= tMin, p from Student t
//                 with df = floor(nights / h) - 1 (overlapping windows carry ~nights/h independent
//                 periods), Benjamini-Hochberg over the FIXED family size m (a measure that could not be
//                 scored counts as p = 1);
//   eras:         the mean IC is > 0 in every era;
//   money:        mean net money > 0, one-sided NW t >= moneyTMin, and > 0 in at least moneyEras eras;
//   regimes:      a veto only when one regime's own NW t of the IC is <= regimeVetoT.
import { spearman } from "@/lib/stats/rankIc";
import { studentTCdf } from "@/lib/stats/studentT";
import { benjaminiHochberg } from "@/lib/stats/multiplicity";
import { tenthMean, TENTH } from "./scorecard";
import { winsorise } from "./outcomeBars";

export type PreregMeasure = {
  readonly angleId: string;
  readonly horizon: number;
  /** +1: a higher value should earn more (registry orientation). */
  readonly orientation: 1 | -1;
};

export type PreregEra = { readonly label: string; readonly from: string; readonly to: string };

export type PreregSpec = {
  readonly id: string;
  readonly measures: readonly PreregMeasure[];
  /** BH family size, fixed before the run (never the number that happened to be scored). */
  readonly familySize: number;
  readonly window: { readonly from: string; readonly to: string };
  readonly eras: readonly PreregEra[];
  readonly q: number;
  readonly tMin: number;
  readonly moneyTMin: number;
  readonly moneyEras: number;
  /** Round-trip cost as a fraction (0.016 = 1.6 % on an A$1,000 parcel). */
  readonly costRoundTrip: number;
  readonly winsorQ: number;
  readonly minCodes: number;
  readonly regimeVetoT: number;
  readonly regimeMinNights: number;
};

export type NightObs = {
  readonly d: string;
  readonly ic: number;
  readonly grossMoney: number;
  readonly turnover: number;
  readonly netMoney: number;
  readonly regime: string;
  readonly n: number;
};

/** One night of one measure: null when fewer than minCodes codes have both a value and a return. */
export function nightObservation(
  values: ReadonlyMap<string, number>,
  returns: ReadonlyMap<string, number>,
  prevTop: ReadonlySet<string> | null,
  o: {
    readonly orientation: 1 | -1;
    readonly winsorQ: number;
    readonly minCodes: number;
    readonly cost: number;
  },
): { obs: Omit<NightObs, "d" | "regime">; top: Set<string> } | null {
  const codes = [...values.keys()].filter((c) => returns.has(c)).sort();
  if (codes.length < o.minCodes) return null;
  const w = winsorise(
    codes.map((c) => returns.get(c)!),
    o.winsorQ,
  );
  const pairs = codes.map((c, i) => ({ code: c, v: values.get(c)! * o.orientation, r: w[i]! }));
  const ic = spearman(
    pairs.map((p) => p.v),
    pairs.map((p) => p.r),
  );
  if (ic === null || !Number.isFinite(ic)) return null;
  const base = pairs.reduce((s, p) => s + p.r, 0) / pairs.length;
  const sorted = [...pairs].sort((a, b) => b.v - a.v || (a.code < b.code ? -1 : 1));
  const k = Math.max(1, Math.floor(pairs.length / TENTH));
  const grossMoney = tenthMean(sorted, k, true) - base;
  const edge = sorted[k - 1]!.v;
  const top = new Set(sorted.filter((p) => p.v >= edge).map((p) => p.code));
  const turnover =
    prevTop === null || prevTop.size === 0
      ? 1
      : [...top].filter((c) => !prevTop.has(c)).length / Math.max(1, top.size);
  return {
    obs: { ic, grossMoney, turnover, netMoney: grossMoney - o.cost * turnover, n: pairs.length },
    top,
  };
}

/** Mean and Newey-West (Bartlett, `lag`) t of a series; null when too short or degenerate. */
export function neweyWest(xs: readonly number[], lag: number): { mean: number; t: number } | null {
  const n = xs.length;
  if (n < 3) return null; // threshold-ok: a mean and a variance need at least three points
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  const e = xs.map((x) => x - mean);
  const gamma = (j: number): number => {
    let s = 0;
    for (let i = j; i < n; i++) s += e[i]! * e[i - j]!;
    return s / n;
  };
  let lrv = gamma(0);
  const L = Math.min(Math.max(0, lag), n - 1);
  for (let j = 1; j <= L; j++) lrv += 2 * (1 - j / (L + 1)) * gamma(j);
  if (!(lrv > 0)) return null;
  return { mean, t: mean / Math.sqrt(lrv / n) };
}

export type MeasureVerdict = {
  readonly angleId: string;
  readonly horizon: number;
  readonly nights: number;
  readonly df: number;
  readonly meanIc: number | null;
  readonly t: number | null;
  readonly p: number;
  readonly adjustedP: number;
  readonly eraIc: readonly { label: string; nights: number; mean: number | null }[];
  readonly erasOk: boolean;
  readonly moneyMean: number | null;
  readonly moneyT: number | null;
  readonly moneyErasPositive: number;
  readonly moneyOk: boolean;
  readonly meanTurnover: number | null;
  readonly regimes: readonly { regime: string; nights: number; t: number | null }[];
  readonly regimeVeto: boolean;
  readonly failed: readonly string[];
  readonly pass: boolean;
};

const inEra = (d: string, e: PreregEra): boolean => d >= e.from && d <= e.to;

/** The verdicts of every registered measure (input order), BH over the fixed family size. */
export function preregVerdicts(
  spec: PreregSpec,
  obs: ReadonlyMap<string, readonly NightObs[]>,
): MeasureVerdict[] {
  const pre = spec.measures.map((m) => {
    const list = [...(obs.get(m.angleId) ?? [])]
      .filter((x) => x.d >= spec.window.from && x.d <= spec.window.to)
      .sort((a, b) => (a.d < b.d ? -1 : 1));
    const lag = Math.max(0, m.horizon - 1);
    const ic = neweyWest(
      list.map((x) => x.ic),
      lag,
    );
    const df = Math.floor(list.length / m.horizon) - 1;
    const p = ic === null || df < 1 ? 1 : 1 - studentTCdf(ic.t, df);
    const eraIc = spec.eras.map((e) => {
      const xs = list.filter((x) => inEra(x.d, e)).map((x) => x.ic);
      return {
        label: e.label,
        nights: xs.length,
        mean: xs.length === 0 ? null : xs.reduce((s, x) => s + x, 0) / xs.length,
      };
    });
    const erasOk = eraIc.every((e) => e.mean !== null && e.mean > 0);
    const money = neweyWest(
      list.map((x) => x.netMoney),
      lag,
    );
    const moneyErasPositive = spec.eras.filter((e) => {
      const xs = list.filter((x) => inEra(x.d, e)).map((x) => x.netMoney);
      return xs.length > 0 && xs.reduce((s, x) => s + x, 0) / xs.length > 0;
    }).length;
    const moneyOk =
      money !== null &&
      money.mean > 0 &&
      money.t >= spec.moneyTMin &&
      moneyErasPositive >= spec.moneyEras;
    const groups = new Map<string, number[]>();
    for (const x of list) groups.set(x.regime, [...(groups.get(x.regime) ?? []), x.ic]);
    const regimes = [...groups]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([regime, xs]) => ({ regime, nights: xs.length, t: neweyWest(xs, lag)?.t ?? null }));
    const regimeVeto = regimes.some(
      (r) => r.nights >= spec.regimeMinNights && r.t !== null && r.t <= spec.regimeVetoT,
    );
    const turn = list.map((x) => x.turnover);
    return {
      m,
      list,
      ic,
      df,
      p,
      eraIc,
      erasOk,
      money,
      moneyErasPositive,
      moneyOk,
      regimes,
      regimeVeto,
      meanTurnover: turn.length === 0 ? null : turn.reduce((s, x) => s + x, 0) / turn.length,
    };
  });
  // BH over the FIXED family: unregistered slots (familySize > measures) count as p = 1
  const ps = [
    ...pre.map((x) => x.p),
    ...new Array(Math.max(0, spec.familySize - pre.length)).fill(1),
  ];
  const bh = benjaminiHochberg(ps, spec.q);
  return pre.map((x, i) => {
    const failed: string[] = [];
    if (x.ic === null || x.ic.t < spec.tMin) failed.push("t");
    if (!(bh.adjusted[i]! <= spec.q)) failed.push("bh");
    if (!x.erasOk) failed.push("eras");
    if (!x.moneyOk) failed.push("money");
    if (x.regimeVeto) failed.push("regime");
    return {
      angleId: x.m.angleId,
      horizon: x.m.horizon,
      nights: x.list.length,
      df: x.df,
      meanIc: x.ic?.mean ?? null,
      t: x.ic?.t ?? null,
      p: x.p,
      adjustedP: bh.adjusted[i]!,
      eraIc: x.eraIc,
      erasOk: x.erasOk,
      moneyMean: x.money?.mean ?? null,
      moneyT: x.money?.t ?? null,
      moneyErasPositive: x.moneyErasPositive,
      moneyOk: x.moneyOk,
      meanTurnover: x.meanTurnover,
      regimes: x.regimes,
      regimeVeto: x.regimeVeto,
      failed,
      pass: failed.length === 0,
    };
  });
}
