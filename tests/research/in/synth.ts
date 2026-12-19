// Synthetic panels for the D-1912 tests. No real data; prices are made up.
import type { Entity, Panel } from "@/lib/research/in/bhavcopy";
import { cleanPanel, type CleanPanel } from "@/lib/research/in/clean";
import type { World } from "@/lib/research/in/engine";

export const BIG_VALUE = 500_000_000; // above the INR 88.7M liquid floor

export type SynthOpts = {
  readonly id: string;
  readonly closes: readonly number[];
  /** first session index (default 0) */
  readonly start?: number;
  readonly value?: number;
  /** quantity by row index (default 1,000,000) */
  readonly qty?: Readonly<Record<number, number>>;
  /** PREVCLOSE overrides by row index (corporate-action days) */
  readonly prev?: Readonly<Record<number, number>>;
  /** open overrides by row index */
  readonly open?: Readonly<Record<number, number>>;
  readonly high?: Readonly<Record<number, number>>;
  readonly low?: Readonly<Record<number, number>>;
};

export function synthEntity(o: SynthOpts): Entity {
  const n = o.closes.length;
  const start = o.start ?? 0;
  const e = {
    id: o.id,
    isins: [o.id],
    symbols: [{ symbol: o.id, from: "x", to: "y" }],
    s: [] as number[],
    open: [] as number[],
    high: [] as number[],
    low: [] as number[],
    close: [] as number[],
    prev: [] as number[],
    value: [] as number[],
    qty: [] as number[],
  };
  for (let i = 0; i < n; i++) {
    const c = o.closes[i]!;
    const p = o.prev?.[i] ?? (i === 0 ? c : o.closes[i - 1]!);
    e.s.push(start + i);
    e.open.push(o.open?.[i] ?? p);
    e.high.push(o.high?.[i] ?? Math.max(c, o.open?.[i] ?? p) * 1.004);
    e.low.push(o.low?.[i] ?? Math.min(c, o.open?.[i] ?? p) * 0.996);
    e.close.push(c);
    e.prev.push(p);
    e.value.push(o.value ?? BIG_VALUE);
    e.qty.push(o.qty?.[i] ?? 1_000_000);
  }
  return e;
}

/** `n` calendar-day session dates from 2018-11-12 (the synthetic calendar has no holidays). */
export function synthDates(n: number): string[] {
  const out: string[] = [];
  const t0 = Date.parse("2018-11-12");
  for (let i = 0; i < n; i++) out.push(new Date(t0 + i * 86_400_000).toISOString().slice(0, 10));
  return out;
}

export function synthPanel(entities: Entity[], sessions: number): Panel {
  return { sessions: synthDates(sessions), entities };
}

/** A smooth path with per-session drift `g` and a deterministic wiggle (so highs and lows differ from closes). */
export function path(n: number, start: number, g: number, wiggle = 0.002, phase = 0): number[] {
  const out: number[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    out.push(p);
    p *= 1 + g + wiggle * Math.sin((i + phase) * 1.7);
  }
  return out;
}

export function worldOf(panel: CleanPanel, reviews: number[]): World {
  return { panel, reviews, regimes: panel.sessions.map(() => "NA" as const) };
}

export { cleanPanel };
