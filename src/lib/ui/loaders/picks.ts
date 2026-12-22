// Picks loaders: the profile page, "Why this pick" and the track record (UXN-040..045, ARN-095;
// docs/M7_design.md 3 rows 5..7; D-136 draft). Stored, published numbers only. A masked user (UX-009,
// DAT-124) gets "Stock A" for the code, no company name, no prices, the ISO week instead of exact
// dates and masked free text; the figures that carry no price (probabilities, counts) stay.
import { getConfig } from "@/lib/config/store";
import { chanceDisplay, chanceLine, type ChanceDisplay } from "@/lib/picks/chance";
import { nightGate } from "@/lib/picks/nightGate";
import type { NightHealthView } from "@/lib/picks/nightHealthTypes";

export type { NightHealthView };
import { ledgerProves, ledgerWordingOn, type ProofScope } from "@/lib/picks/proofWording";
import { CANDIDATE_RULE_PREFIX, isCandidateRule } from "@/lib/picks/candidates";
import { familyStatusMap } from "@/lib/cortex/store/status";
import { modelSuccess, successLine, type ModelSuccess } from "@/lib/picks/success";
import {
  benchmarkLabel,
  outcomeBasisLabel,
  type BenchBasis,
  type OutcomeBasisValue,
} from "@/lib/picks/benchmark";
import { vsMarketSummary, type VsMarketSummary } from "@/lib/picks/vsMarket";
import { buildScoreboard, type Scoreboard } from "@/lib/picks/scoreboard";
import { displayName, formatDay, formatPpm, isoWeek, MISSING } from "@/lib/view/format";
import { dateStaleness } from "@/lib/view/staleness";
import { maskText, PRICE_HIDDEN } from "@/lib/view/mask";
import { readWrittenForProfile } from "@/lib/steelman/reflectRead";
import { opaqueDigest } from "@/lib/view/opaqueRef";
import { soft, strategyNames } from "./common";
import { MY_PROFILES } from "@/lib/picks/portfolioConfig";
import { melTime } from "./pickAlerts";
import { cardHref } from "./cards";
import { loadPickNow, ppmOf } from "./pickNow";
import { LATEST_READ_MAX, newerThanClose, readLatestQuotes } from "@/lib/data/quotes/latest";
import {
  isDateParam,
  maskKit,
  maskKitByDate,
  money,
  priceMicro,
  todayD,
  type LoaderEnv,
  type LoaderState,
  type MoneyView,
} from "./shell";

const STALE_DAYS = 4; // threshold-ok: nightly picks; a long weekend is 3 days, one more is late
const TRACK_ROWS = 200; // threshold-ok: bounded list, newest first
const DEFAULT_PROFILE = "balanced";
const PROFILE_RE = /^[a-z][a-z_]{0,23}$/;
const PK_RE = /^pk:([0-9a-f]{16})$/;
const MAX_REF_ROWS = 5000; // threshold-ok: bound of the reference resolve scan
const ID_RE = /^(\d{4}-\d{2}-\d{2})\.([a-z][a-z_]{0,23})\.(\d{1,2})$/;

/** `pk:` plus the keyed digest of the readable id (date.profile.rank). */
export const pickRef = (realId: string): string => "pk:" + opaqueDigest("pk", realId);

/** Re-exported for the reviews loader (section 7a), so this file stays the one page-side importer of src/lib/picks (D-136). */
export { modelSuccess, successLine };
/** UXN-309 order, re-exported for the Picks page (D-136: only this loader imports src/lib/picks). */
export { sortPicks } from "@/lib/picks/sort";
/** D-984: the candidate-pick test, re-exported for the pages (D-136: only this loader imports picks). */
export { isCandidateRule };

/** The id shown in links: readable for an unmasked viewer, opaque for a masked one (no date in the URL). */
const publicPickId = (realId: string, masked: boolean): string =>
  masked ? pickRef(realId) : realId;

async function resolvePickRef(env: LoaderEnv, ref: string): Promise<string | null> {
  const r = await env.main.execute({
    sql: "SELECT d, profile, rank FROM pick WHERE market = ? ORDER BY d DESC, profile, rank LIMIT ?",
    args: [env.market, MAX_REF_ROWS],
  });
  for (const x of r.rows) {
    const real = `${String(x.d)}.${String(x.profile)}.${Number(x.rank)}`; // money-float-ok: SQL integer column
    if (pickRef(real) === ref) return real;
  }
  return null;
}

/** UXN-302: when the list was published and which prices it is based on (the week for a masked user). */
export function pickStamp(createdAt: string | null, d: string, masked: boolean): string {
  const time = createdAt ? melTime(createdAt) : MISSING;
  const day = masked ? (isoWeek(d) ?? MISSING) : formatDay(d);
  return time === MISSING
    ? `Published ${day} from closing prices`
    : `Published ${time} on ${day} from closing prices`;
}

export type PicksQuery = { profile: string; d?: string };

async function profileNames(env: LoaderEnv): Promise<string[]> {
  try {
    const v = await getConfig(env.main, "pick_profiles");
    if (typeof v === "object" && v !== null) return Object.keys(v).sort();
  } catch {
    // fall through
  }
  return [DEFAULT_PROFILE];
}

/** `?profile=&d=`: null when a value is not allowed (unknown profile, malformed date). */
export async function parsePicksQuery(
  env: LoaderEnv,
  sp: URLSearchParams,
): Promise<PicksQuery | null> {
  const names = await profileNames(env);
  const profile =
    sp.get("profile") ?? (names.includes(DEFAULT_PROFILE) ? DEFAULT_PROFILE : names[0]!);
  if (!PROFILE_RE.test(profile) || !names.includes(profile)) return null;
  const d = sp.get("d");
  if (d !== null && d !== "" && !isDateParam(d)) return null;
  return { profile, d: d || undefined };
}

