// D-1912 Stage 0: the data report and the report-only cost lines (pure). Counts and shares only; no measure, no return.
import type { CleanPanel } from "./clean";

export type YearRow = {
  readonly year: string;
  readonly sessions: number;
  readonly rowsPerSession: { min: number; mean: number; max: number };
  readonly liquidPerSession: { min: number; mean: number; max: number };
  readonly eligiblePerSession: { min: number; mean: number; max: number };
  readonly factorEvents: number;
  readonly breaks: number;
};

export type DataReport = {
  readonly sessions: number;
  readonly firstSession: string;
  readonly lastSession: string;
  readonly isins: number;
  readonly entities: number;
  readonly bridgedEntities: number;
  readonly symbolChanges: number;
  readonly delisted: number;
  readonly rows: number;
  readonly factorEvents: number;
  /** Factor events on a day right after the previous row (a corporate action or a missed special session) / after a gap. */
  readonly factorEventsConsecutive: number;
  readonly factorEventsAfterGap: number;
  /** Sessions on which at least MARKET_WIDE_SHARE of the rows carry a factor event (a special session the files miss). */
  readonly marketWideEventSessions: number;
  /** Detector confirmations; those with a raw close-to-close move of 30 % or more (they would have been breaks) and below it. */
  readonly splitDetections: number;
  readonly splitDetectionsLarge: number;
  readonly splitDetectionsLargeLiquid: number;
  readonly splitDetectionsSmall: number;
  readonly splitDetectionsSmallLiquid: number;
  readonly splitSmallByRatio: Readonly<Record<string, number>>;
  /** ETF / fund units (ISIN prefix INF) removed from the universe: entities, entities that were ever liquid, mean per session. */
  readonly fundEntities: number;
  readonly fundEntitiesEverLiquid: number;
  readonly fundLiquidPerSessionMean: number;
  readonly breaks: number;
  readonly liquidBreaks: number;
  readonly liquidBreaksDown: number;
  /** Shares of rows: lock-limit no-fill days (all rows, liquid rows) and break-excluded days (liquid rows). */
  readonly noFillShareAll: number;
  readonly noFillShareLiquid: number;
  readonly breakExcludedShareLiquid: number;
  readonly byYear: readonly YearRow[];
};

const stat = (xs: readonly number[]): { min: number; mean: number; max: number } => ({
  min: xs.length === 0 ? 0 : Math.min(...xs),
  mean: xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length,
  max: xs.length === 0 ? 0 : Math.max(...xs),
});

/** A session on which this share of the rows has a factor event is market-wide (a special session), not a corporate action. */
export const MARKET_WIDE_SHARE = 0.05; // threshold-ok: D-1912 report-only classification

/** A detection on a day whose raw close-to-close move is at least this would have been an unexplained break. */
export const SPLIT_LARGE_MOVE = 0.3; // threshold-ok: D-1912 report-only, equals BREAK_BOUND

