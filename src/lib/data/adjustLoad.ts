// D-1863: the database side of the adjusted-bar readers (pure part: ./adjustBars.ts). One bounded read of
// the confirmed share re-bases of a market in a date range (the live `loadConfirmedActions`, as-of
// `known_at`, GL-02), cut to what a decision on D may use; and the mover helper that puts a session's
// raw close pair on the adjusted basis and leaves out a code with an unexplained price break.
// Reads: one corporate_action range read (two statements) and, only for the few codes whose raw move was
// 2x or more, their last 45 calendar days of bars in batches of 200 (no OFFSET). price_bar is never written.
import type { Client } from "@libsql/client";
import { loadConfirmedActions } from "@/lib/arena/corpActionWriter";
import { addDays } from "@/lib/data/calendar";
import { decisionCutoffUtc } from "@/lib/agents/decisionView";
import { getConfig } from "@/lib/config/store";
import { staticProfile } from "@/lib/market/staticProfile.mjs";
import {
  BREAK_RATIO,
  priceMultiplier,
  rebasesByCode,
  unexplainedBreaks,
  type BreakBar,
  type Rebase,
} from "./adjustBars";

type Db = Pick<Client, "execute">;

const CHUNK = 200; // threshold-ok: codes per batched read
const BREAK_LOOKBACK_DAYS = 45; // threshold-ok: D-1863 calendar days of bars for the volume medians (20 sessions)

/** A review or learning list is not a decision: the actions known by the end of session d count. */
export const eveningCutoff = (d: string): string => `${addDays(d, 1)}T00:00:00.000Z`;

/** The decision cut-off instant of session d (config `decision_cutoff`, else the market profile). */
export async function decisionCutoffOf(db: Db, market: string, d: string): Promise<string> {
  const hm = await getConfig(db as Client, "decision_cutoff").catch(() => undefined);
  const p = staticProfile(market);
  return decisionCutoffUtc(
    d,
    typeof hm === "string" ? hm : p.decisionCutoff!,
    p.decisionCutoffZone!,
  );
}

/**
 * The confirmed share re-bases per code with ex-date in (fromD, d] known by `cutoffIso` (DAT-126 and
 * GL-02); one range-bounded read, shared by every adjusted reader of the run.
 */
export async function loadRebases(
  db: Db,
  o: { market: string; d: string; fromD: string; cutoffIso: string },
): Promise<Map<string, Rebase[]>> {
  const records = await loadConfirmedActions(db, o.market, o.d, o.fromD);
  return rebasesByCode(records, o.d, o.cutoffIso);
}

export type MovePair = { readonly code: string; readonly c: number; readonly pc: number };

/**
 * The close pairs of session d on the basis of d: the previous close is divided by the re-bases whose
 * ex-date is d (an action with ex-date d adjusts d-1); the close of d stays raw. A code whose raw move
 * is 2x or more is then checked for an unexplained break ON d; those codes come back in `left` and
 * are not in `pairs` (D-1863, reason `price_break`).
 */
export async function adjustedMoves(
  db: Db,
  o: {
    market: string;
    d: string;
    pairs: readonly MovePair[];
    rebases: ReadonlyMap<string, readonly Rebase[]>;
    prev: string;
  },
): Promise<{ pairs: MovePair[]; left: string[] }> {
  const adj = o.pairs.map((p) => {
    const m = priceMultiplier(o.rebases.get(p.code) ?? [], o.prev);
    // money-float-ok: a close ratio for a ranking, never money
    return m.num === m.den
      ? p
      : { code: p.code, c: p.c, pc: (p.pc * Number(m.num)) / Number(m.den) };
  });
  const suspect = adj
    .filter(
      (p) => p.pc > 0 && p.c > 0 && (p.c / p.pc >= BREAK_RATIO || p.c / p.pc <= 1 / BREAK_RATIO),
    )
    .map((p) => p.code);
  if (suspect.length === 0) return { pairs: adj, left: [] };
  const bars = await loadBreakBars(db, o.market, suspect, o.d);
  const left = suspect.filter((code) =>
    unexplainedBreaks(bars.get(code) ?? [], o.rebases.get(code)).includes(o.d),
  );
  const out = new Set(left);
  return { pairs: adj.filter((p) => !out.has(p.code)), left: left.sort() };
}

async function loadBreakBars(
  db: Db,
  market: string,
  codes: readonly string[],
  d: string,
): Promise<Map<string, BreakBar[]>> {
  const out = new Map<string, BreakBar[]>();
  for (let i = 0; i < codes.length; i += CHUNK) {
    const part = codes.slice(i, i + CHUNK);
    const r = await db.execute({
      sql: `SELECT code, d, c, volume FROM price_bar
            WHERE market = ? AND code IN (${part.map(() => "?").join(", ")}) AND d >= ? AND d <= ?
            ORDER BY code, d`,
      args: [market, ...part, addDays(d, -BREAK_LOOKBACK_DAYS), d],
    });
    for (const x of r.rows) {
      const k = String(x.code);
      const list = out.get(k) ?? [];
      list.push({ d: String(x.d), c: Number(x.c), v: Number(x.volume) }); // money-float-ok: price and volume for ratios only
      out.set(k, list);
    }
  }
  return out;
}