/**
 * D-1896: the codes of `codes` (at most one list, 10 picks) that the profile's "My portfolio" holds now, with the first
 * buy day. One bounded query; a profile without a portfolio, or a read failure, gives an empty map.
 */
async function loadHeldSince(
  env: LoaderEnv,
  profile: string,
  codes: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (codes.length === 0 || !(MY_PROFILES as readonly string[]).includes(profile)) return out;
  const r = await soft(
    async () =>
      (
        await env.main.execute({
          sql: `SELECT code, MIN(entry_d) AS d FROM pick_portfolio_hold
                WHERE market = ? AND profile = ? AND code IN (${codes.map(() => "?").join(", ")})
                GROUP BY code`,
          args: [env.market, profile, ...codes],
        })
      ).rows,
    [],
  );
  for (const x of r) out.set(String(x.code), String(x.d));
  return out;
}

/** Where a closed result sits against the range published with the pick (UXN-043). */
export function rangePosition(
  netPpm: number | null,
  badPpm: number | null,
  goodPpm: number | null,
): "inside" | "below" | "above" | null {
  if (netPpm === null || badPpm === null || goodPpm === null) return null;
  return netPpm < badPpm ? "below" : netPpm > goodPpm ? "above" : "inside";
}

export type PickRowView = {
  id: string;
  rank: number;
  /** Friendly strategy name of the family (UXN-039), or the family code when no name is stored. */
  familyName: string;
  /** Plain-words description of the family for the badge sheet (same text as the Strategies tab, UXN-311). */
  familyInfo: {
    oneLiner: string;
    buys: string;
    sells: string;
    worksBest: string;
    mainRisk: string;
  } | null;
  /** Stop and aim as ppm of the reference price (the "-8%" and "+10%" of UXN-040). */
  stopPpm: number | null;
  aimPpm: number | null;
  /**
   * The price the pick is based on: the buy price once bought, else the pick-night close
   * (reference); null for a masked viewer. `entryBought` tells which of the two it is.
   */
  entry: MoneyView | null;
  entryBought: boolean;
  /** The day of that close (the day the pick was published); null for a masked viewer. */
  lastCloseD: string | null;
  /**
   * The current price (delayed quote if newer than the close, else the close) with its change from
   * the entry. `money` and `label` are null for a masked viewer (percentage only); null when no price.
   */
  now: { money: MoneyView | null; changePpm: number | null; label: string | null } | null;
  /** Suggested size and the loss if the stop is hit (before fees); null for a masked user. */
  size: MoneyView | null;
  riskAtStop: MoneyView | null;
  /** Tracked state of the pick (UXN-043); null before tracking starts. */
  outcome: {
    state: string;
    entry: MoneyView | null;
    exitReason: string | null;
    netPpm: number | null;
    /** D-187: why a nightly check withdrew it (state missed), else null. */
    withdrawnReason: string | null;
  } | null;
  /** The code, or "Stock A" for a masked user. */
  stock: string;
  company: string | null;
  family: string;
  tier: string;
  label: string;
  buyUpTo: MoneyView | null;
  stop: MoneyView | null;
  aim: MoneyView | null;
  validUntil: string;
  /** Bad / typical / good case as ppm of the entry price; null = not enough similar cases. */
  scenario: { badPpm: number; typicalPpm: number; goodPpm: number; n: number } | null;
  aimReachPpm: number | null;
  /** D-1862: no past similar trades (n_similar 0): no cases or figures, plain "Unproven". */
  unproven: boolean;
  timeFrameSessions: number | null;
  basedOn: string[];
  /** Link to the Decision Card; opaque `ck:` reference for a masked user. */
  cardHref: string | null;
  /** UXN-308: "Chance of a net gain" or "Not enough history yet" (every family is in shadow today). */
  chance: ChanceDisplay;
  chanceText: string;
  /** Typical past result in ppm (the expected-gain line and the sort key); null when not enough cases. */
  expectedGainPpm: number | null;
  /** UXN-302: published time and data basis, e.g. "Published 18:10 on 2026-11-01 from closing prices". */
  stamp: string;
  /** D-984: picked by a candidate measure being tested (rule version CAND.*), shown with a badge. */
  candidate: boolean;
  /**
   * D-1896 (Owner 2026-12-10): the profile's "My portfolio" already holds this stock from an earlier pick, so a new
   * waiting pick of it is shown as held, not "Waiting to buy". `heldSince` is the first buy day (null when masked).
   */
  held: boolean;
  heldSince: string | null;
  /** D-1915 (key picks_health_gate): the latest night is not verified, so no parcel is shown. */
  noParcel?: boolean;
};

export type PicksModel = {
  /** D-1915: the latest night's health, present only with picks_health_gate on. */
  night?: NightHealthView;
  state: LoaderState;
  masked: boolean;
  profile: string;
  profiles: string[];
  /** Publication date shown (exact for the Owner, ISO week for a masked user). */
  d: string | null;
  /** The real list date, for server-side joins only (alert chips); never rendered. */
  realD: string | null;
  staleText: string | null;
  success: (ModelSuccess & { line: string; basisLabel?: string; ledgerWording?: boolean }) | null;
  picks: PickRowView[];
};

