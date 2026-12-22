// D-1922 risk engine loader (design 3.0): the offline history extract (`data/history`, never committed, D-1629) into
// typed arrays, one code at a time. Same reading rules as the CXA-003 lineage: the session calendar is the ASX 200 index
// file, a bar off the calendar or without a positive close is dropped, prices are the vendor's split-adjusted series and
// the raw close (tier price floor) is rebuilt from the splits. Unexplained price breaks are flagged by the app's own
// D-1863 rule. Nothing after `maxDate` is ever read into a series.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { defaultAgentParams } from "@/lib/agents/params";
import { regimeSeries, type RegimeLabel } from "@/lib/agents/regime";
import { unexplainedBreaks } from "@/lib/data/adjustBars";
import { localDate, sessionsFromIndexFile } from "../lineages/cxa003";
import { parseIndustryFile } from "../lineages/sectorIc";
import { WINDOWS } from "./windows";

export const MICRO = 1_000_000; // threshold-ok: micro units

export type Stock = {
  readonly code: string;
  /** Session index of each bar, ascending. */
  readonly session: Int32Array;
  /** Bar index per session, -1 where there is no bar. */
  readonly pos: Int32Array;
  readonly open: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
  readonly close: Float64Array;
  readonly volume: Float64Array;
  readonly rawFactor: Float64Array;
  /** breaksUpTo[i] = number of unexplained breaks at bars 0..i. */
  readonly breaksUpTo: Int32Array;
};

export type World = {
  readonly dates: readonly string[];
  readonly stocks: readonly Stock[];
  /** The market regime at each session's close (the app's AGT-101 rule on the index). */
  readonly regime: readonly RegimeLabel[];
  /** Index of the first W1 session in the whole calendar (dates only): the one block phase of every window. */
  readonly phase: number;
  /** Code to GICS industry group (the extract's one static map). */
  readonly industry: ReadonlyMap<string, string>;
};

type YahooFile = {
  readonly tz?: string;
  readonly timestamps?: readonly number[];
  readonly open?: readonly (number | null)[];
  readonly high?: readonly (number | null)[];
  readonly low?: readonly (number | null)[];
  readonly close?: readonly (number | null)[];
  readonly volume?: readonly (number | null)[];
  readonly splits?: Readonly<
    Record<string, { date?: number; numerator?: number; denominator?: number }>
  >;
};

/** True when a break lies at a bar in (fromBar, toBar], i.e. inside the returns between those bars. */
export function breakBetween(s: Stock, fromBar: number, toBar: number): boolean {
  const at = (i: number): number => (i < 0 ? 0 : s.breaksUpTo[i]!);
  return at(toBar) - at(fromBar) > 0;
}

const positive = (x: number | null | undefined): number =>
  typeof x === "number" && x > 0 ? x : Number.NaN;

