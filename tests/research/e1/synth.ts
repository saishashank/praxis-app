// Made-up history folders for the D-1923 E1 tests. No real data.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { codeList, gauss, weekdays, yahooFile, marketMoves } from "../risk/synth";

export const DATES = weekdays("2020-06-01", "2026-07-31");
export const PHASE = DATES.findIndex((d) => d >= "2022-01-03");

const epoch = (d: string): number => Date.parse(`${d}T03:00:00Z`) / 1000;

/** Half-yearly ex-dates, spread over the year, so about a sixth of payers are flagged in any window. */
export function exDatesOf(i: number): string[] {
  const day = String(1 + ((i * 7) % 28)).padStart(2, "0");
  const months = [1 + (i % 6), 7 + (i % 6)].map((m) => String(m).padStart(2, "0"));
  return [2020, 2021, 2022, 2023, 2024, 2025, 2026].flatMap((y) =>
    months.map((m) => `${y}-${m}-${day}`),
  );
}

export type Options = {
  readonly codes?: number;
  /** Extra total return over a 21-session window for the names flagged at its start. */
  readonly premium?: number;
};

/** True when the code is flagged at the block night at index t (the engine's own rule, restated for planting). */
function flaggedAt(ex: readonly string[], t: number): boolean {
  const start = Date.parse(`${DATES[t + 1]}T00:00:00Z`);
  return ex.some((e) => {
    const lag = (start - Date.parse(`${e}T00:00:00Z`)) / 86_400_000;
    return e <= DATES[t]! && lag >= 335 && lag <= 365;
  });
}

export function writeE1History(o: Options = {}): string {
  const n = o.codes ?? 240;
  const dir = mkdtempSync(path.join(os.tmpdir(), "e1-"));
  for (const sub of ["index", "yahoo", "meta"]) mkdirSync(path.join(dir, sub));
  const market = marketMoves(DATES);
  let level = 5000;
  writeFileSync(
    path.join(dir, "index", "_AXJO.json"),
    JSON.stringify({
      tz: "Australia/Sydney",
      timestamps: DATES.map(epoch),
      close: market.map((m) => (level *= 1 + m + 0.0002)),
    }),
  );
  codeList(n).forEach((c, i) => {
    const file = yahooFile(DATES, { ...c, vol: 0.008 }, market);
    // every seventh code never paid
    const ex = i % 7 === 0 ? [] : exDatesOf(i);
    let lift = 0;
    let level = 10;
    const adjclose = file.close.map((_, k) => {
      if (k > PHASE && (k - PHASE - 1) % 21 === 0)
        lift = flaggedAt(ex, k - 1) ? (o.premium ?? 0) / 21 : 0;
      level *= 1 + lift + 0.6 * market[k]! + 0.008 * gauss(`tr|${c.code}|${k}`);
      return level;
    });
    writeFileSync(
      path.join(dir, "yahoo", `${c.code}.json`),
      JSON.stringify({
        ...file,
        adjclose,
        dividends: Object.fromEntries(
          ex.map((d) => [String(epoch(d)), { amount: 0.1, date: epoch(d) }]),
        ),
      }),
    );
  });
  return dir;
}
