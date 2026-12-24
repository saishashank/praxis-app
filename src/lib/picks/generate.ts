// AGT-113 pick generator: pure and deterministic (no clock, no database, no randomness other than
// a hash of the pick itself, no LLM). From tonight's signals it selects, for every profile of
// `pick_profiles`, up to `picks_per_profile` picks with at most `picks_max_per_family` per family.
//
// Order: validation label first (better-proven families before unproven), then the signal's rank
// score (AGT-110), then code, family and variant so the same inputs always give the same picks.
// Every figure is stored or exact: reference = tonight's close, buy zone = reference + the family's
// slippage allowance (ARN-032), stop = the family's own initial stop as a price, aim = the
// good-case (90th percentile) price, cases = 10th / 50th / 90th percentile of past similar trades,
// time frame = their median holding time, size = the smaller of the profile cap and the risk cap.
import { slippageFill } from "@/lib/arena/slippage";
import { addDays, isTradingDay, type CalendarRow } from "@/lib/data/calendar";
import { divCeil, divFloor, parseRational, type Rational } from "@/lib/money/rational";
import type { PicksParams } from "@/lib/agents/params";
import { canonicalJson, sha256Hex } from "./canonical";
import { isMomentumPick, momentumScale, RISK_OFF_BASED_ON } from "./momentumScale";
import { firstBlock, type BlockReason } from "./noPicks";
import { SHORTLIST_RULE, TAKE_PER_DAY } from "./shortlist";
import type { Pick, PickInput, Tier, UniverseCode } from "./types";

const PPM = 1_000_000n; // threshold-ok: parts per million
const MICRO = 1_000_000n; // threshold-ok: micro-AUD per A$
const PERCENT = 100n; // threshold-ok: percent base
/** UXN-037: the Based-on list shows two to three reasons. */
const BASED_ON_MAX = 3; // threshold-ok: UXN-037 shows 2-3 Based-on reasons
/** D-1000: the volatility bands are thirds of the night's universe. */
const BAND_THIRDS = 3; // threshold-ok: D-1000 risk bands are thirds of the universe by volatility
const LUCK_SALT = "luck";

/** Validation labels, best first (ARN-086). An unknown or missing label sorts as UNVALIDATED. */
export const LABEL_ORDER: readonly string[] = [
  "CONSISTENT-FORWARD",
  "PASSED-BACKTEST",
  "UNVALIDATED",
  "insufficient evidence",
  "possible luck",
  "NOT-DEMONSTRATED",
  "UNVALIDATABLE",
  "FAILED",
];

export function labelRank(label: string): number {
  const i = LABEL_ORDER.indexOf(label);
  return i < 0 ? LABEL_ORDER.indexOf("UNVALIDATED") : i;
}

/** D-1000: the three risk bands. Every stock of a night sits in exactly one. */
export type RiskBand = "aggressive" | "balanced" | "conservative";
export const RISK_BANDS: readonly RiskBand[] = ["aggressive", "balanced", "conservative"];

/** Volatility cut-offs of the night: calm = lowest third (<= low), wild = highest third (> high). */
export type BandCuts = { readonly low: number | null; readonly high: number | null };

/** D-1000: the thirds of the universe's volatility (codes without a volatility are not counted). */
export function bandCuts(universe: readonly UniverseCode[]): BandCuts {
  const vols = universe
    .filter((u) => u.vol !== null)
    .map((u) => u.vol as number)
    .sort((a, b) => a - b);
  if (vols.length === 0) return { low: null, high: null };
  return {
    low: vols[Math.ceil(vols.length / BAND_THIRDS) - 1]!,
    high: vols[Math.ceil((vols.length * 2) / BAND_THIRDS) - 1]!,
  };
}

/**
 * D-1000: the one band of a stock. Aggressive = small companies (U3) or the most volatile third;
 * Conservative = large companies (U1) in the calmest third; Balanced = everything else. A stock
 * with no known volatility is never calm: small ones are Aggressive, the rest Balanced.
 */
export function riskBand(tier: Tier, vol: number | null, cuts: BandCuts): RiskBand {
  if (tier === "U3") return "aggressive";
  if (vol === null || cuts.low === null || cuts.high === null) return "balanced";
  if (vol > cuts.high) return "aggressive";
  if (tier === "U1" && vol <= cuts.low) return "conservative";
  return "balanced";
}