async function successFor(
  env: LoaderEnv,
  profile: string,
  d: string,
  scopes: readonly ProofScope[],
) {
  const minN = Number(await getConfig(env.main, "pick_success_min_n"));
  const confidence = Number(await getConfig(env.main, "cif_confidence"));
  const measured = await modelSuccess(env.main, {
    market: env.market,
    profile,
    d,
    minN,
    confidence,
  });
  // D-1914: with the key on, the wording flag is the ledger, never the nightly comparison
  const ledgerWording = await ledgerWordingOn(env.main);
  const s = ledgerWording
    ? { ...measured, beatsLuck: ledgerProves(scopes), ledgerWording }
    : measured;
  // ARN-123 (D-1785): the money basis the closed results were settled on ("Price only" for rows from
  // before M18, "Total return" for later ones, both named when the record holds both).
  const bases = await env.main.execute({
    sql: `SELECT DISTINCT outcome_basis FROM pick_outcome
          WHERE market = ? AND profile = ? AND kind = 'pick' AND state = 'closed'`,
    args: [env.market, profile],
  });
  const basisLabel = outcomeBasisLabel(
    bases.rows.map((x) => String(x.outcome_basis) as OutcomeBasisValue),
  );
  // The "since" date is a trade date: a masked user sees the week (UX-009). The line has a short date.
  if (env.mask.masked) {
    return {
      ...s,
      since: s.since === null ? null : (isoWeek(s.since) ?? MISSING),
      line: successLine({ ...s, since: null }),
      basisLabel,
    };
  }
  return { ...s, line: successLine(s), basisLabel };
}

