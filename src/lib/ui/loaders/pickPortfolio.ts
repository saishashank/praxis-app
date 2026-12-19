// D-950 "My portfolio" on Home and the Picks page: the three practice portfolios side by side, one per
// risk profile. Reads the stored rows of src/lib/picks/portfolioStore.ts in a few queries for all three
// (the newest value, the worst fall, the open holdings at their latest price, the newest split, the
// closed tally and the latest trades). A masked viewer sees the letter of each stock and percentages
// only, no amounts, prices or dates (DAT-124).
import "server-only";
import {
  LATEST_READ_MAX,
  newerThanClose,
  quoteTimeMelbourne,
  readLatestQuotes,
} from "@/lib/data/quotes/latest";
import { STRATEGIES, type StrategyKey } from "@/lib/picks/allocation";
import { loadPortfolioSettings, MY_PROFILES } from "@/lib/picks/portfolioConfig";
import { splitLine, strategyNames } from "@/lib/picks/portfolioWords";
import { familyNames } from "@/lib/review/names";
import { addDays } from "@/lib/data/calendar";
import { formatDay } from "@/lib/view/format";
import { soft } from "./common";
import { maskKitByDate, money, priceMicro, type LoaderEnv, type MoneyView } from "./shell";

const PPM = 1_000_000n; // threshold-ok: parts per million
const PREV_WINDOW_DAYS = 14; // threshold-ok: D-1896 calendar days searched for the close before the latest
const RECENT_TRADES = 3; // threshold-ok: latest trades shown per portfolio

export type MyHolding = {
  stock: string;
  /** Full company name; null for a masked viewer or when no name is stored. */
  company: string | null;
  strategy: string;
  /** D-1896: the strategy key (for the short badge; never shown as text). */
  strategyKey: string;
  entryD: string | null;
  entry: MoneyView | null;
  now: MoneyView | null;
  /** Price change since the buy, ppm. */
  changePpm: number | null;
  /** D-1874: shares held (null for a masked viewer), what they cost (qty x entry) and are worth now (qty x now). */
  qty: number | null;
  cost: MoneyView | null;
  worth: MoneyView | null;
  /** Owner 2026-12-07: calendar days from the buy to the portfolio's day (null for a masked viewer). */
  daysHeld: number | null;
  /** Owner 2026-12-07: profit or loss so far on the shares held (worth now minus cost); null without a price or masked. */
  gain: MoneyView | null;
  /**
   * D-1896 (Owner 2026-12-10): today's move on the shares held: the latest price against the previous close (or
   * the buy price when bought that day). Null without both prices; the amount is null for a masked viewer.
   */
  dayGain: MoneyView | null;
  dayChangePpm: number | null;
};

const MS_PER_DAY = 86_400_000; // threshold-ok: milliseconds in a day