/** True for the three default profile names; other names keep the plain tier filter. */
const isBandProfile = (name: string): name is RiskBand =>
  (RISK_BANDS as readonly string[]).includes(name);

function fraction(text: string): { num: bigint; den: bigint } {
  const [n, d] = text.split("/");
  return { num: BigInt(n!), den: d === undefined ? 1n : BigInt(d) };
}

/** Compare two stored rank scores (`a/b|c/d|unknown`): higher first, unknown last. */
export function compareRankScore(a: string, b: string): number {
  const x = a.split("|");
  const y = b.split("|");
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i += 1) {
    const p = x[i] ?? "unknown";
    const q = y[i] ?? "unknown";
    if (p === q) continue;
    if (p === "unknown") return 1;
    if (q === "unknown") return -1;
    const l = fraction(p);
    const r = fraction(q);
    const left = l.num * r.den;
    const right = r.num * l.den;
    if (left !== right) return left > right ? -1 : 1;
  }
  return 0;
}

/** The n-th trading session after d (n >= 1). */
export function nthSessionAfter(d: string, n: number, calendar: readonly CalendarRow[]): string {
  let day = d;
  let seen = 0;
  while (seen < n) {
    day = addDays(day, 1);
    if (isTradingDay(day, calendar)) seen += 1;
  }
  return day;
}

export type GenerateContext = {
  readonly market: string;
  readonly d: string;
  readonly calendar: readonly CalendarRow[];
  readonly picks: PicksParams;
  readonly universe: readonly UniverseCode[];
  /** ISO instant stamped on every pick of the night. */
  readonly createdAt: string;
  /**
   * D-1856: the picks already published for this session, per profile (the Owner's dated rerun). New
   * picks follow them from their highest rank + 1 up to PICK_RANK_MAX; their companies and families count
   * as taken. The published picks themselves are never produced again, so never changed.
   */
  readonly existing?: ReadonlyMap<string, readonly ExistingPick[]>;
  /**
   * D-1866: the market regime label known at the night's cut-off (regime_daily: the row for D or the latest
   * row before it). RISK-OFF halves the size of the trend and breakout picks (SL rules, family F1). Absent,
   * null or any other label leaves every size as it was.
   */
  readonly regime?: string | null;
  /**
   * D-1908: the codes each profile already holds in My portfolio (profile -> codes), read before the night's
   * picks. With `picks.reserveRanks` > 0 a profile's SL.v1 picks are the first TAKE_PER_DAY shortlist names
   * (ranks 1 to 5+N) it does not hold. Absent or empty: the shortlist is used as it comes.
   */
  readonly held?: ReadonlyMap<string, ReadonlySet<string>>;
};

/** D-1856: one published pick of the session (rank, company, family). */
export type ExistingPick = {
  readonly rank: number;
  readonly code: string;
  readonly family: string;
};

const cmpText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function cmpTail(a: PickInput, b: PickInput): number {
  return (
    compareRankScore(a.rankScore, b.rankScore) ||
    cmpText(a.code, b.code) ||
    cmpText(a.family, b.family) ||
    cmpText(a.variant, b.variant)
  );
}

/** Typical return per unit of risk: typicalPpm x reference / (reference - stop), as a fraction. */
function perRisk(i: PickInput): { num: bigint; den: bigint } {
  return {
    num: BigInt(i.scenario?.typicalPpm ?? 0) * i.referenceMicro,
    den: i.referenceMicro - i.stopMicro!,
  };
}

/**
 * D-1001: the order inside a profile, after the validation label. Aggressive: the biggest good case.
 * Balanced: typical return per unit of risk (typical case over the distance to the stop-loss).
 * Conservative: the mildest bad case first (the 10th-percentile outcome of past similar trades, the
 * nearest stored stand-in for "how often similar trades made money"), then the biggest typical case.
 * Ties fall to the stored rank score, then code, family and variant.
 */
export function cmpForProfile(profile: string): (a: PickInput, b: PickInput) => number {
  const scored = cmpScored(profile);
  // D-1862: scenario-backed inputs first (their order unchanged); unproven inputs (no scenario) after
  // them, by rank score then code, family and variant
  return (a, b) => {
    if (a.scenario === null || b.scenario === null) {
      if (a.scenario !== null) return -1;
      if (b.scenario !== null) return 1;
      return cmpTail(a, b);
    }
    return scored(a, b);
  };
}