const toNum = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v)); // money-float-ok: SQL integer column
const parseList = (json: unknown): string[] => {
  try {
    const v: unknown = JSON.parse(String(json));
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** Every pick code of a date (all profiles): they join the active set so letters match across pages. */
async function pickCodes(env: LoaderEnv, d: string): Promise<string[]> {
  const r = await env.main.execute({
    sql: "SELECT DISTINCT code FROM pick WHERE market = ? AND d = ?",
    args: [env.market, d],
  });
  return r.rows.map((x) => String(x.code));
}

async function pickCodesInRange(
  env: LoaderEnv,
  rows: ReadonlyArray<{ d: string }>,
): Promise<Array<{ d: string; code: string }>> {
  if (rows.length === 0) return [];
  const ds = rows.map((x) => x.d).sort();
  const r = await env.main.execute({
    sql: "SELECT DISTINCT d, code FROM pick WHERE market = ? AND d >= ? AND d <= ?",
    args: [env.market, ds[0]!, ds[ds.length - 1]!],
  });
  return r.rows.map((x) => ({ d: String(x.d), code: String(x.code) }));
}

/** The current-price view of one pick: change from the entry (exact ppm); no price or time when masked. */
function nowView(
  n: { micro: bigint; label: string } | undefined,
  entry: unknown,
  masked: boolean,
  currency: string,
): PickRowView["now"] {
  if (n === undefined) return null;
  return {
    money: masked ? null : money(n.micro.toString(), currency),
    changePpm: ppmOf(n.micro, entry),
    label: masked ? null : n.label,
  };
}

export async function loadPicks(env: LoaderEnv, q: PicksQuery): Promise<PicksModel> {
  const market = env.market;
  const profiles = await profileNames(env);
  const latest = await env.main.execute({
    sql: "SELECT MAX(d) AS d FROM pick WHERE market = ? AND profile = ? AND d <= ?",
    args: [market, q.profile, q.d ?? "9999-12-31"],
  });
  const d = latest.rows[0]?.d ? String(latest.rows[0].d) : null;
  const night = await nightGate(env.main, { market, now: env.now.toISOString() });
  const noParcel = night?.state === "failed";
  const base: PicksModel = {
    ...(night ? { night } : {}),
    state: "empty",
    masked: env.mask.masked,
    profile: q.profile,
    profiles,
    d: null,
    realD: null,
    staleText: null,
    success: null,
    picks: [],
  };
  if (d === null) return base;
  const rows = await env.main.execute({
    sql: `SELECT p.rank, p.code, p.family, p.tier, p.label, p.buy_max_micro, p.stop_micro, p.aim_micro,
                 p.valid_until_d, p.bad_ppm, p.typical_ppm, p.good_ppm, p.n_similar, p.aim_reach_ppm,
                 p.time_frame_sessions, p.rule_version, p.based_on_json, p.card_id, p.created_at, i.name, p.reference_micro,
                 p.size_micro, p.risk_micro, o.state AS o_state, o.entry_micro AS o_entry,
                 o.exit_reason AS o_reason, o.net_ppm AS o_net,
                 (SELECT c.reason FROM pick_check c WHERE c.market = p.market AND c.d = p.d
                   AND c.profile = p.profile AND c.rank = p.rank AND c.valid = 0 LIMIT 1) AS o_withdrawn
          FROM pick p LEFT JOIN instrument i ON i.market = p.market AND i.code = p.code
            LEFT JOIN pick_outcome o ON o.market = p.market AND o.d = p.d AND o.profile = p.profile
              AND o.rank = p.rank AND o.kind = 'pick'
          WHERE p.market = ? AND p.d = ? AND p.profile = ? ORDER BY p.rank LIMIT 10`,
    args: [market, d, q.profile],
  });
  const masked = env.mask.masked;
  const kit = masked ? await maskKit(env, d, await pickCodes(env, d)) : null;
  const t = (s: string): string => (kit ? maskText(s, kit.aliases, kit.lookup) : s);
  const names = await soft(() => strategyNames(env.main), {});
  const statuses = await soft(() => familyStatusMap(env.main, market, d), null);
  const ledgerOnly = await ledgerWordingOn(env.main);
  const nowOf = await loadPickNow(
    env.main,
    market,
    rows.rows.map((x) => String(x.code)),
  );
  const heldOf = await loadHeldSince(
    env,
    q.profile,
    rows.rows.map((x) => String(x.code)),
  );
  const picks: PickRowView[] = rows.rows.map((x) => {
    const code = String(x.code);
    // D-984: a candidate pick has no past trades; its stored cases are the plan, so none is shown
    const candidate = isCandidateRule(String(x.rule_version ?? ""));
    const scenario =
      candidate || x.bad_ppm === null || x.typical_ppm === null || x.good_ppm === null
        ? null
        : {
            badPpm: Number(x.bad_ppm),
            typicalPpm: Number(x.typical_ppm),
            goodPpm: Number(x.good_ppm),
            n: Number(x.n_similar),
          }; // money-float-ok: SQL integer columns
    // D-1862: a strategy pick with no past similar trades shows the plain word "Unproven", never 0 % or a case
    const unproven = !candidate && scenario === null && Number(x.n_similar) === 0; // money-float-ok: SQL integer column
    const valid = String(x.valid_until_d);
    const bought = x.o_state === "bought" && x.o_entry !== null;
    // No stored p exists for a V1 pick, so the display is always "no_history" until a family is allowed.
    const chance = chanceDisplay({
      status: statuses?.[String(x.family) as keyof typeof statuses] ?? "shadow",
      p: null,
      lo: null,
      hi: null,
      nEff: null,
      slopeUb: null,
      hideBelow: 1,
      ...(ledgerOnly ? { ledgerFamily: String(x.family) } : {}),
    });
    return {
      id: publicPickId(`${d}.${q.profile}.${Number(x.rank)}`, masked),
      rank: Number(x.rank), // money-float-ok: SQL integer column
      familyName: names[String(x.family)]
        ? displayName(names[String(x.family)]!.name)
        : String(x.family),
      familyInfo: names[String(x.family)]
        ? {
            oneLiner: names[String(x.family)]!.one_liner,
            buys: names[String(x.family)]!.buys,
            sells: names[String(x.family)]!.sells,
            worksBest: names[String(x.family)]!.works_best,
            mainRisk: names[String(x.family)]!.main_risk,
          }
        : null,
      stopPpm: ppmOf(x.stop_micro, x.reference_micro),
      aimPpm: ppmOf(x.aim_micro, x.reference_micro),
      entry: masked
        ? null
        : bought
          ? money(String(x.o_entry), env.currency)
          : x.reference_micro === null
            ? null
            : money(String(x.reference_micro), env.currency),
      entryBought: !masked && bought,
      lastCloseD: masked ? null : d,
      now: nowView(nowOf.get(code), bought ? x.o_entry : x.reference_micro, masked, env.currency),
      size: masked || noParcel ? null : money(String(x.size_micro), env.currency),
      riskAtStop: masked || noParcel ? null : money(String(x.risk_micro), env.currency),
      ...(noParcel ? { noParcel } : {}),
      outcome:
        x.o_state === null
          ? null
          : {
              state: String(x.o_state),
              entry: masked || x.o_entry === null ? null : money(String(x.o_entry), env.currency),
              exitReason: x.o_reason === null ? null : String(x.o_reason),
              netPpm: toNum(x.o_net),
              withdrawnReason: x.o_withdrawn === null ? null : String(x.o_withdrawn),
            },
      stock: kit ? kit.aliases.label(code) : code,
      company: masked ? null : x.name === null ? null : displayName(String(x.name), { code }),
      family: String(x.family),
      tier: String(x.tier),
      label: String(x.label),
      buyUpTo: masked ? null : money(String(x.buy_max_micro), env.currency),
      stop: masked ? null : money(String(x.stop_micro), env.currency),
      aim: masked ? null : money(String(x.aim_micro), env.currency),
      validUntil: masked ? (isoWeek(valid) ?? MISSING) : valid,
      scenario,
      aimReachPpm: toNum(x.aim_reach_ppm),
      unproven,
      timeFrameSessions: toNum(x.time_frame_sessions),
      basedOn: parseList(x.based_on_json).map(t),
      cardHref: x.card_id === null ? null : cardHref(String(x.card_id), masked),
      chance,
      chanceText: chanceLine(chance),
      expectedGainPpm: scenario ? scenario.typicalPpm : null,
      stamp: pickStamp(x.created_at === null ? null : String(x.created_at), d, masked),
      candidate,
      held: heldOf.has(code),
      heldSince: masked ? null : (heldOf.get(code) ?? null),
    };
  });
  const stale = dateStaleness(d, todayD(env), STALE_DAYS);
  return {
    ...base,
    state: picks.length === 0 ? "empty" : stale.state === "stale" ? "stale" : "ok",
    d: masked ? (isoWeek(d) ?? MISSING) : d,
    realD: d,
    staleText: stale.state === "stale" ? stale.text : null,
    success: await successFor(
      env,
      q.profile,
      d,
      rows.rows.map((x) => ({ family: String(x.family), ruleVersion: String(x.rule_version) })),
    ),
    picks,
  };
}

// ---- Why this pick ---------------------------------------------------------------------------------

export type PickDetailModel = {
  masked: boolean;
  profile: string;
  /** The live record beats the luck check (drops "Model not proven yet" from the honesty line). */
  beatsLuck: boolean;
  /** D-1914: `beatsLuck` is then the profit ledger, and the line reads "Profit: not proven." without an entry. */
  ledgerWording: boolean;
  pick: PickRowView;
  factors: Array<{
    factor: string;
    value: string;
    bucket: number | null;
    n: number | null;
    effect: string;
  }>;
  outcome: {
    state: string;
    entry: MoneyView | null;
    exit: MoneyView | null;
    exitReason: string | null;
    netPpm: number | null;
    netText: string;
  } | null;
};

export const parsePickId = (id: string): { d: string; profile: string; rank: number } | null => {
  const m = ID_RE.exec(id);
  if (!m || !isDateParam(m[1]!)) return null;
  const rank = Number(m[3]);
  return rank >= 1 && rank <= 10 ? { d: m[1]!, profile: m[2]!, rank } : null;
};

/** One pick with its factors and tracked outcome; null when the id is malformed or not stored. */
export async function loadPickDetail(env: LoaderEnv, id: string): Promise<PickDetailModel | null> {
  // A masked viewer can only follow an opaque reference: a readable id gives the same null as an unknown one.
  const real = PK_RE.test(id) ? await resolvePickRef(env, id) : env.mask.masked ? null : id;
  const key = real === null ? null : parsePickId(real);
  if (key === null) return null;
  const market = env.market;
  const model = await loadPicks(env, { profile: key.profile, d: key.d });
  const pick = model.picks.find((p) => p.rank === key.rank);
  if (!pick) return null;
  const r = await env.main.execute({
    sql: `SELECT p.code, p.factors_json, o.state, o.entry_micro, o.exit_micro, o.exit_reason, o.net_ppm
          FROM pick p LEFT JOIN pick_outcome o ON o.market = p.market AND o.d = p.d
            AND o.profile = p.profile AND o.rank = p.rank AND o.kind = 'pick'
          WHERE p.market = ? AND p.d = ? AND p.profile = ? AND p.rank = ?`,
    args: [market, key.d, key.profile, key.rank],
  });
  const x = r.rows[0];
  if (!x) return null;
  const masked = env.mask.masked;
  const kit = masked ? await maskKit(env, key.d, await pickCodes(env, key.d)) : null;
  const t = (s: string): string => (kit ? maskText(s, kit.aliases, kit.lookup) : s);
  let factors: PickDetailModel["factors"] = [];
  try {
    const v: unknown = JSON.parse(String(x.factors_json));
    if (Array.isArray(v)) {
      factors = v.map((f) => {
        const o = (typeof f === "object" && f !== null ? f : {}) as Record<string, unknown>;
        const effect = typeof o.effectPpm === "number" ? o.effectPpm : null;
        return {
          factor: t(String(o.factor ?? "")),
          value: t(String(o.value ?? "")),
          bucket: typeof o.bucket === "number" ? o.bucket : null,
          n: typeof o.n === "number" ? o.n : null,
          effect: o.enough === false ? "not enough history" : formatPpm(effect),
        };
      });
    }
  } catch {
    factors = [];
  }
  const net = toNum(x.net_ppm);
  return {
    masked,
    profile: key.profile,
    beatsLuck: model.success?.beatsLuck ?? false,
    ledgerWording: model.success?.ledgerWording ?? false,
    pick,
    factors,
    outcome:
      x.state === null
        ? null
        : {
            state: String(x.state),
            entry:
              masked || x.entry_micro === null ? null : money(String(x.entry_micro), env.currency),
            exit:
              masked || x.exit_micro === null ? null : money(String(x.exit_micro), env.currency),
            exitReason: x.exit_reason === null ? null : String(x.exit_reason),
            netPpm: net,
            netText: net === null ? "not closed yet" : formatPpm(net),
          },
  };
}

// ---- track record ----------------------------------------------------------------------------------

export type { Scoreboard };
export type TrackRow = {
  id: string;
  d: string;
  stock: string;
  state: string;
  exitReason: string | null;
  /** D-187: why a nightly check withdrew it (state missed), else null. */
  withdrawnReason: string | null;
  netPpm: number | null;
  entry: MoneyView | null;
  exit: MoneyView | null;
  /** The levels and range published with the pick (UXN-043); prices are null for a masked user. */
  published: {
    buyUpTo: MoneyView | null;
    stop: MoneyView | null;
    aim: MoneyView | null;
    badPpm: number | null;
    goodPpm: number | null;
  };
  /** M22 C3 (AGT-146, D-1425): the AI-written note looking back at a settled pick; null when none was written. Masked as the row is. */
  lookingBack: string | null;
  /** D-1862 / D-1873: no past similar trades behind the pick; shown as Unproven. */
  unproven: boolean;
  /** A closed result against the published range. */
  position: "inside" | "below" | "above" | null;
  /** ARN-103/UXN-288: the stored market figures of a settled pick; null before settlement. */
  vsMarket: {
    marketRetPpm: number;
    /** pick net minus market return; null for a missed pick. */
    vsPpm: number | null;
    missed: boolean;
    basis: BenchBasis;
    basisLabel: string;
    windowFromD: string;
    windowToD: string;
  } | null;
};
export type TrackModel = {
  state: LoaderState;
  masked: boolean;
  profile: string;
  profiles: string[];
  success: (ModelSuccess & { line: string; basisLabel?: string }) | null;
  rows: TrackRow[];
  /** D-1873: counts and averages over the listed picks, losses included, against the market. */
  scoreboard: Scoreboard;
  /** ARN-104: summary over filled, settled picks (missed excluded); null with no settled rows. */
  vsMarket: (VsMarketSummary & { basisLabel: string }) | null;
};

/** A price figure as the reflections write it: two decimals (a percentage has one). */
const PRICE_NUMBER_RE = /\b\d+\.\d{2}\b/g;

/**
 * M22 C3 (D-1425): the written reflections of the listed picks, set on their rows. Soft: a failed read leaves the rows without
 * a note. A masked viewer gets the note through `maskText` (codes and names to letters, dates to weeks) and with every price
 * figure hidden, as the row hides its prices (O-54). `not_written` rows show nothing.
 */
async function attachLookingBack(
  env: LoaderEnv,
  profile: string,
  raw: ReadonlyArray<{ d: string; code: string; x: Record<string, unknown> }>,
  rows: TrackRow[],
  kit: Awaited<ReturnType<typeof maskKitByDate>> | null,
): Promise<void> {
  if (raw.length === 0) return;
  const days = raw.map((r) => r.d).sort();
  try {
    const r = await readWrittenForProfile(env.main, {
      market: env.market,
      profile,
      fromD: days[0]!,
      toD: days[days.length - 1]!,
      limit: TRACK_ROWS,
    });
    const byId = new Map(
      r.map((x) => [publicPickId(`${x.d}.${profile}.${x.rank}`, env.mask.masked), x]),
    );
    for (const row of rows) {
      const hit = byId.get(row.id);
      if (!hit) continue;
      const d = hit.d;
      const text = hit.text;
      row.lookingBack = kit
        ? maskText(text, kit.aliasOf(d), kit.lookup).replace(PRICE_NUMBER_RE, PRICE_HIDDEN)
        : text;
    }
  } catch {
    // no note shown
  }
}

export async function loadTrackRecord(env: LoaderEnv, q: { profile: string }): Promise<TrackModel> {
  const market = env.market;
  const r = await env.main.execute({
    sql: `SELECT o.d, o.rank, o.code, o.state, o.exit_reason, o.net_ppm, o.entry_micro, o.exit_micro,
                 p.buy_max_micro, p.stop_micro, p.aim_micro, p.bad_ppm, p.good_ppm, p.n_similar,
                 m.market_ret_ppm, m.vs_market_ppm, m.missed AS m_missed, m.basis AS m_basis,
                 m.window_from_d, m.window_to_d,
                 (SELECT c.reason FROM pick_check c WHERE c.market = p.market AND c.d = p.d
                   AND c.profile = p.profile AND c.rank = p.rank AND c.valid = 0 LIMIT 1) AS withdrawn
          FROM pick_outcome o JOIN pick p ON p.market = o.market AND p.d = o.d
            AND p.profile = o.profile AND p.rank = o.rank
          LEFT JOIN pick_market m ON m.market = o.market AND m.d = o.d AND m.profile = o.profile
            AND m.rank = o.rank AND m.kind = o.kind
          WHERE o.market = ? AND o.profile = ? AND o.kind = 'pick'
          ORDER BY o.d DESC, o.rank LIMIT ?`,
    args: [market, q.profile, TRACK_ROWS],
  });
  const profiles = await profileNames(env);
  const masked = env.mask.masked;
  const raw = r.rows.map((x) => ({ d: String(x.d), code: String(x.code), x }));
  // Letters must match the other pages: every pick of those dates joins the active set.
  const kit = masked
    ? await maskKitByDate(env, [...raw, ...(await pickCodesInRange(env, raw))])
    : null;
  const rows: TrackRow[] = raw.map(({ d, code, x }) => ({
    id: publicPickId(`${d}.${q.profile}.${Number(x.rank)}`, masked),
    d: masked ? (isoWeek(d) ?? MISSING) : d,
    stock: kit ? kit.aliasOf(d).label(code) : code,
    state: String(x.state),
    exitReason: x.exit_reason === null ? null : String(x.exit_reason),
    withdrawnReason: x.withdrawn === null ? null : String(x.withdrawn),
    netPpm: toNum(x.net_ppm),
    entry: masked || x.entry_micro === null ? null : money(String(x.entry_micro), env.currency),
    exit: masked || x.exit_micro === null ? null : money(String(x.exit_micro), env.currency),
    published: {
      buyUpTo: masked ? null : money(String(x.buy_max_micro), env.currency),
      stop: masked ? null : money(String(x.stop_micro), env.currency),
      aim: masked ? null : money(String(x.aim_micro), env.currency),
      badPpm: toNum(x.bad_ppm),
      goodPpm: toNum(x.good_ppm),
    },
    lookingBack: null,
    unproven: Number(x.n_similar) === 0, // money-float-ok: SQL integer column
    position:
      String(x.state) === "closed"
        ? rangePosition(toNum(x.net_ppm), toNum(x.bad_ppm), toNum(x.good_ppm))
        : null,
    vsMarket:
      x.market_ret_ppm === null || x.market_ret_ppm === undefined
        ? null
        : {
            marketRetPpm: Number(x.market_ret_ppm), // money-float-ok: ppm column
            vsPpm: toNum(x.vs_market_ppm),
            missed: Number(x.m_missed) === 1,
            basis: String(x.m_basis) as BenchBasis,
            basisLabel: benchmarkLabel(String(x.m_basis) as BenchBasis),
            windowFromD: masked
              ? (isoWeek(String(x.window_from_d)) ?? MISSING)
              : String(x.window_from_d),
            windowToD: masked ? (isoWeek(String(x.window_to_d)) ?? MISSING) : String(x.window_to_d),
          },
  }));
  await attachLookingBack(env, q.profile, raw, rows, kit);
  const settled = rows.filter((x) => x.vsMarket !== null);
  const vsMarket =
    settled.length === 0
      ? null
      : {
          ...vsMarketSummary(settled.map((x) => ({ vsMarketPpm: x.vsMarket!.vsPpm }))),
          basisLabel: benchmarkLabel(
            settled.every((x) => x.vsMarket!.basis === "total_return")
              ? "total_return"
              : "price_only",
          ),
        };
  return {
    state: rows.length === 0 ? "empty" : "ok",
    masked,
    profile: q.profile,
    profiles,
    success: rows.length === 0 ? null : await successFor(env, q.profile, todayD(env), []),
    rows,
    scoreboard: buildScoreboard(rows, TRACK_ROWS),
    vsMarket,
  };
}

// ---- Pick history (Owner 2026-11-10): one row per published pick, paged, filtered by status --------

/** D-1858: the History tab's "All profiles" choice (the `profile` value that drops the profile filter). */
export const ALL_PROFILES = "all";

/** Status filter of the History tab; "all" is the default (D-1858: every published pick). */
export const HISTORY_FILTERS = [
  "open",
  "closed",
  "profit",
  "loss",
  "not_traded",
  "waiting",
  "candidate",
  "all",
] as const;
export type HistoryFilter = (typeof HISTORY_FILTERS)[number];
// "In profit" / "In loss": a closed trade by its result after costs; an open one by its last close
// against the buy price (the latest close of the code, read with the price_bar key)
const LAST_CLOSE_MICRO = `(SELECT pb.c FROM price_bar pb WHERE pb.market = o.market AND pb.code = o.code
  ORDER BY pb.d DESC LIMIT 1) * 1000000`;
// The price of an open trade is the one its row shows: a delayed quote newer than the close when there is
// one (the `live` CTE of loadPickHistory), else the last close. Display only (ARN-021).
const resultWhere = (kind: "profit" | "loss", live: boolean): string => {
  const price = live
    ? `COALESCE((SELECT lv.micro FROM live lv WHERE lv.code = o.code), ${LAST_CLOSE_MICRO})`
    : LAST_CLOSE_MICRO;
  return kind === "profit"
    ? `((o.state = 'closed' AND o.net_ppm > 0) OR (o.state = 'bought' AND ${price} > o.entry_micro))`
    : `((o.state = 'closed' AND o.net_ppm < 0) OR (o.state = 'bought' AND ${price} < o.entry_micro))`;
};

/** Newer-than-close delayed prices of the codes of open picks (chunks of 200, no OFFSET). */
async function liveOpenPrices(env: LoaderEnv, market: string): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  const open = await soft(
    async () =>
      (
        await env.main.execute({
          sql: "SELECT DISTINCT code FROM pick_outcome WHERE market = ? AND kind = 'pick' AND state = 'bought'",
          args: [market],
        })
      ).rows.map((r) => String(r.code)),
    [] as string[],
  );
  for (let i = 0; i < open.length; i += LATEST_READ_MAX) {
    const chunk = open.slice(i, i + LATEST_READ_MAX);
    const closes = await soft(
      async () =>
        (
          await env.main.execute({
            sql: `SELECT pb.code, pb.d FROM price_bar pb
                  WHERE pb.market = ? AND pb.code IN (${chunk.map(() => "?").join(", ")})
                    AND pb.d = (SELECT MAX(x.d) FROM price_bar x WHERE x.market = pb.market AND x.code = pb.code)`,
            args: [market, ...chunk],
          })
        ).rows,
      [],
    );
    const closeD = new Map(closes.map((c) => [String(c.code), String(c.d)]));
    const quotes = await soft(() => readLatestQuotes(env.main, market, chunk), new Map());
    for (const code of chunk) {
      const live = newerThanClose(quotes.get(code), closeD.get(code) ?? null);
      if (live) out.set(code, live.lastMicro);
    }
  }
  return out;
}
const HISTORY_STATE: Record<
  Exclude<HistoryFilter, "all" | "profit" | "loss" | "candidate">,
  string
> = {
  open: "bought",
  closed: "closed",
  not_traded: "missed",
  waiting: "waiting",
};
export const HISTORY_PAGE = 25; // threshold-ok: rows per page of a bounded UI list
const DAY_MS = 86_400_000; // threshold-ok: milliseconds per day

export type HistoryRow = {
  id: string;
  /** The risk profile the pick was published for (D-1858: shown on the all-profiles list). */
  profile: string;
  /** "Name (CODE)" for an unmasked viewer, the letter otherwise. */
  stock: string;
  /** The day the pick was published (the ISO week for a masked viewer). */
  pickedD: string;
  /** The published plan, for checking the trade against it; null for a masked viewer. */
  plan: { buyUpTo: MoneyView | null; stop: MoneyView | null; aim: MoneyView | null } | null;
  status: "open" | "closed" | "not_traded" | "waiting";
  entryD: string | null;
  entry: MoneyView | null;
  exitD: string | null;
  exit: MoneyView | null;
  exitReason: string | null;
  /** The latest price of an open trade (delayed quote, else the last close); null otherwise. */
  now: MoneyView | null;
  /** Calendar days from the buy to the sale, or to today while open. */
  daysHeld: number | null;
  /** Price change from the buy: to the sale, or to the latest price while open. */
  changePpm: number | null;
  /** A closed trade's result after costs. */
  netPpm: number | null;
  /** D-984: a pick of a candidate measure being tested. */
  candidate: boolean;
};

export type HistoryModel = {
  state: LoaderState;
  masked: boolean;
  profile: string;
  profiles: string[];
  filter: HistoryFilter;
  rows: HistoryRow[];
  /** Keyset cursor of the next (older) page, null on the last page or for a masked viewer. */
  next: string | null;
  /** True when this is not the first page. */
  paged: boolean;
};

const STATUS_OF: Record<string, HistoryRow["status"]> = {
  bought: "open",
  closed: "closed",
  missed: "not_traded",
  waiting: "waiting",
};

/**
 * `d.rank` of the last row of a page (one profile), or `d.profile.rank` (all profiles, D-1858: the
 * profile is part of the key so the order stays stable); anything else is no cursor (first page).
 */
export function parseHistoryCursor(
  v: unknown,
): { d: string; rank: number; profile: string | null } | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4}-\d{2}-\d{2})\.(?:([a-z][a-z_]{0,23})\.)?(\d{1,2})$/.exec(v);
  return m ? { d: m[1]!, rank: Number(m[3]), profile: m[2] ?? null } : null;
}

