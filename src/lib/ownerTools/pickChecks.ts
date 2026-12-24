// D-1917, D-1918: the database side of the Owner's pick card and page gates. Every read is bounded to the displayed picks
// (at most 30 rows of one night): bars of the last 400 days for those codes, the night's universe rows, the share actions,
// dividends, short positions and capital raisings of those codes. No rank score, scenario figure or forward return is
// read. The night health view is passed in (a missing view counts as Failed). Display only: nothing is written.
import type { Client } from "@libsql/client";
import { costProfileOfMarket, feeFor, getCostProfile } from "@/lib/arena/costs";
import { loadCalendar } from "@/lib/arena/closeBooks";
import { priceMicro } from "@/lib/arena/marketData";
import type { ConfigKey } from "@/lib/config/keys";
import { getConfig } from "@/lib/config/store";
import { loadRebases, eveningCutoff } from "@/lib/data/adjustLoad";
import { addDays, nextTradingDay, previousTradingDay, sessionTimes } from "@/lib/data/calendar";
import { HOME_MARKET } from "@/lib/market/profileCore.mjs";
import { loadProfile } from "@/lib/market/profile";
import { TICK_TABLE } from "@/lib/money/tick";
import { harmGate } from "@/lib/picks/harmAlarm";
import type { NightHealthView } from "@/lib/picks/nightHealthTypes";
import { SHORTLIST_RULE, TIME_LIMIT } from "@/lib/picks/shortlist";
import type { EvidenceRow } from "@/lib/proof/evidence";
import { readLatches } from "@/lib/proof/latch";
import type { BrokerLink } from "@/lib/preferences/brokerTemplate";
import type { OwnerLimits } from "@/lib/preferences/ownerLimits";
import { strategyNames } from "@/lib/ui/loaders/common";
import type { LoaderEnv } from "@/lib/ui/loaders/shell";
import { currencyFormatFor, formatDay, formatMicro } from "@/lib/view/format";
import { industryOfCodes, type ClassRow } from "@/lib/picks/industryMomentum";
import { brokerLinksFor } from "./brokerLinks";
import { loadCurrentHoldings } from "./holdings";
import { bookOf, lossMicro, type Book } from "./limits";
import {
  buildCard,
  pageGates,
  REGIME_TEXT,
  type Banner,
  type PageGates,
  type PickCardView,
} from "./pickCard";
import {
  adjustedCloses,
  basketVol,
  dataFault,
  expectedExDividend,
  moveInTen,
  RAISE_SESSIONS,
  SHORT_FLAG_PPM,
  stopOnGrid,
  swingPercent,
  verifiedLine,
  volOf,
  LIQUIDITY_FIT_MULTIPLE,
  type CloseBar,
  type FaultBar,
} from "./preTrade";
import { sectorLine, sizeParcel, type Caps, type Parcel } from "./sizing";
import { TIER_ORDER, tierLabel } from "./tiers";
import { loadTrades } from "./tradeLog/store";

const MAX_PICK_ROWS = 30; // threshold-ok: three tiers of at most ten picks
const BAR_DAYS = 400; // threshold-ok: calendar days covering 252 sessions
const PRICE_LOOKBACK_DAYS = 30; // threshold-ok: calendar days searched for the latest close of a logged position
const YEAR_DAYS = 365; // threshold-ok: the ex-date of a year before
const SHORT_LOOKBACK_DAYS = 30; // threshold-ok: calendar days searched for the latest short report
const CHUNK = 200; // threshold-ok: codes per batched read
const BASKET_SIZE = 5; // threshold-ok: design P1b, the five picks together
const CARD_KEYS = [
  "picks_risk_range_show",
  "picks_basket_range_show",
  "picks_move_rate_show",
  "picks_liquidity_fit_show",
  "picks_regime_text_show",
  "picks_concentration_show",
  "picks_health_gate",
  "proof_status_page",
] as const;

/** The harm alarm's text (its gate key on and the latch set), with the first night of its record as the date. */
const harmTextOf = async (env: LoaderEnv): Promise<string | null> =>
  (await harmGate(env.main, env.market, (d) => formatDay(d, env.now))).text;

export type ChecksGroup = {
  profile: string;
  tier: string;
  cards: PickCardView[];
  /** The five-together swing line, or null. */
  basket: string | null;
  /** Industry and link lines (after their history test passed) and the largest-sector line. */
  notes: string[];
};
export type PickChecksModel = {
  d: string | null;
  currency: string;
  capitalWhole: number;
  banners: Banner[];
  groups: ChecksGroup[];
  heldBack: string[];
  pageNotes: string[];
};

