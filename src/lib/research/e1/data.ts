// D-1923 (E1, dividend-month timing): what E1 reads from the offline history extract beyond the risk loader: each code's
// ex-dividend dates (the vendor's own dividend events), the sessions it has a bar on, and the adjusted close (total
// return). Never committed (D-1629). The names-only reading computes no price value: a close is only tested for being
// there.
import { readFileSync } from "node:fs";
import path from "node:path";
import { historyFiles, INDEX_FILE } from "../risk/data";
import { WINDOWS } from "../risk/windows";
import { localDate, sessionsFromIndexFile } from "../lineages/cxa003";

type File = {
  readonly tz?: string;
  readonly timestamps?: readonly number[];
  readonly close?: readonly (number | null)[];
  readonly adjclose?: readonly (number | null)[];
  readonly dividends?: Readonly<Record<string, { amount?: number; date?: number }>>;
};

const read = (file: string): File => JSON.parse(readFileSync(file, "utf8")) as File;

/** Ex-dividend dates of one file, ascending and distinct (only events with a positive amount). */
export function exDates(file: File): string[] {
  const tz = file.tz ?? "UTC";
  const out = new Set<string>();
  for (const e of Object.values(file.dividends ?? {}))
    if (typeof e?.date === "number" && typeof e.amount === "number" && e.amount > 0)
      out.add(localDate(e.date, tz));
  return [...out].sort();
}

export type E1Code = {
  readonly code: string;
  readonly ex: readonly string[];
  /** Session indices with a bar. */
  readonly bars: ReadonlySet<number>;
  /** Adjusted close by session index; NaN where there is none. Null in the names-only reading. */
  readonly adj: Float64Array | null;
};

export type E1Data = {
  readonly dates: readonly string[];
  /** Index of the first W1 session: the block phase. */
  readonly phase: number;
  readonly codes: ReadonlyMap<string, E1Code>;
};

/** Sessions up to the end of W1 (later sessions are never read), then every code. */
export function loadE1(dir: string, o: { prices: boolean }): E1Data {
  const dates = sessionsFromIndexFile(read(path.join(dir, INDEX_FILE))).filter(
    (d) => d <= WINDOWS.w1.to,
  );
  const sessionOf = new Map(dates.map((d, i) => [d, i]));
  const first = dates.findIndex((d) => d >= WINDOWS.w1.from);
  const codes = new Map<string, E1Code>();
  for (const name of historyFiles(dir)) {
    const code = name.slice(0, -".json".length);
    const file = read(path.join(dir, "yahoo", name));
    const tz = file.tz ?? "UTC";
    const bars = new Set<number>();
    const adj = o.prices ? new Float64Array(dates.length).fill(Number.NaN) : null;
    (file.timestamps ?? []).forEach((ts, i) => {
      const s = sessionOf.get(localDate(ts, tz));
      if (s === undefined || !((file.close?.[i] ?? 0) > 0)) return;
      bars.add(s);
      const a = file.adjclose?.[i];
      if (adj !== null) adj[s] = typeof a === "number" && a > 0 ? a : Number.NaN;
    });
    codes.set(code, { code, ex: exDates(file), bars, adj });
  }
  return { dates, phase: first < 0 ? dates.length : first, codes };
}