function cmpScored(profile: string): (a: PickInput, b: PickInput) => number {
  const label = (a: PickInput, b: PickInput) => labelRank(a.label) - labelRank(b.label);
  if (profile === "aggressive") {
    return (a, b) => label(a, b) || b.scenario!.goodPpm - a.scenario!.goodPpm || cmpTail(a, b);
  }
  if (profile === "balanced") {
    return (a, b) => {
      const x = perRisk(a);
      const y = perRisk(b);
      const l = x.num * y.den;
      const r = y.num * x.den;
      return label(a, b) || (l === r ? 0 : l > r ? -1 : 1) || cmpTail(a, b);
    };
  }
  if (profile === "conservative") {
    return (a, b) =>
      label(a, b) ||
      b.scenario!.badPpm - a.scenario!.badPpm ||
      b.scenario!.typicalPpm - a.scenario!.typicalPpm ||
      cmpTail(a, b);
  }
  return (a, b) => label(a, b) || cmpTail(a, b);
}

/** The band of a pick input: the universe's own tier and volatility when the code is in it. */
type BandLookup = (inp: PickInput) => RiskBand;

function bandLookup(universe: readonly UniverseCode[]): BandLookup {
  const cuts = bandCuts(universe);
  const known = new Map(universe.map((u) => [u.code, u]));
  return (inp) => {
    const u = known.get(inp.code);
    return riskBand(u?.tier ?? inp.tier, u ? u.vol : inp.vol, cuts);
  };
}

/**
 * D-1858: why a candidate cannot be picked for a profile at all, or null when it can. Reasons in order:
 * the profile's tiers, the D-1000 band of another profile, then the basics (the three cases from enough
 * history, a stop-loss below the price, a holding time, an aim above the price; ./noPicks.ts).
 */
export type IneligibleReason = "tier" | "band" | Exclude<BlockReason, "profile_rules">;

function ineligibleReason(
  inp: PickInput,
  profile: string,
  tiers: readonly string[],
  bandOf: BandLookup,
): IneligibleReason | null {
  if (!tiers.includes(inp.tier)) return "tier";
  if (isBandProfile(profile) && bandOf(inp) !== profile) return "band"; // D-1000: disjoint bands
  return firstBlock(inp) as IneligibleReason | null;
}

function eligible(
  inp: PickInput,
  profile: string,
  tiers: readonly string[],
  bandOf: BandLookup,
): boolean {
  return ineligibleReason(inp, profile, tiers, bandOf) === null;
}

/** D-1858: every reason a candidate did not become a pick of a profile (fixed codes, never a company). */
export type SkipReason = IneligibleReason | "held" | "family_cap" | "size" | "rank_full";
export const SKIP_REASONS: readonly SkipReason[] = [
  "tier",
  "band",
  "no_history",
  "no_stop",
  "no_hold",
  "no_aim",
  "held",
  "family_cap",
  "size",
  "rank_full",
];
/** Profile name -> reason -> number of candidates. */
export type SkipTally = Record<string, Partial<Record<SkipReason, number>>>;

/** `balanced:band=30+no_history=12;aggressive:size=2`, reasons in fixed order, `none` when empty. */
export function formatSkips(t: SkipTally): string {
  const parts: string[] = [];
  for (const profile of Object.keys(t).sort()) {
    const r = t[profile]!;
    const items = SKIP_REASONS.filter((k) => (r[k] ?? 0) > 0).map((k) => `${k}=${r[k]}`);
    if (items.length > 0) parts.push(`${profile}:${items.join("+")}`);
  }
  return parts.length === 0 ? "none" : parts.join(";");
}

/** Deterministic index from a hash (the luck-check twin draw). */
export function drawIndex(seed: string, size: number): number {
  const h = BigInt(`0x${sha256Hex(`${seed}|${LUCK_SALT}`)}`);
  return Number(h % BigInt(size));
}

function chooseTwin(
  pickSha: string,
  code: string,
  tiers: readonly string[],
  universe: readonly UniverseCode[],
): string | null {
  const pool = universe
    .filter((u) => tiers.includes(u.tier as Tier) && u.code !== code)
    .map((u) => u.code)
    .sort();
  if (pool.length === 0) return null;
  return pool[drawIndex(pickSha, pool.length)]!;
}