export function parseStock(
  code: string,
  file: YahooFile,
  sessionOf: ReadonlyMap<string, number>,
  sessionCount: number,
): Stock | null {
  const tz = file.tz ?? "UTC";
  const ts = file.timestamps ?? [];
  const splits: { exDate: string; ratio: number }[] = [];
  for (const sp of Object.values(file.splits ?? {})) {
    if (typeof sp?.date !== "number" || !sp.numerator || !sp.denominator) continue;
    const ratio = sp.numerator / sp.denominator;
    if (Number.isFinite(ratio) && ratio > 0 && ratio !== 1)
      splits.push({ exDate: localDate(sp.date, tz), ratio });
  }
  const idx: number[] = [];
  const sess: number[] = [];
  const day: string[] = [];
  for (let i = 0; i < ts.length; i++) {
    const d = localDate(ts[i]!, tz);
    const s = sessionOf.get(d);
    if (s === undefined || !(positive(file.close?.[i]) > 0)) continue;
    const last = sess[sess.length - 1];
    if (s === last) {
      idx[idx.length - 1] = i; // a duplicate date: the later row wins
      continue;
    }
    if (last !== undefined && s < last) throw new RangeError(`${code}: bars not in date order`);
    idx.push(i);
    sess.push(s);
    day.push(d);
  }
  const n = idx.length;
  if (n === 0) return null;
  const pos = new Int32Array(sessionCount).fill(-1);
  const open = new Float64Array(n);
  const high = new Float64Array(n);
  const low = new Float64Array(n);
  const close = new Float64Array(n);
  const volume = new Float64Array(n);
  const rawFactor = new Float64Array(n);
  for (let b = 0; b < n; b++) {
    const i = idx[b]!;
    pos[sess[b]!] = b;
    close[b] = file.close![i] as number;
    open[b] = positive(file.open?.[i]);
    high[b] = positive(file.high?.[i]) || close[b]!;
    low[b] = positive(file.low?.[i]) || close[b]!;
    const v = file.volume?.[i];
    volume[b] = typeof v === "number" && v >= 0 ? v : 0;
    let f = 1;
    for (const sp of splits) if (sp.exDate > day[b]!) f *= sp.ratio;
    rawFactor[b] = f;
  }
  // The vendor series is already split-adjusted, so a listed split explains no remaining jump: none is passed.
  const breaks = new Set(
    unexplainedBreaks(
      day.map((d, b) => ({ d, c: close[b]!, v: volume[b]! })),
      [],
    ),
  );
  const breaksUpTo = new Int32Array(n);
  for (let b = 0, k = 0; b < n; b++) breaksUpTo[b] = k += breaks.has(day[b]!) ? 1 : 0;
  return {
    code,
    session: Int32Array.from(sess),
    pos,
    open,
    high,
    low,
    close,
    volume,
    rawFactor,
    breaksUpTo,
  };
}

/** The history file set of a folder: names and sizes, for the data digest of a pre-registration. */
export function historyFiles(dir: string): string[] {
  return readdirSync(path.join(dir, "yahoo"))
    .filter((n) => /^[A-Za-z0-9]{2,6}\.json$/.test(n))
    .sort();
}

export const INDEX_FILE = path.join("index", "_AXJO.json");

/** The newest `meta/asx_listed_*.json` of a folder (the static industry map), or null. */
export function industryFile(dir: string): string | null {
  let names: string[];
  try {
    names = readdirSync(path.join(dir, "meta"));
  } catch {
    return null;
  }
  const hit = names.filter((n) => /^asx_listed_.*\.json$/.test(n)).sort();
  return hit.length === 0 ? null : path.join(dir, "meta", hit[hit.length - 1]!);
}

export function loadWorld(dir: string, maxDate: string): World {
  const index = JSON.parse(readFileSync(path.join(dir, INDEX_FILE), "utf8")) as YahooFile;
  const calendar = sessionsFromIndexFile(index);
  const first = calendar.findIndex((d) => d >= WINDOWS.w1.from);
  const dates = calendar.filter((d) => d <= maxDate);
  const sessionOf = new Map(dates.map((d, i) => [d, i]));
  const closes: bigint[] = [];
  const tz = index.tz ?? "UTC";
  const atDate = new Map<string, number>();
  (index.timestamps ?? []).forEach((t, i) => {
    const c = index.close?.[i];
    if (typeof c === "number") atDate.set(localDate(t, tz), c);
  });
  for (const d of dates) closes.push(BigInt(Math.round(atDate.get(d)! * MICRO)));
  const regime = regimeSeries(closes, defaultAgentParams()).map((r) => r.state);
  const stocks: Stock[] = [];
  for (const name of historyFiles(dir)) {
    const s = parseStock(
      name.slice(0, -".json".length),
      JSON.parse(readFileSync(path.join(dir, "yahoo", name), "utf8")) as YahooFile,
      sessionOf,
      dates.length,
    );
    if (s !== null) stocks.push(s);
  }
  const ind = industryFile(dir);
  return {
    dates,
    stocks,
    regime,
    phase: first < 0 ? calendar.length : first,
    industry: ind === null ? new Map() : parseIndustryFile(JSON.parse(readFileSync(ind, "utf8"))),
  };
}