/** Calendar days from `fromD` to `toD` (YYYY-MM-DD); null when either is not a date or the span is negative. */
export function calendarDays(fromD: string, toD: string): number | null {
  const a = Date.parse(`${fromD}T00:00:00Z`);
  const b = Date.parse(`${toD}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return Math.round((b - a) / MS_PER_DAY);
}

export type MyTrade = { d: string | null; stock: string; company: string | null; words: string };

export type MyPortfolio = {
  profile: string;
  /** False before the first pick. */
  started: boolean;
  /** Most stocks held at once (config). */
  holdingsMax: number;
  /** The newest valued session; null before the first pick or for a masked viewer. */
  asOfD: string | null;
  seed: MoneyView | null;
  /** Live value (cash plus holdings at delayed quotes) when a holding has a newer quote, else the close value. */
  value: MoneyView | null;
  cash: MoneyView | null;
  /** Value minus the seed. */
  gain: MoneyView | null;
  sinceStartPpm: number | null;
  /** "Delayed, 13:05" when value, gain and sinceStartPpm are live; null when they are end of day. */
  liveLabel: string | null;
  /** The stored end-of-day value and since-start, kept beside live figures; null when not live. */
  closeValue: MoneyView | null;
  closeSinceStartPpm: number | null;
  /**
   * D-1874 (Owner): the real picture. Invested is the cost of the shares held, worth now is the same
   * shares at the latest price, the gain is on the invested money (not on the seed), cash is what is
   * not invested and total is cash plus worth now (the seed is context). Amounts are null for a masked
   * viewer; counts and percentages stay.
   */
  holdingsCount: number;
  invested: MoneyView | null;
  worthNow: MoneyView | null;
  investedGain: MoneyView | null;
  investedGainPpm: number | null;
  /** Cash as ppm of the total. */
  cashPpm: number | null;
  total: MoneyView | null;
  totalSinceStartPpm: number | null;
  /** The largest fall from a peak so far, ppm (0 or below). */
  worstFallPpm: number | null;
  /** D-1896: today's profit or loss on the shares held (the sum of the holdings' day moves) and its ppm of their base value. */
  dayGain: MoneyView | null;
  dayGainPpm: number | null;
  /** The day the move is for: the delayed-quote label, or "End of day Wed 9 Dec". Null with no move. */
  dayLabel: string | null;
  holdings: MyHolding[];
  /** "Follow the trend 35%, Nightly shortlist 25%, cash 40%"; null before the first split. */
  split: string | null;
  /** Why the split last changed. */
  splitWhy: string | null;
  trades: MyTrade[];
  closed: number;
  wins: number;
};

export type MyPortfoliosView = {
  masked: boolean;
  seed: MoneyView | null;
  /** Most of a portfolio in one stock and per strategy, percent (config). */
  stockMaxPct: number;
  strategyMaxPct: number;
  /** D-1858: the day the portfolios started fresh (YYYY-MM-DD). */
  startD: string;
  portfolios: MyPortfolio[];
};

type Row = Record<string, unknown>;
const s = (v: unknown): string => String(v);
const big = (v: unknown): bigint => BigInt(s(v));
const ppm = (num: bigint, den: bigint): number | null =>
  den > 0n ? Number((num * PPM) / den) : null; // money-float-ok: ppm of exact micro amounts
const byProfile = (rows: Row[]): Map<string, Row[]> => {
  const m = new Map<string, Row[]>();
  for (const r of rows) m.set(s(r.profile), [...(m.get(s(r.profile)) ?? []), r]);
  return m;
};

export async function loadMyPortfolios(env: LoaderEnv): Promise<MyPortfoliosView> {
  const market = env.market;
  const masked = env.mask.masked;
  const settings = await loadPortfolioSettings(env.main);
  const names = strategyNames(await soft(() => familyNames(env.main), {}));
  const seed = BigInt(settings.seedAud) * PPM;
  const q = async (sql: string, args: (string | number)[] = [market]): Promise<Row[]> =>
    soft(async () => (await env.main.execute({ sql, args })).rows as unknown as Row[], []);
  const latest = byProfile(
    await q(`SELECT profile, d, cash_micro, value_micro FROM pick_portfolio_day pd
             WHERE market = ? AND d = (SELECT MAX(x.d) FROM pick_portfolio_day x
               WHERE x.market = pd.market AND x.profile = pd.profile)`),
  );
  const worst = byProfile(
    await q(`SELECT profile, MIN(fall_ppm) AS worst FROM pick_portfolio_day WHERE market = ?
             GROUP BY profile`),
  );
  const holds = byProfile(
    await q(`SELECT profile, code, strategy, pub_d, entry_d, entry_micro, qty FROM pick_portfolio_hold
             WHERE market = ? ORDER BY profile, pos`),
  );
  const splits = byProfile(
    await q(`SELECT profile, shares_json, cash_ppm, words FROM pick_portfolio_split ps
             WHERE market = ? AND d = (SELECT MAX(x.d) FROM pick_portfolio_split x
               WHERE x.market = ps.market AND x.profile = ps.profile)`),
  );
  const closed = byProfile(
    await q(`SELECT profile, pos, SUM(net_micro) AS net FROM pick_portfolio_trade
             WHERE market = ? AND side = 'sell' GROUP BY profile, pos HAVING MAX(closes) = 1`),
  );
  const recent = byProfile(
    await q(
      `SELECT profile, d, code, pub_d, words FROM (
         SELECT profile, seq, d, code, pub_d, words,
                ROW_NUMBER() OVER (PARTITION BY profile ORDER BY seq DESC) AS n
         FROM pick_portfolio_trade WHERE market = ?) WHERE n <= ? ORDER BY profile, seq DESC`,
      [market, RECENT_TRADES],
    ),
  );
  // latest prices of the held stocks (the close, or a newer delayed quote)
  const codes = [...new Set([...holds.values()].flat().map((h) => s(h.code)))];
  const nowOf = new Map<string, bigint>();
  // D-1896: the price today's move is measured from (the close before the price in nowOf) and its day
  const baseOf = new Map<string, bigint>();
  const closeDayOf = new Map<string, string>(); // code -> the day of its latest close
  const liveAt = new Map<string, string>(); // code -> quote time, only for codes shown live
  if (codes.length > 0) {
    const closes = await q(
      `SELECT pb.code, pb.d, pb.c FROM price_bar pb
       WHERE pb.market = ? AND pb.code IN (${codes.map(() => "?").join(", ")})
         AND pb.d = (SELECT MAX(x.d) FROM price_bar x WHERE x.market = pb.market AND x.code = pb.code)`,
      [market, ...codes],
    );
    const closeD = new Map<string, string>();
    for (const c of closes) {
      nowOf.set(s(c.code), BigInt(priceMicro(Number(c.c)))); // money-float-ok: stored REAL bar price
      closeD.set(s(c.code), s(c.d));
    }
    const quotes = await soft(() => readLatestQuotes(env.main, market, codes), new Map());
    // the close before each latest close, from the last PREV_WINDOW_DAYS calendar days (bounded, no OFFSET)
    const newest = [...closeD.values()].sort()[0];
    const prev =
      newest === undefined
        ? []
        : await q(
            `SELECT code, c FROM (
               SELECT code, d, c, ROW_NUMBER() OVER (PARTITION BY code ORDER BY d DESC) AS n
               FROM price_bar WHERE market = ? AND code IN (${codes.map(() => "?").join(", ")}) AND d >= ?)
             WHERE n = 2`,
            [market, ...codes, addDays(newest, -PREV_WINDOW_DAYS)],
          );
    const prevOf = new Map<string, bigint>();
    for (const p of prev) prevOf.set(s(p.code), BigInt(priceMicro(Number(p.c)))); // money-float-ok: stored REAL bar price
    for (const code of codes) {
      const live = newerThanClose(quotes.get(code), closeD.get(code) ?? null);
      if (live) {
        nowOf.set(code, live.lastMicro);
        liveAt.set(code, live.quoteAt);
      }
    }
    for (const c of closes) {
      const code = s(c.code);
      closeDayOf.set(code, s(c.d));
      if (liveAt.has(code)) {
        // live: today's move is from the latest close
        baseOf.set(code, BigInt(priceMicro(Number(c.c)))); // money-float-ok: stored REAL bar price
      } else {
        // end of day: the latest close against the close before it
        const p = prevOf.get(code);
        if (p !== undefined) baseOf.set(code, p);
      }
    }
  }
  // company names of the held and traded codes (unmasked viewers only; chunks of 200, no OFFSET)
  const companyOf = new Map<string, string>();
  if (!masked) {
    const all = [
      ...new Set([
        ...[...holds.values()].flat().map((h) => s(h.code)),
        ...[...recent.values()].flat().map((t) => s(t.code)),
      ]),
    ];
    for (let i = 0; i < all.length; i += LATEST_READ_MAX) {
      const chunk = all.slice(i, i + LATEST_READ_MAX);
      const rows = await q(
        `SELECT code, name FROM instrument WHERE market = ? AND code IN (${chunk.map(() => "?").join(", ")})`,
        [market, ...chunk],
      );
      for (const r of rows)
        if (r.name !== null && r.name !== undefined) companyOf.set(s(r.code), s(r.name));
    }
  }
  const kit = masked
    ? await maskKitByDate(env, [
        ...[...holds.values()].flat().map((h) => ({ d: s(h.pub_d), code: s(h.code) })),
        ...[...recent.values()].flat().map((t) => ({ d: s(t.pub_d), code: s(t.code) })),
      ])
    : null;
  const label = (pubD: unknown, code: unknown): string =>
    kit ? kit.aliasOf(s(pubD)).label(s(code)) : s(code);
  const nameOf = (x: unknown): string =>
    (STRATEGIES as readonly string[]).includes(s(x)) ? names[s(x) as StrategyKey] : "A strategy";

  // D-1896: what today's move of a holding is measured from: the buy price when it was bought after the latest close
  // (live) or on the latest close day (end of day), else the base close; null without one.
  const dayBase = (h: Row): bigint | null => {
    const code = s(h.code);
    const closeDay = closeDayOf.get(code);
    const entryD = s(h.entry_d);
    if (closeDay !== undefined) {
      const boughtToday = liveAt.has(code) ? entryD > closeDay : entryD >= closeDay;
      if (boughtToday) return big(h.entry_micro);
    }
    return baseOf.get(code) ?? null;
  };

  const portfolios: MyPortfolio[] = MY_PROFILES.map((profile) => {
    const day = latest.get(profile)?.[0];
    const holdingsMax = settings.profiles[profile].holdings;
    const base: MyPortfolio = {
      profile,
      started: false,
      holdingsMax,
      asOfD: null,
      seed: masked ? null : money(seed, env.currency),
      value: null,
      cash: null,
      gain: null,
      sinceStartPpm: null,
      holdingsCount: 0,
      invested: null,
      worthNow: null,
      investedGain: null,
      investedGainPpm: null,
      cashPpm: null,
      total: null,
      totalSinceStartPpm: null,
      liveLabel: null,
      closeValue: null,
      closeSinceStartPpm: null,
      worstFallPpm: null,
      dayGain: null,
      dayGainPpm: null,
      dayLabel: null,
      holdings: [],
      split: null,
      splitWhy: null,
      trades: [],
      closed: 0,
      wins: 0,
    };
    if (day === undefined) return base;
    const value = big(day.value_micro);
    const sp = splits.get(profile)?.[0];
    let split: string | null = null;
    let splitWhy: string | null = null;
    if (sp !== undefined) {
      try {
        const shares = (JSON.parse(s(sp.shares_json)) as { strategy: string; target_ppm: number }[])
          .filter((x) => (STRATEGIES as readonly string[]).includes(x.strategy))
          .map((x) => ({ strategy: x.strategy as StrategyKey, targetPpm: x.target_ppm }));
        split = splitLine(shares, Number(sp.cash_ppm), names); // money-float-ok: SQL integer ppm
        const words = s(sp.words);
        const dot = words.indexOf(". ");
        splitWhy = dot >= 0 ? words.slice(dot + 2) : null;
      } catch {
        split = null;
      }
    }
    const done = closed.get(profile) ?? [];
    // Live value (display only, ARN-021): cash plus each holding at its delayed quote (or its close),
    // when any holding has a quote newer than its close. Same prices as the holdings list below.
    const held = holds.get(profile) ?? [];
    const liveCodes = held.filter((h) => liveAt.has(s(h.code)));
    let liveValue: bigint | null = null;
    let liveLabel: string | null = null;
    if (liveCodes.length > 0 && held.every((h) => nowOf.has(s(h.code)))) {
      liveValue = held.reduce(
        (sum, h) => sum + big(h.qty) * nowOf.get(s(h.code))!,
        big(day.cash_micro),
      );
      const at = liveCodes.map((h) => liveAt.get(s(h.code))!).sort()[liveCodes.length - 1]!;
      liveLabel = `Delayed, ${quoteTimeMelbourne(at)}`;
    }
    const shown = liveValue ?? value;
    // D-1874: invested (cost), worth now (a holding without a price counts at its cost), cash, total
    const cashMicro = big(day.cash_micro);
    const cost = held.reduce((sum, h) => sum + big(h.qty) * big(h.entry_micro), 0n);
    const worth = held.reduce(
      (sum, h) => sum + big(h.qty) * (nowOf.get(s(h.code)) ?? big(h.entry_micro)),
      0n,
    );
    const total = cashMicro + worth;
    // D-1896: today's move, summed over the holdings that have a price and a base
    let dayNum = 0n;
    let dayDen = 0n;
    let dayAny = false;
    for (const h of held) {
      const now = nowOf.get(s(h.code));
      const b = dayBase(h);
      if (now === undefined || b === null) continue;
      dayNum += big(h.qty) * (now - b);
      dayDen += big(h.qty) * b;
      dayAny = true;
    }
    const closeDays = held.map((h) => closeDayOf.get(s(h.code))).filter((d) => d !== undefined);
    const lastClose = closeDays.sort()[closeDays.length - 1];
    const dayMove = {
      dayGain: masked || !dayAny ? null : money(dayNum, env.currency),
      dayGainPpm: dayAny ? ppm(dayNum, dayDen) : null,
      dayLabel: !dayAny
        ? null
        : (liveLabel ??
          (lastClose === undefined || masked
            ? "End of day"
            : `End of day ${formatDay(lastClose)}`)),
    };
    return {
      ...base,
      started: true,
      asOfD: masked ? null : s(day.d),
      value: masked ? null : money(shown, env.currency),
      cash: masked ? null : money(s(day.cash_micro), env.currency),
      gain: masked ? null : money(shown - seed, env.currency),
      sinceStartPpm: ppm(shown - seed, seed),
      liveLabel,
      closeValue: masked || liveLabel === null ? null : money(value, env.currency),
      closeSinceStartPpm: liveLabel === null ? null : ppm(value - seed, seed),
      holdingsCount: held.length,
      invested: masked ? null : money(cost, env.currency),
      worthNow: masked ? null : money(worth, env.currency),
      investedGain: masked || cost === 0n ? null : money(worth - cost, env.currency),
      investedGainPpm: cost > 0n ? ppm(worth - cost, cost) : null,
      cashPpm: ppm(cashMicro, total),
      total: masked ? null : money(total, env.currency),
      totalSinceStartPpm: ppm(total - seed, seed),
      worstFallPpm: Number(worst.get(profile)?.[0]?.worst ?? 0), // money-float-ok: SQL integer ppm
      ...dayMove,
      holdings: held.map((h) => {
        const entry = big(h.entry_micro);
        const now = nowOf.get(s(h.code)) ?? null;
        const base = dayBase(h);
        return {
          stock: label(h.pub_d, h.code),
          company: companyOf.get(s(h.code)) ?? null,
          strategy: nameOf(h.strategy),
          strategyKey: s(h.strategy),
          entryD: masked ? null : s(h.entry_d),
          entry: masked ? null : money(entry, env.currency),
          now: masked || now === null ? null : money(now, env.currency),
          changePpm: now === null ? null : ppm(now - entry, entry),
          qty: masked ? null : Number(h.qty), // money-float-ok: share count
          cost: masked ? null : money(big(h.qty) * entry, env.currency),
          worth: masked || now === null ? null : money(big(h.qty) * now, env.currency),
          daysHeld: masked ? null : calendarDays(s(h.entry_d), s(day.d)),
          gain: masked || now === null ? null : money(big(h.qty) * (now - entry), env.currency),
          dayGain:
            masked || now === null || base === null
              ? null
              : money(big(h.qty) * (now - base), env.currency),
          dayChangePpm: now === null || base === null ? null : ppm(now - base, base),
        };
      }),
      split,
      splitWhy,
      trades: (recent.get(profile) ?? []).map((t) => ({
        d: masked ? null : s(t.d),
        stock: label(t.pub_d, t.code),
        company: companyOf.get(s(t.code)) ?? null,
        words: s(t.words),
      })),
      closed: done.length,
      wins: done.filter((x) => big(x.net) > 0n).length,
    };
  });
  return {
    masked,
    seed: masked ? null : money(seed, env.currency),
    stockMaxPct: settings.stockMaxPct,
    strategyMaxPct: settings.strategyMaxPct,
    startD: settings.startD,
    portfolios,
  };
}