/** The published fields that the pick hash covers (everything but the hash and the stamp). */
export function pickContent(p: Omit<Pick, "pickSha" | "createdAt" | "luckCode">): unknown {
  return {
    market: p.market,
    d: p.d,
    profile: p.profile,
    rank: p.rank,
    code: p.code,
    family: p.family,
    tier: p.tier,
    rule_version: p.ruleVersion,
    signal_id: p.signalId,
    card_id: p.cardId,
    label: p.label,
    reference_micro: p.referenceMicro,
    buy_max_micro: p.buyMaxMicro,
    valid_until_d: p.validUntilD,
    stop_micro: p.stopMicro,
    aim_micro: p.aimMicro,
    aim_reach_ppm: p.aimReachPpm,
    n_similar: p.nSimilar,
    bad_ppm: p.badPpm,
    typical_ppm: p.typicalPpm,
    good_ppm: p.goodPpm,
    time_frame_sessions: p.timeFrameSessions,
    size_micro: p.sizeMicro,
    risk_micro: p.riskMicro,
    factors: p.factors,
    based_on: p.basedOn,
  };
}

/**
 * The night's sizing maths for one pick, extracted unchanged (M21 D-1217): the size is the smaller of the profile cap
 * (`maxPct` of the amount) and the risk cap (`riskPct` of the amount spread over the per-share risk), floored; the risk
 * at the stop is that size's share of the per-share risk, rounded up. Pure exact integer micro, no float. Null when the
 * size is not positive. The night calls it with the profile's portfolio amount; the Owner's page (M21 B1) calls it with
 * the Owner's own capital, so the two always agree.
 */
export function sizeForAmount(
  caps: { amountMicro: bigint; maxPct: string; riskPct: string },
  buyMax: bigint,
  perShareRisk: bigint,
  /** D-1866: a rational scale on both caps (1/2 on a RISK-OFF night for the momentum picks); default 1. */
  scale: Rational = { num: 1n, den: 1n },
): { size: bigint; risk: bigint } | null {
  const maxPct = parseRational(caps.maxPct);
  const riskPct = parseRational(caps.riskPct);
  const sizeCap = divFloor(
    caps.amountMicro * maxPct.num * scale.num,
    maxPct.den * PERCENT * scale.den,
  );
  const riskBudget = divFloor(
    caps.amountMicro * riskPct.num * scale.num,
    riskPct.den * PERCENT * scale.den,
  );
  const sizeByRisk = divFloor(riskBudget * buyMax, perShareRisk);
  const size = sizeCap < sizeByRisk ? sizeCap : sizeByRisk;
  if (size <= 0n) return null;
  const risk = divCeil(size * perShareRisk, buyMax);
  return { size, risk };
}

function build(
  inp: PickInput,
  profile: string,
  rank: number,
  ctx: GenerateContext,
  caps: { maxPct: string; riskPct: string; amountMicro: bigint },
  tiers: readonly string[],
): Pick | null {
  // D-1862: an unproven input (no scenario) takes its aim and time limit from the card's own plan
  const sc = inp.scenario;
  const un = sc === null ? (inp.unproven ?? null) : null;
  if (sc === null && un === null) return null;
  const ref = inp.referenceMicro;
  const stop = inp.stopMicro!;
  const buyMax = slippageFill(ref, "buy", inp.advValueMicro).fillMicro;
  const aimRaw =
    sc !== null
      ? ref + (ref * BigInt(sc.goodPpm) + PPM / 2n) / PPM // threshold-ok: half-up rounding
      : un!.aimMicro;
  const perShareRisk = buyMax - stop;
  if (perShareRisk <= 0n || aimRaw <= ref) return null;
  // D-1866: a RISK-OFF market halves the size cap and the risk budget of the trend and breakout picks
  const scale = isMomentumPick(inp.family, inp.ruleVersion) ? momentumScale(ctx.regime) : null;
  const halved = scale !== null && scale.num !== scale.den;
  const sized = sizeForAmount(caps, buyMax, perShareRisk, scale ?? undefined);
  if (sized === null) return null;
  const { size, risk } = sized;
  const base = {
    market: ctx.market,
    d: ctx.d,
    profile,
    rank,
    code: inp.code,
    family: inp.family,
    tier: inp.tier,
    ruleVersion: inp.ruleVersion,
    signalId: inp.signalId,
    cardId: inp.cardId,
    label: sc === null ? "UNVALIDATED" : inp.label,
    referenceMicro: ref,
    buyMaxMicro: buyMax,
    // D-187: no session window; the stored date is the first session it can be bought, and the
    // pick then stands while its nightly check passes (./validity.ts)
    validUntilD: nthSessionAfter(ctx.d, 1, ctx.calendar),
    stopMicro: stop,
    aimMicro: aimRaw,
    aimReachPpm: sc === null ? null : inp.aimReachPpm,
    nSimilar: sc === null ? 0 : sc.n,
    badPpm: sc === null ? null : sc.badPpm,
    typicalPpm: sc === null ? null : sc.typicalPpm,
    goodPpm: sc === null ? null : sc.goodPpm,
    timeFrameSessions: sc === null ? un!.holdSessions : inp.holdMedianSessions!,
    sizeMicro: size,
    riskMicro: risk,
    factors: inp.factors,
    basedOn: halved
      ? [...inp.basedOn.slice(0, BASED_ON_MAX - 1), RISK_OFF_BASED_ON]
      : inp.basedOn.slice(0, BASED_ON_MAX),
  };
  const pickSha = sha256Hex(canonicalJson(pickContent(base)));
  return {
    ...base,
    pickSha,
    createdAt: ctx.createdAt,
    luckCode: chooseTwin(pickSha, inp.code, tiers, ctx.universe),
  };
}

