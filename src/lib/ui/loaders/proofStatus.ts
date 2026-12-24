// D-1919: the model of the status page: what is certain, verified, measured, above chance, failed and waiting, the record of
// all picks so far (counts first, averages of stored results, no statistic of any kind) and the protections. SERVER ONLY.
// It computes no test: every verdict is read from the evidence file, every return from stored outcome rows.
import "server-only";
import type { Client } from "@libsql/client";
import { getConfig } from "@/lib/config/store";
import { familyStatusMap } from "@/lib/cortex/store";
import type { CalendarKind, CalendarRow } from "@/lib/data/calendar";
import type { CostReport } from "@/lib/ownerTools/tradeLog/costReport";
import { nthSessionAfter } from "@/lib/picks/generate";
import { harmGate, harmSinceD, PROOF_FORWARD_LOCK_D } from "@/lib/picks/harmAlarm";
import { evidenceRows, provenEntries, type EvidenceRow } from "@/lib/proof/evidence";
import { readLatches, type LatchId } from "@/lib/proof/latch";

const MAX_ROWS = 5000; // threshold-ok: D-1919 newest closed outcomes read for the record
const HOLD = 20; // threshold-ok: D-1919 a separate period is 20 sessions

/** The measures of the history look, in the order shown: id, plain name, the latch that can withdraw its line. */
export const HISTORY_TESTS: readonly { id: string; name: string; latch: LatchId | null }[] = [
  { id: "T2", name: "Usual 20-session swing", latch: "risk-range" },
  { id: "P1b", name: "Tonight's five together", latch: "basket-range" },
  { id: "S-move", name: "Move against the stop distance", latch: "move-rate" },
  { id: "L-fit", name: "Liquidity fits your parcel", latch: "liquidity-fit" },
  { id: "M1", name: "Machine check: volatile shares stay volatile", latch: null },
];

/** The tests that credit a Cortex measure or a note on the card: named only so that a failure is listed. */
export const SECOND_TESTS: readonly { id: string; name: string }[] = [
  { id: "V-long", name: "One-year swing adds to the 60-session swing" },
  { id: "V-range", name: "Daily high-low range adds to the 60-session swing" },
  { id: "R-regime", name: "Shares swing more in a risk-off market" },
  { id: "K-pairs", name: "Link and industry concentration of the night's picks" },
  { id: "V-state", name: "A calm share's swing is understated" },
  { id: "L-exit", name: "Exit-liquidity warning" },
];

/** History tests of pick rules that had already failed when this page was built. */
export const EARLIER_FAILED: readonly string[] = [
  "The 52-week-high money rule on Australian history (18 December 2026)",
  "The same rule with low turnover on Indian shares (20 December 2026)",
  "A low-volatility and 52-week-high combination on history",
  "Dividend-month timing on Australian history (24 December 2026)",
];

export type HistoryLine = { readonly name: string; readonly status: string };

export type ProofRecord = {
  readonly closed: number;
  readonly shares: number;
  readonly periods: number;
  readonly pickAvgPpm: number | null;
  readonly luckAvgPpm: number | null;
  readonly marketAvgPpm: number | null;
};

export type ProofStatusModel = {
  readonly proven: readonly string[];
  readonly history: readonly HistoryLine[];
  readonly failed: readonly string[];
  readonly harm: { readonly line: string; readonly banner: string | null };
  /** A family that left shadow while forward tests run, or null. */
  readonly tripwire: string | null;
  readonly record: ProofRecord | null;
  readonly breakEven: readonly { readonly parcelAud: number; readonly pct: number }[];
  /** The Owner only: fills and the spread; null for everyone else or when unreadable. */
  readonly fills: CostReport | null;
  readonly owner: boolean;
};

const dateOf = (d: string): string =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });

export function historyLine(
  t: (typeof HISTORY_TESTS)[number],
  rows: readonly EvidenceRow[],
  latched: ReadonlySet<LatchId>,
): HistoryLine {
  const row = rows.find((r) => r.test === t.id);
  let status = "not tested";
  if (row !== undefined) {
    const day = dateOf(row.lookedOn);
    status =
      row.verdict === "PASS"
        ? `passed ${day}`
        : row.verdict === "INCONCLUSIVE"
          ? `no verdict ${day}`
          : `failed ${day}`;
    if (row.verdict === "PASS" && t.latch !== null && latched.has(t.latch))
      status += ", since withdrawn by its forward monitor";
  }
  return { name: t.name, status };
}

export type RecordRow = {
  readonly d: string;
  readonly kind: string;
  readonly code: string;
  readonly netPpm: number;
  readonly marketRetPpm: number | null;
};

const mean = (xs: readonly number[]): number | null =>
  xs.length === 0 ? null : Math.round(xs.reduce((a, b) => a + b, 0) / xs.length);

