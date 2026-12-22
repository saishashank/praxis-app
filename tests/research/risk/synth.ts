// Made-up history folders, worlds and cross-sections for the D-1922 risk-look tests. No real data.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashUnit } from "@/lib/research/in/engine";
import type { Row, Section, Survivor } from "@/lib/research/risk/blocks";

export const u = (key: string): number => hashUnit(`synth|${key}`);
/** A standard normal from two hashed uniforms. */
export const gauss = (key: string): number =>
  Math.sqrt(-2 * Math.log(1 - u(`${key}|a`))) * Math.cos(2 * Math.PI * u(`${key}|b`));

export function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  for (
    let t = Date.parse(`${from}T00:00:00Z`);
    t <= Date.parse(`${to}T00:00:00Z`);
    t += 86_400_000
  ) {
    const day = new Date(t).getUTCDay();
    if (day !== 0 && day !== 6) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

const epoch = (d: string): number => Date.parse(`${d}T03:00:00Z`) / 1000;

export type SynthCode = {
  readonly code: string;
  readonly industry?: string;
  /** Daily volatility. */
  readonly vol: number;
  readonly drift?: number;
  readonly volume?: number;
  readonly splits?: Record<string, { date: number; numerator: number; denominator: number }>;
  /** Close multipliers from a session index on (an unexplained jump). */
  readonly jump?: { at: number; factor: number };
};

export function yahooFile(dates: readonly string[], c: SynthCode, market: readonly number[]) {
  let price = 10;
  const open: number[] = [];
  const high: number[] = [];
  const low: number[] = [];
  const close: number[] = [];
  const volume: number[] = [];
  dates.forEach((d, i) => {
    const r = (c.drift ?? 0.0008) + c.vol * (0.8 * gauss(`${c.code}|${d}`)) + 0.6 * market[i]!;
    const prev = price;
    price = prev * (1 + r);
    const jumped = c.jump && i >= c.jump.at ? c.jump.factor : 1;
    const o = prev * (1 + 0.2 * c.vol * gauss(`o|${c.code}|${d}`));
    const cl = price;
    open.push(o * jumped);
    close.push(cl * jumped);
    high.push(Math.max(o, cl) * (1 + c.vol * u(`h|${c.code}|${d}`)) * jumped);
    low.push(Math.min(o, cl) * (1 - c.vol * u(`l|${c.code}|${d}`)) * jumped);
    const base = c.volume ?? 1_000_000;
    volume.push(
      Math.round(
        (c.jump && i >= c.jump.at ? base / 10 : base) * (0.7 + 0.6 * u(`v|${c.code}|${d}`)),
      ),
    );
  });
  return {
    tz: "Australia/Sydney",
    timestamps: dates.map(epoch),
    open,
    high,
    low,
    close,
    volume,
    splits: c.splits ?? {},
  };
}

export const marketMoves = (dates: readonly string[]): number[] =>
  dates.map((d) => 0.006 * gauss(`mkt|${d}`));

export function codeList(n: number): SynthCode[] {
  return Array.from({ length: n }, (_, i) => ({
    code: `S${String(i).padStart(3, "0")}`,
    industry: i % 2 === 0 ? "Materials" : "Banks",
    vol: 0.008 + 0.024 * u(`vol|${i}`),
  }));
}

export function writeHistory(dates: readonly string[], codes: readonly SynthCode[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-risk-"));
  for (const sub of ["index", "yahoo", "meta"]) mkdirSync(path.join(dir, sub));
  const market = marketMoves(dates);
  let level = 5000;
  writeFileSync(
    path.join(dir, "index", "_AXJO.json"),
    JSON.stringify({
      tz: "Australia/Sydney",
      timestamps: dates.map(epoch),
      close: market.map((m) => (level *= 1 + m + 0.0002)),
    }),
  );
  for (const c of codes)
    writeFileSync(
      path.join(dir, "yahoo", `${c.code}.json`),
      JSON.stringify(yahooFile(dates, c, market)),
    );
  writeFileSync(
    path.join(dir, "meta", "asx_listed_2026-01-01.json"),
    JSON.stringify({
      rows: codes.map((c) => ({ code: c.code, industry: c.industry ?? "Not Applic" })),
    }),
  );
  return dir;
}

// ---- cross-sections ---------------------------------------------------------------------------------------------

export const row = (code: string, o: Partial<Row> = {}): Row => ({
  code,
  sigma60: 0.02,
  realised: 0.02,
  absR20: 0.05,
  basketLeg: 0.01,
  adv20: 1_000_000,
  liqShare: 1,
  vLong: 0.02,
  vRange: 0.02,
  vState: 0,
  exitFlag: false,
  exitOutcome: 0,
  ...o,
});

/** 100 names a block: each name's volatility persists, so the measures carry real information. */
export function plantedSection(k: number, o: { names?: number; persist?: boolean } = {}): Section {
  const n = o.names ?? 100;
  const persist = o.persist ?? true;
  const d = new Date(Date.UTC(2022, 0, 3) + k * 28 * 86_400_000).toISOString().slice(0, 10);
  const off = k % 3 === 0;
  const scale = off ? 1.4 : 1;
  const market = Array.from({ length: 80 }, (_, j) => 0.012 * gauss(`m|${k}|${j}`));
  const sectorMoves = [0, 1].map((g) =>
    Array.from({ length: 80 }, (_, j) => 0.012 * gauss(`sec|${g}|${k}|${j}`)),
  );
  const rows: Row[] = [];
  const survivors: Survivor[] = [];
  for (let i = 0; i < n; i++) {
    const trueVol = 0.01 + 0.03 * u(`tv|${i}`);
    const sigma = trueVol * Math.exp(0.25 * gauss(`se|${k}|${i}`));
    const realised = persist
      ? trueVol * scale * Math.exp(0.1 * gauss(`r|${k}|${i}`))
      : 0.01 + 0.03 * u(`rn|${k}|${i}`);
    const absR20 = Math.abs(gauss(`R|${k}|${i}`)) * trueVol * Math.sqrt(20);
    const leg = gauss(`leg|${k}|${i}`) * trueVol * Math.sqrt(20);
    const flag = i % 10 === 0;
    const r = row(`P${String(i).padStart(3, "0")}`, {
      sigma60: sigma,
      realised,
      absR20,
      basketLeg: leg,
      adv20: i % 4 === 0 ? 300_000 : 2_000_000,
      liqShare: i % 4 === 0 ? 0.5 : 0.99,
      vLong: trueVol * Math.exp(0.05 * gauss(`vl|${k}|${i}`)),
      vRange: trueVol * Math.exp(0.05 * gauss(`vr|${k}|${i}`)),
      vState: Math.log(trueVol / sigma),
      exitFlag: flag,
      exitOutcome: (flag ? -0.5 : 0) + 0.1 * gauss(`ex|${k}|${i}`),
    });
    rows.push(r);
    // pairs: a persistent pair loading and an industry factor
    const group = i % 2;
    const loading = 0.2 + 2 * u(`load|${i}`);
    const series = (from: number, len: number): Float64Array =>
      Float64Array.from(
        { length: len },
        (_, j) =>
          loading * market[from + j]! +
          sectorMoves[group]![from + j]! +
          0.012 * gauss(`e|${k}|${i}|${from + j}`),
      );
    const ks = 0.5 + 1.5 * u(`k|${k}|${i}`);
    const rate = ks < 1 ? 0.8 : ks < 1.5 ? 0.6 : 0.4;
    survivors.push({
      code: r.code,
      rank: i,
      row: r,
      k: ks,
      touched: u(`t|${k}|${i}`) < rate,
      trailing: series(0, 60),
      next: series(60, 20),
      industry: group === 0 ? "Materials" : "Banks",
    });
  }
  return { t: k * 20, d, regime: off ? "RISK-OFF" : "RISK-ON", rows, survivors };
}

export const planted = (blocks: number, o: { names?: number; persist?: boolean } = {}): Section[] =>
  Array.from({ length: blocks }, (_, k) => plantedSection(k, o));