/**
 * D-1915: one pick rebuilt from its input at its published profile and rank, with the same sizing as the night; null
 * when the profile has no settings or the input cannot be sized. The parity check compares its hash with the stored one.
 */
export function rebuildPick(
  inp: PickInput,
  profile: string,
  rank: number,
  ctx: GenerateContext,
): Pick | null {
  const spec = ctx.picks.profiles[profile];
  const amount = ctx.picks.portfolioAmounts[profile];
  if (spec === undefined || amount === undefined) return null;
  const caps = {
    maxPct: String(spec.maxPctPerPick),
    riskPct: String(spec.riskPctPerPick),
    amountMicro: BigInt(amount) * MICRO,
  };
  return build(inp, profile, rank, ctx, caps, spec.tiers);
}

/**
 * D-1908: a profile's SL.v1 inputs under the reserve rule: the first TAKE_PER_DAY shortlist names it does not
 * hold, looking at ranks 1 to TAKE_PER_DAY + reserve (the reserve is the ranks after the fifth). The strategy
 * inputs and every other input pass through unchanged. Pure.
 */
export function applyReserve(
  inputs: readonly PickInput[],
  held: ReadonlySet<string> | undefined,
  reserve: number,
): PickInput[] {
  const isSl = (i: PickInput) => i.ruleVersion === SHORTLIST_RULE && i.slRank !== undefined;
  const keep = new Set(
    inputs
      .filter(isSl)
      .filter((i) => i.slRank! <= TAKE_PER_DAY + reserve && !(held?.has(i.code) ?? false))
      .sort((a, b) => a.slRank! - b.slRank!)
      .slice(0, TAKE_PER_DAY),
  );
  return inputs.filter((i) => !isSl(i) || keep.has(i));
}

/** The highest rank the pick table allows (its CHECK rank BETWEEN 1 AND 10). */
export const PICK_RANK_MAX = 10; // threshold-ok: pick.rank CHECK (migration 0010)

/**
 * D-982: inputs placed after a profile's own picks, in the places they leave free, up to `perProfile`
 * a profile and never beyond PICK_RANK_MAX (the candidate picks: they never displace a strategy or a
 * shortlist pick, whatever their label or rank score).
 */
export type ExtraInputs = { readonly inputs: readonly PickInput[]; readonly perProfile: number };

/**
 * AGT-113 + D-1000: the night's picks for every profile, in profile-name then rank order. A stock
 * belongs to one risk band only, so it appears in one of the three default profiles per night.
 */