export function dataReport(
  p: CleanPanel,
  bridged: { isins: number; entities: number; bridgedEntities: number; symbolChanges: number },
): DataReport {
  const n = p.sessions.length;
  const rows = new Array<number>(n).fill(0);
  const liquid = new Array<number>(n).fill(0);
  const elig = new Array<number>(n).fill(0);
  const events = new Array<number>(n).fill(0);
  const breaks = new Array<number>(n).fill(0);
  let nRows = 0;
  let noFillAll = 0;
  let noFillLiquid = 0;
  let liquidRows = 0;
  let breakEx = 0;
  let delisted = 0;
  let evCons = 0;
  let evGap = 0;
  let liqBreaks = 0;
  let sd = 0;
  let funds = 0;
  let fundsLiquid = 0;
  let fundLiqRows = 0;
  let sdLarge = 0;
  let sdLargeLiq = 0;
  let sdSmall = 0;
  let sdSmallLiq = 0;
  const smallBy: Record<string, number> = {};
  let liqBreaksDown = 0;
  for (const e of p.entities) {
    if (e.fund) {
      funds++;
      if (e.liquid.some((x) => x === 1)) fundsLiquid++;
    }
    if (e.n > 0 && e.s[e.n - 1]! < n - 1) delisted++;
    for (let i = 0; i < e.n; i++) {
      const s = e.s[i]!;
      rows[s]!++;
      nRows++;
      noFillAll += e.noFill[i]!;
      events[s]! += e.event[i]!;
      if (e.event[i] === 1) {
        if (i > 0 && s - e.s[i - 1]! === 1) evCons++;
        else evGap++;
      }
      if (e.split[i] === 1 && i > 0) {
        sd++;
        const raw = e.rawClose[i]! / e.rawClose[i - 1]! - 1;
        if (Math.abs(raw) >= SPLIT_LARGE_MOVE) {
          sdLarge++;
          if (e.liquid[i] === 1) sdLargeLiq++;
        } else {
          sdSmall++;
          if (e.liquid[i] === 1) sdSmallLiq++;
          const k = (e.c[i - 1]! / e.rawClose[i - 1]! / (e.c[i]! / e.rawClose[i]!)).toFixed(3);
          smallBy[k] = (smallBy[k] ?? 0) + 1;
        }
      }
      if (e.isBreak[i] === 1 && e.liquid[i] === 1) {
        liqBreaks++;
        if (e.c[i]! < e.c[i - 1]!) liqBreaksDown++;
      }
      breaks[s]! += e.isBreak[i]!;
      if (e.fund && e.liquid[i] === 1) fundLiqRows++;
      if (e.liquid[i] === 1) {
        liquidRows++;
        noFillLiquid += e.noFill[i]!;
        breakEx += e.excludedByBreak[i]!;
      }
      liquid[s]! += e.regimeOk[i]!;
      elig[s]! += e.eligible[i]!;
    }
  }
  const years = [...new Set(p.sessions.map((d) => d.slice(0, 4)))];
  const byYear = years.map((y) => {
    const idx: number[] = [];
    p.sessions.forEach((d, i) => {
      if (d.startsWith(y)) idx.push(i);
    });
    return {
      year: y,
      sessions: idx.length,
      rowsPerSession: stat(idx.map((i) => rows[i]!)),
      liquidPerSession: stat(idx.map((i) => liquid[i]!)),
      eligiblePerSession: stat(idx.map((i) => elig[i]!)),
      factorEvents: idx.reduce((a, i) => a + events[i]!, 0),
      breaks: idx.reduce((a, i) => a + breaks[i]!, 0),
    };
  });
  return {
    sessions: n,
    firstSession: p.sessions[0] ?? "",
    lastSession: p.sessions[n - 1] ?? "",
    ...bridged,
    delisted,
    rows: nRows,
    factorEvents: p.factorEvents,
    factorEventsConsecutive: evCons,
    factorEventsAfterGap: evGap,
    marketWideEventSessions: events.filter(
      (x, i) => rows[i]! > 0 && x / rows[i]! >= MARKET_WIDE_SHARE,
    ).length,
    splitDetections: sd,
    splitDetectionsLarge: sdLarge,
    splitDetectionsLargeLiquid: sdLargeLiq,
    splitDetectionsSmall: sdSmall,
    splitDetectionsSmallLiquid: sdSmallLiq,
    splitSmallByRatio: smallBy,
    fundEntities: funds,
    fundEntitiesEverLiquid: fundsLiquid,
    fundLiquidPerSessionMean: n === 0 ? 0 : fundLiqRows / n,
    breaks: p.breaks,
    liquidBreaks: liqBreaks,
    liquidBreaksDown: liqBreaksDown,
    noFillShareAll: nRows === 0 ? 0 : noFillAll / nRows,
    noFillShareLiquid: liquidRows === 0 ? 0 : noFillLiquid / liquidRows,
    breakExcludedShareLiquid: liquidRows === 0 ? 0 : breakEx / liquidRows,
    byYear,
  };
}

// ---- report-only cost lines -------------------------------------------------------------------------------------

export const AU_PARCELS_AUD = [500, 1000, 2000] as const; // threshold-ok: D-1912 report-only A$ parcels

/**
 * AU P6 round trip (fraction of the parcel) for a tier at the tier's ADV floor. The provider lives outside src/lib/research
 * (scripts/research/d1912/auCost.ts: it uses the picks module `tierRoundTripPpm`, which the research boundary forbids) and is
 * handed to the look command by the runner. Report only: nothing reads it for a decision.
 */
export type AuRoundTrip = (parcelAud: number, tier: "U1" | "U2") => number;