/** Counts and plain averages of the closed outcomes, one share on one night counted once. */
export function buildRecord(
  rows: readonly RecordRow[],
  calendar: readonly CalendarRow[],
): ProofRecord {
  const seen = new Map<string, RecordRow>();
  for (const r of rows) {
    const k = `${r.kind}|${r.d}|${r.code}`;
    if (!seen.has(k)) seen.set(k, r);
  }
  const picks = [...seen.values()].filter((r) => r.kind === "pick");
  const luck = [...seen.values()].filter((r) => r.kind === "luck");
  const dates = [...new Set(picks.map((r) => r.d))].sort();
  let periods = 0;
  let next = "";
  for (const d of dates) {
    if (d < next) continue;
    periods += 1;
    next = nthSessionAfter(d, HOLD, calendar);
  }
  return {
    closed: picks.length,
    shares: new Set(picks.map((r) => r.code)).size,
    periods,
    pickAvgPpm: mean(picks.map((r) => r.netPpm)),
    luckAvgPpm: mean(luck.map((r) => r.netPpm)),
    marketAvgPpm: mean(picks.flatMap((r) => (r.marketRetPpm === null ? [] : [r.marketRetPpm]))),
  };
}

async function loadRecord(db: Client, market: string): Promise<ProofRecord> {
  // rows-ok: newest closed outcomes of one market, LIMIT MAX_ROWS
  const r = await db.execute({
    sql: `SELECT o.d, o.kind, o.net_ppm, p.code, m.market_ret_ppm
          FROM pick_outcome o
          JOIN pick p ON p.market = o.market AND p.d = o.d AND p.profile = o.profile AND p.rank = o.rank
          LEFT JOIN pick_market m ON m.market = o.market AND m.d = o.d AND m.profile = o.profile
            AND m.rank = o.rank AND m.kind = o.kind AND m.missed = 0
          WHERE o.market = ? AND o.state = 'closed' AND o.net_ppm IS NOT NULL
          ORDER BY o.d DESC, o.profile, o.rank LIMIT ?`,
    args: [market, MAX_ROWS],
  });
  const rows: RecordRow[] = r.rows.map((x) => ({
    d: String(x.d),
    kind: String(x.kind),
    code: String(x.code),
    netPpm: Number(x.net_ppm), // money-float-ok: SQL integer ppm
    marketRetPpm: x.market_ret_ppm === null ? null : Number(x.market_ret_ppm), // money-float-ok: SQL integer ppm
  }));
  const from = rows.length === 0 ? "" : rows[rows.length - 1]!.d;
  // rows-ok: holidays of one market from the first record date, a few a year
  const h = await db.execute({
    sql: `SELECT d, kind, close_time, confirmed FROM trading_calendar
          WHERE market = ? AND kind = 'holiday' AND d >= ? ORDER BY d LIMIT 400`,
    args: [market, from],
  });
  const calendar: CalendarRow[] = h.rows.map((x) => ({
    d: String(x.d),
    kind: String(x.kind) as CalendarKind,
    close_time: x.close_time === null ? null : String(x.close_time),
    confirmed: Number(x.confirmed) === 1 ? 1 : 0, // money-float-ok: a flag
  }));
  return buildRecord(rows, calendar);
}

const soft = async <T>(fn: () => Promise<T>, otherwise: T): Promise<T> => {
  try {
    return await fn();
  } catch {
    return otherwise;
  }
};

export async function loadProofStatus(
  db: Client,
  market: string,
  o: { owner: boolean; lockD?: string | null; evidence?: readonly EvidenceRow[] },
): Promise<ProofStatusModel> {
  const { loadCostReport, BREAK_EVEN_PARCELS_AUD, feeTable } =
    await import("@/lib/ownerTools/tradeLog/costReport");
  const rows = o.evidence ?? evidenceRows();
  const latches = await soft(() => readLatches(db, market), new Map());
  const latched = new Set<LatchId>(latches.keys());
  const lock = o.lockD === undefined ? PROOF_FORWARD_LOCK_D : o.lockD;
  const alarm = latches.get("harm-alarm");
  const line =
    alarm !== undefined
      ? `fired on ${dateOf(alarm.setOn)}`
      : lock === null || (await soft(() => harmSinceD(db, market), null)) === null
        ? "not started yet"
        : "watching, not fired";
  const banner = (await soft(() => harmGate(db, market, dateOf), { hidden: false, text: null }))
    .text;
  const status = await soft(() => familyStatusMap(db, market, "9999-12-31"), null);
  const moved = status !== null && Object.values(status).some((s) => s !== "shadow");
  return {
    proven: provenEntries().map((e) => e.scope),
    history: HISTORY_TESTS.map((t) => historyLine(t, rows, latched)),
    failed: [
      ...EARLIER_FAILED,
      ...[...HISTORY_TESTS, ...SECOND_TESTS]
        .filter((t) =>
          rows.some((r) => r.test === t.id && (r.verdict === "FAIL" || r.verdict === "HARM")),
        )
        .map((t) => `${t.name} (history test)`),
    ],
    harm: { line, banner },
    tripwire: moved
      ? "A strategy has left shadow, so the learner can now act on a live idea; the running forward tests are affected."
      : null,
    record: await soft(() => loadRecord(db, market), null),
    breakEven: feeTable(BREAK_EVEN_PARCELS_AUD).map((l, i) => ({
      parcelAud: BREAK_EVEN_PARCELS_AUD[i]!,
      pct: l.roundTripPct,
    })),
    fills:
      o.owner && Number(await soft(() => getConfig(db, "owner_cost_report"), 0)) === 1 // money-float-ok: a flag
        ? await soft(() => loadCostReport(db, market), null)
        : null,
    owner: o.owner,
  };
}
