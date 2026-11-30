// D-1873: the track-record scoreboard. Pure counts and averages over the published picks of a profile, losses
// included, against the market over the SAME holding days. The market side is never computed here: every
// `marketRetPpm` is the stored `pick_market` figure, which ./vsMarket.ts built from the total-return series of
// ./benchmark.ts (DAT-235), with its basis. A withdrawn ("missed") pick is neither a win nor a loss and is
// left out of the averages; a pick still waiting or bought is "open" and is left out too (no result yet).

import type { BenchBasis } from "./benchmark";

export type ScoreboardRow = {
  /** Publication date (ISO day, or ISO week for a masked viewer; both sort as text). */
  d: string;
  /** waiting | bought | closed | missed */
  state: string;
  /** Closed picks: the result after costs in ppm. */
  netPpm: number | null;
  /** D-1862: no past similar trades behind the pick. */
  unproven: boolean;
  vsMarket: { marketRetPpm: number; missed: boolean; basis: BenchBasis } | null;
};

export type Scoreboard = {
  /** Every pick of the list. */
  total: number;
  won: number;
  lost: number;
  /** Closed at exactly zero after costs. */
  even: number;
  /** Waiting to be bought, or bought and not yet sold. */
  open: number;
  /** Withdrawn before it was bought. */
  withdrawn: number;
  /** How many of all picks are unproven (D-1862). */
  unproven: number;
  /** Closed picks that have a stored market figure; the averages below are over exactly these. */
  comparedN: number;
  avgPickPpm: number | null;
  avgMarketPpm: number | null;
  avgVsPpm: number | null;
  /** Of the compared picks, how many ended ahead of the market. */
  beatMarket: number;
  /** "total_return" only when every compared pick was measured with dividends. */
  basis: BenchBasis;
  /** The first publication date in the list. */
  since: string | null;
  /** True when the list is cut at `limit` (older picks exist and are not counted). */
  capped: boolean;
};

const mean = (v: readonly number[]): number | null =>
  v.length === 0 ? null : Math.round(v.reduce((a, b) => a + b, 0) / v.length);

export function buildScoreboard(rows: readonly ScoreboardRow[], limit: number): Scoreboard {
  let won = 0;
  let lost = 0;
  let even = 0;
  let open = 0;
  let withdrawn = 0;
  let unproven = 0;
  let beat = 0;
  let since: string | null = null;
  let allTotal = true;
  const picks: number[] = [];
  const markets: number[] = [];
  for (const r of rows) {
    if (since === null || r.d < since) since = r.d;
    if (r.unproven) unproven += 1;
    if (r.state === "missed") withdrawn += 1;
    else if (r.state === "closed" && r.netPpm !== null) {
      if (r.netPpm > 0) won += 1;
      else if (r.netPpm < 0) lost += 1;
      else even += 1;
      const m = r.vsMarket;
      if (m !== null && !m.missed) {
        picks.push(r.netPpm);
        markets.push(m.marketRetPpm);
        if (r.netPpm > m.marketRetPpm) beat += 1;
        if (m.basis !== "total_return") allTotal = false;
      }
    } else open += 1;
  }
  const avgPick = mean(picks);
  const avgMarket = mean(markets);
  return {
    total: rows.length,
    won,
    lost,
    even,
    open,
    withdrawn,
    unproven,
    comparedN: picks.length,
    avgPickPpm: avgPick,
    avgMarketPpm: avgMarket,
    avgVsPpm: avgPick === null || avgMarket === null ? null : avgPick - avgMarket,
    beatMarket: beat,
    basis: picks.length > 0 && allTotal ? "total_return" : "price_only",
    since,
    capped: rows.length >= limit,
  };
}