export function generatePicks(
  allInputs: readonly PickInput[],
  ctx: GenerateContext,
  extras?: ExtraInputs,
  /** D-1858: when given, filled with why each candidate did not become a pick (never changes the picks). */
  skips?: SkipTally,
): Pick[] {
  const out: Pick[] = [];
  const bandOf = bandLookup(ctx.universe);
  for (const profile of Object.keys(ctx.picks.profiles).sort()) {
    const spec = ctx.picks.profiles[profile]!;
    const amount = ctx.picks.portfolioAmounts[profile];
    if (amount === undefined) continue; // no portfolio amount: nothing to size against
    // D-1908: reserve off (0) leaves the inputs exactly as they come
    const inputs =
      ctx.picks.reserveRanks > 0
        ? applyReserve(allInputs, ctx.held?.get(profile), ctx.picks.reserveRanks)
        : allInputs;
    // only inputs that can ever be picked are sorted (the order reads their scenario)
    const usable = (inp: PickInput) => eligible(inp, profile, spec.tiers, bandOf);
    const tally: Partial<Record<SkipReason, number>> = {};
    const skip = (r: SkipReason, n = 1) => {
      if (skips !== undefined) tally[r] = (tally[r] ?? 0) + n;
    };
    if (skips !== undefined) {
      for (const inp of inputs) {
        const why = ineligibleReason(inp, profile, spec.tiers, bandOf);
        if (why !== null) skip(why);
      }
      skips[profile] = tally;
    }
    const cmp = cmpForProfile(profile);
    const sorted = inputs.filter(usable).sort(cmp);
    const extraSorted = (extras?.inputs ?? []).filter(usable).sort(cmp);
    const caps = {
      maxPct: String(spec.maxPctPerPick),
      riskPct: String(spec.riskPctPerPick),
      amountMicro: BigInt(amount) * MICRO,
    };
    const perFamily = new Map<string, number>();
    const seen = new Set<string>();
    let rank = 0;
    // D-1856: append after the session's published picks, up to the table's rank limit
    const before = ctx.existing?.get(profile);
    const limit = ctx.existing === undefined ? ctx.picks.picksPerProfile : PICK_RANK_MAX;
    for (const e of before ?? []) {
      rank = Math.max(rank, e.rank);
      seen.add(e.code);
      perFamily.set(e.family, (perFamily.get(e.family) ?? 0) + 1);
    }
    for (const [i, inp] of sorted.entries()) {
      if (rank >= limit) {
        skip("rank_full", sorted.length - i);
        break;
      }
      if (seen.has(inp.code)) {
        skip("held");
        continue; // one pick per company per profile
      }
      if ((perFamily.get(inp.family) ?? 0) >= ctx.picks.picksMaxPerFamily) {
        skip("family_cap");
        continue;
      }
      const pick = build(inp, profile, rank + 1, ctx, caps, spec.tiers);
      if (pick === null) {
        skip("size");
        continue;
      }
      rank += 1;
      seen.add(inp.code);
      perFamily.set(inp.family, (perFamily.get(inp.family) ?? 0) + 1);
      out.push(pick);
    }
    // D-1907: an aggressive profile that found nothing in its own band takes the balanced band's
    // candidates next (same tiers, same basics, its own order), so its money is not left idle
    if (
      profile === "aggressive" &&
      ctx.picks.bandFallback === 1 &&
      rank === 0 &&
      (before ?? []).length === 0
    ) {
      const fallback = inputs
        .filter(
          (inp) =>
            spec.tiers.includes(inp.tier) && bandOf(inp) === "balanced" && firstBlock(inp) === null,
        )
        .sort(cmp);
      for (const inp of fallback) {
        if (rank >= limit) break;
        if (seen.has(inp.code)) continue;
        if ((perFamily.get(inp.family) ?? 0) >= ctx.picks.picksMaxPerFamily) continue;
        const pick = build(inp, profile, rank + 1, ctx, caps, spec.tiers);
        if (pick === null) continue;
        rank += 1;
        seen.add(inp.code);
        perFamily.set(inp.family, (perFamily.get(inp.family) ?? 0) + 1);
        out.push(pick);
      }
    }
    let extra = 0;
    for (const inp of extraSorted) {
      if (extra >= (extras?.perProfile ?? 0) || rank >= PICK_RANK_MAX) break;
      if (seen.has(inp.code)) continue;
      const pick = build(inp, profile, rank + 1, ctx, caps, spec.tiers);
      if (pick === null) continue;
      rank += 1;
      extra += 1;
      seen.add(inp.code);
      out.push(pick);
    }
  }
  return out;
}