export type PickChecksArgs = {
  capitalWhole: number;
  links: readonly BrokerLink[];
  limits: OwnerLimits;
  health: NightHealthView | null;
  /** The evidence rows of the history tests (the committed file when absent). */
  evidence?: readonly EvidenceRow[];
};

const text = (v: unknown): string => String(v);
const marks = (n: number): string => Array.from({ length: n }, () => "?").join(", ");

const isOn = async (db: Client, key: ConfigKey): Promise<boolean> =>
  (await getConfig(db, key)) === 1;

function capsOf(cfg: unknown, profile: string): Caps | null {
  const r = (cfg as Record<string, Record<string, unknown>> | null)?.[profile];
  if (typeof r?.max_pct_per_pick !== "number" || typeof r.risk_pct_per_pick !== "number") {
    return null;
  }
  return { maxPct: String(r.max_pct_per_pick), riskPct: String(r.risk_pct_per_pick) };
}

/** The logged-trade book and its loss so far; reads nothing when neither limit that needs it is set. */
async function ownerBook(
  db: Client,
  market: string,
  limits: OwnerLimits,
  today: string,
): Promise<{ limits: OwnerLimits; book: Book; lossMicro: bigint; unpriced: number }> {
  const empty: Book = { trades: 0, open: [], realisedMicro: 0n };
  if (limits.maxOpenPositions === 0 && limits.lossBrakeAmount === 0) {
    return { limits, book: empty, lossMicro: 0n, unpriced: 0 };
  }
  const { trades } = await loadTrades(db, market);
  const first = trades.map((t) => t.d).sort()[0];
  const rebases =
    first === undefined
      ? new Map()
      : await loadRebases(db, { market, d: today, fromD: first, cutoffIso: eveningCutoff(today) });
  const book = bookOf(trades, limits.lossBrakeFrom, today, rebases);
  const closes = new Map<string, bigint>();
  const codes = book.open.map((p) => p.code);
  for (let i = 0; i < codes.length; i += CHUNK) {
    const part = codes.slice(i, i + CHUNK);
    const r = await db.execute({
      sql: `SELECT code, d, c FROM price_bar WHERE market = ? AND code IN (${marks(part.length)})
            AND d >= ? AND d <= ? ORDER BY code, d`,
      args: [market, ...part, addDays(today, -PRICE_LOOKBACK_DAYS), today],
    });
    for (const x of r.rows) closes.set(text(x.code), priceMicro(x.c));
  }
  const { loss, unpriced } = lossMicro(book, closes);
  return { limits, book, lossMicro: loss, unpriced };
}

/** The Owner's own two protections in plain words, for the status page. */
export async function loadLimitLines(env: LoaderEnv, limits: OwnerLimits): Promise<string[]> {
  const today = env.now.toISOString().slice(0, 10);
  const b = await ownerBook(env.main, env.market, limits, today);
  const fmt = currencyFormatFor(env.currency);
  return [
    limits.maxOpenPositions === 0
      ? "Position limit: not set."
      : `Position limit: ${b.book.open.length} of ${limits.maxOpenPositions} open positions.`,
    limits.lossBrakeAmount === 0
      ? "Loss limit: not set."
      : `Loss limit: ${formatMicro(b.lossMicro, fmt)} lost of ${formatMicro(BigInt(limits.lossBrakeAmount) * 1_000_000n, fmt)} since ${formatDay(limits.lossBrakeFrom, env.now)}.`, // threshold-ok: micro per unit
  ];
}

/**
 * The page-wide gates of the recommendations page when the pick card is OFF: the night state (only with
 * `picks_health_gate`) and the harm alarm (only with `picks_harm_alarm_gate`). With both keys 0 nothing is read beyond
 * them and nothing is shown.
 */
export async function loadPageGates(
  env: LoaderEnv,
  a: { d: string | null; health: NightHealthView | null },
): Promise<PageGates> {
  const healthOn = await isOn(env.main, "picks_health_gate");
  return pageGates({
    d: a.d,
    now: env.now,
    health: a.health,
    healthOn,
    harmText: await harmTextOf(env),
    owner: null,
    fmt: currencyFormatFor(env.currency),
  });
}