export function historyFilterOf(v: unknown): HistoryFilter {
  return (HISTORY_FILTERS as readonly unknown[]).includes(v) ? (v as HistoryFilter) : "all";
}

const dayCount = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS); // money-float-ok: day count

const changeOf = (from: bigint, to: bigint): number => Number(((to - from) * 1_000_000n) / from); // money-float-ok: ppm of exact micro prices

export async function loadPickHistory(
  env: LoaderEnv,
  q: { profile: string; filter: HistoryFilter; cursor: string | null },
): Promise<HistoryModel> {
  const market = env.market;
  const masked = env.mask.masked;
  const after = masked ? null : parseHistoryCursor(q.cursor);
  const everyProfile = q.profile === ALL_PROFILES;
  const where = everyProfile
    ? ["o.market = ?", "o.kind = 'pick'"]
    : ["o.market = ?", "o.profile = ?", "o.kind = 'pick'"];
  const args: (string | number)[] = everyProfile ? [market] : [market, q.profile];
  let withSql = "";
  const withArgs: (string | number)[] = [];
  if (q.filter === "profit" || q.filter === "loss") {
    const livePx = await liveOpenPrices(env, market);
    if (livePx.size > 0) {
      withSql = `WITH live(code, micro) AS (VALUES ${[...livePx].map(() => "(?, ?)").join(", ")}) `;
      for (const [code, micro] of livePx) withArgs.push(code, Number(micro)); // money-float-ok: micro-AUD within 2^53
    }
    where.push(resultWhere(q.filter, livePx.size > 0));
  } else if (q.filter === "candidate") {
    // D-984: the picks of the candidate measures being tested, in every state
    where.push("p.rule_version LIKE ?");
    args.push(`${CANDIDATE_RULE_PREFIX}.%`);
  } else if (q.filter !== "all") {
    where.push("o.state = ?");
    args.push(HISTORY_STATE[q.filter]);
  }
  if (after) {
    if (everyProfile) {
      where.push("(o.d < ? OR (o.d = ? AND (o.profile > ? OR (o.profile = ? AND o.rank > ?))))");
      const pr = after.profile ?? "";
      args.push(after.d, after.d, pr, pr, after.rank);
    } else {
      where.push("(o.d < ? OR (o.d = ? AND o.rank > ?))");
      args.push(after.d, after.d, after.rank);
    }
  }
  args.push(HISTORY_PAGE + 1);
  const r = await env.main.execute({
    sql: `${withSql}SELECT o.d, o.profile, o.rank, o.code, o.state, o.entry_d, o.entry_micro, o.exit_d, o.exit_micro,
                 o.exit_reason, o.net_ppm, p.buy_max_micro, p.stop_micro, p.aim_micro, i.name,
                 p.rule_version
          FROM pick_outcome o JOIN pick p ON p.market = o.market AND p.d = o.d
            AND p.profile = o.profile AND p.rank = o.rank
          LEFT JOIN instrument i ON i.market = o.market AND i.code = o.code
          WHERE ${where.join(" AND ")}
          ORDER BY o.d DESC${everyProfile ? ", o.profile" : ""}, o.rank LIMIT ?`,
    args: [...withArgs, ...args],
  });
  const page = r.rows.slice(0, HISTORY_PAGE);
  const profiles = await profileNames(env);
  const today = todayD(env);

  // latest price of the open trades on this page: a delayed quote newer than the last close wins
  const openCodes = [
    ...new Set(page.filter((x) => x.state === "bought").map((x) => String(x.code))),
  ];
  const nowOf = new Map<string, bigint>();
  if (!masked && openCodes.length > 0) {
    const closes = await soft(
      async () =>
        (
          await env.main.execute({
            sql: `SELECT pb.code, pb.d, pb.c FROM price_bar pb
                  WHERE pb.market = ? AND pb.code IN (${openCodes.map(() => "?").join(", ")})
                    AND pb.d = (SELECT MAX(x.d) FROM price_bar x WHERE x.market = pb.market AND x.code = pb.code)`,
            args: [market, ...openCodes],
          })
        ).rows,
      [],
    );
    const closeD = new Map<string, string>();
    for (const c of closes) {
      nowOf.set(String(c.code), BigInt(priceMicro(Number(c.c)))); // money-float-ok: stored REAL bar price
      closeD.set(String(c.code), String(c.d));
    }
    const quotes = await soft(() => readLatestQuotes(env.main, market, openCodes), new Map());
    for (const code of openCodes) {
      const live = newerThanClose(quotes.get(code), closeD.get(code) ?? null);
      if (live) nowOf.set(code, live.lastMicro);
    }
  }

  const raw = page.map((x) => ({ d: String(x.d), code: String(x.code), x }));
  const kit = masked
    ? await maskKitByDate(env, [...raw, ...(await pickCodesInRange(env, raw))])
    : null;
  const rows: HistoryRow[] = raw.map(({ d, code, x }) => {
    const status = STATUS_OF[String(x.state)] ?? "waiting";
    const entryD = x.entry_d === null ? null : String(x.entry_d);
    const exitD = x.exit_d === null ? null : String(x.exit_d);
    const entry = x.entry_micro === null ? null : BigInt(String(x.entry_micro));
    const exit = x.exit_micro === null ? null : BigInt(String(x.exit_micro));
    const now = status === "open" ? (nowOf.get(code) ?? null) : null;
    const to = status === "closed" ? exit : now;
    const name = x.name === null || x.name === undefined ? null : String(x.name);
    return {
      id: publicPickId(`${d}.${String(x.profile)}.${Number(x.rank)}`, masked),
      profile: String(x.profile),
      stock: kit ? kit.aliasOf(d).label(code) : name ? `${name} (${code})` : code,
      pickedD: masked ? (isoWeek(d) ?? MISSING) : d,
      plan: masked
        ? null
        : {
            buyUpTo: money(String(x.buy_max_micro), env.currency),
            stop: money(String(x.stop_micro), env.currency),
            aim: money(String(x.aim_micro), env.currency),
          },
      status,
      entryD: masked ? null : entryD,
      entry: masked || entry === null ? null : money(entry.toString(), env.currency),
      exitD: masked ? null : exitD,
      exit: masked || exit === null ? null : money(exit.toString(), env.currency),
      exitReason: x.exit_reason === null ? null : String(x.exit_reason),
      now: masked || now === null ? null : money(now.toString(), env.currency),
      daysHeld:
        entryD === null
          ? null
          : status === "closed" && exitD !== null
            ? dayCount(entryD, exitD)
            : dayCount(entryD, today),
      changePpm: entry !== null && to !== null ? changeOf(entry, to) : null,
      netPpm: status === "closed" ? toNum(x.net_ppm) : null,
      candidate: isCandidateRule(String(x.rule_version ?? "")),
    };
  });
  const last = page[page.length - 1];
  return {
    state: rows.length === 0 ? "empty" : "ok",
    masked,
    profile: q.profile,
    profiles,
    filter: q.filter,
    rows,
    next:
      !masked && r.rows.length > HISTORY_PAGE && last
        ? everyProfile
          ? `${String(last.d)}.${String(last.profile)}.${Number(last.rank)}`
          : `${String(last.d)}.${Number(last.rank)}`
        : null,
    paged: after !== null,
  };
}