export async function loadPickChecks(env: LoaderEnv, a: PickChecksArgs): Promise<PickChecksModel> {
  const db = env.main;
  const market = env.market;
  const fmt = currencyFormatFor(env.currency);
  const on = Object.fromEntries(
    await Promise.all(CARD_KEYS.map(async (k) => [k, await isOn(db, k)] as const)),
  ) as Record<(typeof CARD_KEYS)[number], boolean>;
  const latches = await readLatches(db, market);
  const today = a.health?.d ?? env.now.toISOString().slice(0, 10);
  const owner = await ownerBook(db, market, a.limits, today);

  // rows-ok: primary-key prefix read of the newest published day
  const latest = await db.execute({
    sql: "SELECT MAX(d) AS d FROM pick WHERE market = ?",
    args: [market],
  });
  const d = latest.rows[0]?.d ? text(latest.rows[0].d) : null;
  const gates = pageGates({
    d,
    now: env.now,
    health: a.health,
    healthOn: true, // G1 and G2 are part of the card
    harmText: await harmTextOf(env),
    owner,
    fmt,
  });
  const out: PickChecksModel = {
    d,
    currency: env.currency,
    capitalWhole: a.capitalWhole,
    banners: gates.banners,
    groups: [],
    heldBack: [],
    pageNotes: [],
  };
  if (d === null) return out;

  // rows-ok: one day of one market, LIMIT bounded; no rank-score or scenario column is read
  const rows = (
    await db.execute({
      sql: `SELECT p.profile, p.rank, p.code, p.family, p.rule_version, p.tier, p.buy_max_micro, p.stop_micro,
                   p.time_frame_sessions, p.created_at, i.name, i.sector,
                   (SELECT c.reason FROM pick_check c WHERE c.market = p.market AND c.d = p.d
                     AND c.profile = p.profile AND c.rank = p.rank AND c.valid = 0 LIMIT 1) AS withdrawn
            FROM pick p LEFT JOIN instrument i ON i.market = p.market AND i.code = p.code
            WHERE p.market = ? AND p.d = ? ORDER BY p.profile, p.rank LIMIT ?`,
      args: [market, d, MAX_PICK_ROWS],
    })
  ).rows;
  if (rows.length === 0) return out;

  const codes = [...new Set(rows.map((r) => text(r.code)))].sort();
  const inCodes = marks(codes.length);
  const calendar = await loadCalendar(db, market);
  const nextD = nextTradingDay(d, calendar);
  const hours = (
    await db.execute({
      sql: "SELECT tz, open_time, close_time FROM market WHERE code = ?",
      args: [market],
    })
  ).rows[0];
  const nextOpen = hours
    ? sessionTimes(
        nextD,
        {
          tz: text(hours.tz),
          open_time: text(hours.open_time),
          close_time: text(hours.close_time),
        },
        calendar,
      )?.open
    : undefined;

  const read = async (sql: string, args: Array<string | number>) =>
    (await db.execute({ sql, args })).rows;
  const barRows = await read(
    `SELECT code, d, c, volume FROM price_bar WHERE market = ? AND code IN (${inCodes}) AND d >= ? AND d <= ?
     ORDER BY code, d`,
    [market, ...codes, addDays(d, -BAR_DAYS), d],
  );
  const faultBars = new Map<string, FaultBar[]>();
  const closeBars = new Map<string, CloseBar[]>();
  for (const x of barRows) {
    const code = text(x.code);
    (faultBars.get(code) ?? faultBars.set(code, []).get(code)!).push({
      d: text(x.d),
      c: Number(x.c), // money-float-ok: ratios for the jump guard only
      v: Number(x.volume), // money-float-ok: share count
    });
    (closeBars.get(code) ?? closeBars.set(code, []).get(code)!).push({
      d: text(x.d),
      closeMicro: priceMicro(x.c),
    });
  }
  const rebases = await loadRebases(db, {
    market,
    d,
    fromD: addDays(d, -BAR_DAYS),
    cutoffIso: eveningCutoff(d),
  });

  const changes = new Set(
    (
      await read(
        `SELECT code FROM corporate_action WHERE market = ? AND code IN (${inCodes}) AND ex_date > ? AND ex_date <= ?
           AND type IN ('split','consolidation','bonus_issue')
         UNION SELECT code FROM vendor_action WHERE market = ? AND code IN (${inCodes}) AND ex_date > ? AND ex_date <= ?
           AND kind = 'split'`,
        [market, ...codes, d, nextD, market, ...codes, d, nextD],
      )
    ).map((x) => text(x.code)),
  );
  const snapshot = new Map(
    (
      await read(
        `SELECT code, adv, halted FROM universe_snapshot WHERE market = ? AND d = ? AND code IN (${inCodes})`,
        [market, d, ...codes],
      )
    ).map((x) => [text(x.code), x]),
  );
  // the sessions the longest time frame runs past D (for the expected ex-dividend)
  const frame = (r: (typeof rows)[number]): number =>
    r.time_frame_sessions === null ? TIME_LIMIT : Number(r.time_frame_sessions); // money-float-ok: SQL integer column
  const maxFrame = Math.max(...rows.map(frame));
  const sessions: string[] = [];
  for (let x = d; sessions.length < maxFrame;) {
    x = nextTradingDay(x, calendar);
    sessions.push(x);
  }
  const horizon = sessions.at(-1)!;
  const divRows = await read(
    `SELECT code, ex_date FROM corporate_action WHERE market = ? AND code IN (${inCodes}) AND ex_date > ? AND ex_date <= ?
       AND type IN ('cash_dividend','special_dividend')
     UNION SELECT code, ex_date FROM vendor_action WHERE market = ? AND code IN (${inCodes}) AND ex_date > ?
       AND ex_date <= ? AND kind = 'dividend'`,
    [
      market,
      ...codes,
      addDays(d, -YEAR_DAYS),
      addDays(horizon, -YEAR_DAYS),
      market,
      ...codes,
      addDays(d, -YEAR_DAYS),
      addDays(horizon, -YEAR_DAYS),
    ],
  );
  let raiseFrom = d;
  for (let i = 0; i < RAISE_SESSIONS; i += 1) raiseFrom = previousTradingDay(raiseFrom, calendar);
  const raises = new Set(
    (
      await read(
        `SELECT DISTINCT code FROM event WHERE market = ? AND code IN (${inCodes}) AND day0_d > ? AND day0_d <= ?
           AND category = 'capital_raising'`,
        [market, ...codes, raiseFrom, d],
      )
    ).map((x) => text(x.code)),
  );
  const shorts = new Map<string, { ppm: number; asOf: string }>();
  for (const x of await read(
    `SELECT code, as_of, short_ppm FROM short_interest WHERE market = ? AND code IN (${inCodes}) AND as_of > ?
       AND as_of <= ? ORDER BY code, as_of`,
    [market, ...codes, addDays(d, -SHORT_LOOKBACK_DAYS), d],
  )) {
    shorts.set(text(x.code), { ppm: Number(x.short_ppm), asOf: text(x.as_of) }); // money-float-ok: ppm
  }
  const holdings = await loadCurrentHoldings(db, market);
  const held = holdings === null ? null : new Set(holdings.rows.map((h) => h.code));

  const profile = await loadProfile(db, market);
  const table = profile.tickTable ?? TICK_TABLE;
  // design C0: the home market is costed at the Owner's broker (P6); others at their market profile
  const costs = market === HOME_MARKET ? getCostProfile("P6") : costProfileOfMarket(profile);
  const fee = (n: bigint, side: "buy" | "sell", q: bigint): bigint =>
    feeFor(costs, n, side, { quantity: q });
  const cfg = await getConfig(db, "pick_profiles");
  const names = await strategyNames(db);

  const risk = verifiedLine(on.picks_risk_range_show, "T2", "risk-range", latches, a.evidence);
  const basketRow = verifiedLine(
    on.picks_basket_range_show,
    "P1b",
    "basket-range",
    latches,
    a.evidence,
  );
  const move = verifiedLine(on.picks_move_rate_show, "S-move", "move-rate", latches, a.evidence);
  const liquid = verifiedLine(
    on.picks_liquidity_fit_show,
    "L-fit",
    "liquidity-fit",
    latches,
    a.evidence,
  );
  const link = verifiedLine(on.picks_concentration_show, "K-pairs", null, latches, a.evidence);

  const heldBack = new Map<string, string>();
  const byProfile = new Map<string, { card: PickCardView; code: string; tier: string }[]>();
  const sectorOf = new Map<string, { sector: string | null; valueMicro: bigint }[]>();
  const spend = new Map<string, bigint>();
  const group = new Map<string, number>();
  for (const x of rows) group.set(text(x.profile), (group.get(text(x.profile)) ?? 0) + 1);

  for (const x of rows) {
    const prof = text(x.profile);
    const code = text(x.code);
    const tier = text(x.tier) as "U1" | "U2" | "U3";
    const snap = snapshot.get(code);
    const fault = dataFault(faultBars.get(code) ?? [], rebases.get(code), d);
    const reason = x.withdrawn === null || x.withdrawn === undefined ? null : text(x.withdrawn);
    // a held-back pick appears only in the held-back list
    let back: string | null = null;
    if (fault?.kind === "missing") {
      back = `price data is missing for ${formatDay(fault.on, env.now)}`;
    } else if (fault?.kind === "jump") {
      back = `price data has an unexplained jump on ${formatDay(fault.on, env.now)}`;
    } else if (snap !== undefined && Number(snap.halted) === 1) {
      back = "trading is halted";
    } else if (reason === "data") {
      back = "price data failed the night check";
    }
    if (back !== null) {
      heldBack.set(code, `${code}, ${back}`);
      continue;
    }
    const stored = BigInt(text(x.stop_micro));
    const limit = BigInt(text(x.buy_max_micro));
    const stop = stopOnGrid(stored, table);
    const caps = capsOf(cfg, prof);
    const parcel: Parcel =
      caps === null
        ? { kind: "too_small" }
        : sizeParcel({
            capitalWhole: a.capitalWhole,
            caps,
            limitMicro: limit,
            stopMicro: stop,
            parcelFloorMicro: profile.parcelFloorMicro ?? 0n,
            fee,
          });
    const advNum = snap?.adv === null || snap?.adv === undefined ? null : Number(snap.adv); // money-float-ok: a REAL dollar average
    const adv = advNum === null ? null : BigInt(Math.round(advNum * 1_000_000)); // money-float-ok: rounded to whole micro
    const closes = adjustedCloses(closeBars.get(code) ?? [], rebases.get(code));
    const vol = volOf(closes);
    const tradable = tier !== "U3";
    const last = closes.at(-1)!.closeMicro;
    const value = parcel.kind === "ok" ? parcel.valueMicro : 0n;
    const card = buildCard({
      code,
      company: x.name === null || x.name === undefined ? null : text(x.name),
      strategy: names[text(x.family)]?.name ?? text(x.family),
      rank: Number(x.rank), // money-float-ok: SQL integer column
      of: group.get(prof)!,
      now: env.now,
      health: a.health,
      createdAt: text(x.created_at),
      publishedBeforeOpen:
        nextOpen === undefined ? null : new Date(text(x.created_at)).getTime() < nextOpen.getTime(),
      limitMicro: limit,
      stopMicro: stop,
      tickTable: table,
      tier,
      shareChange: changes.has(code),
      withdrawn: reason !== null,
      haltKnown: snap !== undefined && snap.halted !== null,
      statusPage: on.proof_status_page,
      advMicro: adv,
      parcel,
      feesMicro:
        parcel.kind === "ok"
          ? fee(value, "buy", parcel.shares) + fee(value, "sell", parcel.shares)
          : 0n,
      limits: a.limits,
      held: held === null ? null : held.has(code),
      exDividend: expectedExDividend(
        divRows.filter((r) => text(r.code) === code).map((r) => text(r.ex_date)),
        d,
        sessions[frame(x) - 1]!,
      ),
      raiseFlagged: raises.has(code),
      short: (shorts.get(code)?.ppm ?? 0) >= SHORT_FLAG_PPM ? shorts.get(code)! : null,
      swing:
        risk?.values?.q !== undefined && vol !== null && tradable
          ? swingPercent(risk.values.q, vol)
          : null,
      moveInTen:
        move !== null && vol !== null && tradable && text(x.rule_version) === SHORTLIST_RULE
          ? moveInTen(last, stored, vol, move.values)
          : null,
      liquidityFit:
        liquid !== null &&
        tradable &&
        adv !== null &&
        parcel.kind === "ok" &&
        adv >= value * LIQUIDITY_FIT_MULTIPLE,
      hideParcel: gates.hideParcels,
      fmt,
      paperFeeNote: market === HOME_MARKET,
      links: brokerLinksFor(a.links, { code, market }),
    });
    if (card.buy !== null && parcel.kind === "ok") {
      const list = sectorOf.get(prof) ?? [];
      list.push({
        sector: x.sector === null || x.sector === undefined ? null : text(x.sector),
        valueMicro: value,
      });
      sectorOf.set(prof, list);
      if (value > (spend.get(code) ?? 0n)) spend.set(code, value);
    }
    const list = byProfile.get(prof) ?? [];
    list.push({ card, code, tier });
    byProfile.set(prof, list);
  }
  out.heldBack = [...heldBack.values()];

  const spent = [...spend.values()].reduce((s, v) => s + v, 0n);
  if (a.capitalWhole > 0 && spent > BigInt(a.capitalWhole) * 1_000_000n) {
    // threshold-ok: micro per unit
    out.pageNotes.push("The parcels shown add up to more than your amount.");
  }
  if (verifiedLine(on.picks_regime_text_show, "R-regime", null, latches, a.evidence) !== null) {
    const r = await read(
      "SELECT state FROM regime_daily WHERE market = ? AND d = ? ORDER BY version DESC LIMIT 1",
      [market, d],
    );
    if (r[0] && ["RISK-OFF", "SHOCK"].includes(text(r[0].state))) out.pageNotes.push(REGIME_TEXT);
  }

  const industry =
    link === null
      ? new Map<string, string>()
      : industryOfCodes(
          (
            await read(
              `SELECT code, industry, as_of FROM instrument_class WHERE market = ? AND as_of <= ? AND code IN (${inCodes})
               ORDER BY code, as_of`,
              [market, d, ...codes],
            )
          ).map((x): ClassRow => ({
            code: text(x.code),
            industry: text(x.industry),
            asOf: text(x.as_of),
          })),
          d,
        );

  const order = [
    ...TIER_ORDER.filter((p) => byProfile.has(p)),
    ...[...byProfile.keys()].filter((p) => !TIER_ORDER.includes(p)).sort(),
  ];
  out.groups = order.map((p) => {
    const list = byProfile.get(p)!;
    const five = [...new Set(list.map((i) => i.code))];
    const series = five.map((c) => adjustedCloses(closeBars.get(c) ?? [], rebases.get(c)));
    const whole = five.length === BASKET_SIZE && list.every((i) => i.tier !== "U3");
    const sigma = whole ? basketVol(series) : null;
    const basket =
      basketRow?.values?.qb !== undefined && sigma !== null && !gates.hideOrders
        ? `Tonight's five together: usual 20-session swing ± ${swingPercent(basketRow.values.qb, sigma)} % of the money in them. 2 times in 10 it was bigger. Not a loss limit.`
        : null;
    const notes: string[] = [];
    if (link !== null) {
      const counts = new Map<string, number>();
      for (const c of five) {
        const name = industry.get(c);
        if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      const top = [...counts].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))[0];
      if (top !== undefined && top[1] > 1) {
        notes.push(
          `${top[1]} of ${five.length} picks are in one industry (${top[0]}, by today's industry list).`,
        );
      }
      const high = link.values?.hi;
      const mean = high === undefined ? null : meanPairCorrelation(series);
      if (high !== undefined && mean !== null) {
        notes.push(`Link between tonight's picks: ${mean >= high ? "high" : "normal"}.`);
      }
    }
    const sector = sectorLine(sectorOf.get(p) ?? []);
    if (sector !== null) notes.push(sector);
    return {
      profile: p,
      tier: tierLabel(p) ?? p,
      cards: list.map((i) => i.card),
      basket,
      notes,
    };
  });
  return out;
}

/** The mean trailing-60-session correlation of every pair; null when a pair has no common dates or no movement. */
export function meanPairCorrelation(series: readonly (readonly CloseBar[])[]): number | null {
  const rets = series.map((s) => {
    const t = s.slice(-61); // threshold-ok: 60 returns
    return t.length < 61 // threshold-ok: 60 returns
      ? null
      : {
          dates: t.map((b) => b.d).join(),
          r: t.slice(1).map((b, i) => Number(b.closeMicro) / Number(t[i]!.closeMicro) - 1), // money-float-ok: statistic
        };
  });
  const all: number[] = [];
  for (let i = 0; i < rets.length; i += 1) {
    for (let j = i + 1; j < rets.length; j += 1) {
      const a = rets[i];
      const b = rets[j];
      if (!a || !b || a.dates !== b.dates) return null;
      const mean = (xs: number[]) => xs.reduce((x, y) => x + y, 0) / xs.length;
      const ma = mean(a.r);
      const mb = mean(b.r);
      let sab = 0;
      let saa = 0;
      let sbb = 0;
      a.r.forEach((v, k) => {
        sab += (v - ma) * (b.r[k]! - mb);
        saa += (v - ma) ** 2;
        sbb += (b.r[k]! - mb) ** 2;
      });
      if (!(saa > 0 && sbb > 0)) return null;
      all.push(sab / Math.sqrt(saa * sbb));
    }
  }
  return all.length === 0 ? null : all.reduce((x, y) => x + y, 0) / all.length;
}
