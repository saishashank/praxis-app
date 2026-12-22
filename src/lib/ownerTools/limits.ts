// D-1918: the Owner's own limits against the Owner's own logged trades, and the form of those limits. A limit only ever
// stops the app from SHOWING new parcels; it never says sell, hold or buy. 0 = off, and the app proposes no value.
// Pure: the trades and prices come in as arguments.
import {
  MAX_LIMIT_AMOUNT,
  MAX_LIMIT_BP,
  MAX_OPEN_POSITIONS,
  NO_LIMITS,
  isLimitDate,
  parseOwnerLimits,
  type OwnerLimits,
} from "@/lib/preferences/ownerLimits";
import { priceMultiplier, type Rebase } from "@/lib/data/adjustBars";
import type { LogTrade } from "./tradeLog/match";

export const NO_TRADES_TEXT = "No real trades logged; the brake cannot see anything.";

export type Position = { readonly code: string; readonly qty: bigint; readonly costMicro: bigint };
export type Book = {
  /** How many trades (not voided) were read. */
  readonly trades: number;
  readonly open: readonly Position[];
  /** Sale results, fees included, of sales dated on or after `since` (negative = a loss). */
  readonly realisedMicro: bigint;
};

type Held = { qty: bigint; cost: bigint; last: string };

/** Shares held are re-based by the recorded share actions that went ex after the last trade and on or before `to`. */
function rebase(h: Held, rebases: readonly Rebase[] | undefined, to: string): void {
  for (const r of rebases ?? []) {
    if (r.exDate <= h.last || r.exDate > to) continue;
    const m = priceMultiplier([r], h.last); // 1 / ratio
    h.qty = (h.qty * m.den) / m.num;
  }
}

/**
 * The open positions (average cost, fees included) and the realised result of sales since `since`, from the logged
 * trades. A sale of shares never logged as bought is ignored (there is no cost to compare with).
 */
export function bookOf(
  log: readonly LogTrade[],
  since: string,
  today: string,
  rebases: ReadonlyMap<string, readonly Rebase[]> = new Map(),
): Book {
  const rows = log
    .filter((t) => t.voidReason === null)
    .sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : a.id - b.id));
  const held = new Map<string, Held>();
  let realised = 0n;
  for (const t of rows) {
    const h = held.get(t.code) ?? { qty: 0n, cost: 0n, last: t.d };
    rebase(h, rebases.get(t.code), t.d);
    h.last = t.d;
    if (t.side === "buy") {
      h.qty += t.qty;
      h.cost += t.qty * t.priceMicro + t.feesMicro;
    } else if (h.qty > 0n) {
      const n = t.qty < h.qty ? t.qty : h.qty;
      const costPart = (h.cost * n) / h.qty;
      if (t.d >= since) realised += n * t.priceMicro - t.feesMicro - costPart;
      h.cost -= costPart;
      h.qty -= n;
    }
    held.set(t.code, h);
  }
  const open: Position[] = [];
  for (const [code, h] of held) {
    rebase(h, rebases.get(code), today);
    if (h.qty > 0n) open.push({ code, qty: h.qty, costMicro: h.cost });
  }
  open.sort((a, b) => (a.code < b.code ? -1 : 1));
  return { trades: rows.length, open, realisedMicro: realised };
}

/** The loss so far (0 when in profit): realised since the date plus the open result at the latest closes. */
export function lossMicro(
  book: Book,
  closes: ReadonlyMap<string, bigint>,
): { loss: bigint; unpriced: number } {
  let pnl = book.realisedMicro;
  let unpriced = 0;
  for (const p of book.open) {
    const c = closes.get(p.code);
    if (c === undefined) unpriced += 1;
    else pnl += p.qty * c - p.costMicro;
  }
  return { loss: pnl < 0n ? -pnl : 0n, unpriced };
}

export const atPositionLimit = (book: Book, limits: OwnerLimits): boolean =>
  limits.maxOpenPositions > 0 && book.open.length >= limits.maxOpenPositions;

export const brakeFired = (lossMicroValue: bigint, limits: OwnerLimits): boolean =>
  limits.lossBrakeAmount > 0 && lossMicroValue >= BigInt(limits.lossBrakeAmount) * 1_000_000n; // threshold-ok: micro per unit

// ---- the typed form --------------------------------------------------------------------------------------------

export const LIMIT_FIELDS = {
  maxOpenPositions: "max_open_positions",
  lossBrakeAmount: "loss_brake_amount",
  lossBrakeFrom: "loss_brake_from",
  maxRoundTripBp: "max_round_trip_percent",
  maxAdvBp: "max_adv_percent",
  maxLossAtStop: "max_loss_at_stop",
} as const;

const whole = (t: string, max: number): number | null => {
  if (t === "") return 0;
  if (!/^[0-9]{1,8}$/.test(t)) return null;
  const n = Number(t); // money-float-ok: a whole bounded count or amount
  return n <= max ? n : null;
};

/** "0.25" (percent, at most two decimals) as basis points. */
function percentBp(t: string): number | null {
  if (t === "") return 0;
  const m = /^([0-9]{1,3})(?:\.([0-9]{1,2}))?$/.exec(t);
  if (m === null) return null;
  const bp = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")); // money-float-ok: basis points of a typed percent
  return bp <= MAX_LIMIT_BP ? bp : null;
}

/** The limits of a submitted form, or a plain sentence saying what is wrong. Empty boxes mean "off". */
export function parseLimitsForm(
  get: (name: string) => unknown,
): { ok: true; limits: OwnerLimits } | { ok: false; message: string } {
  const text = (name: string): string | null => {
    const v = get(name);
    return typeof v === "string" ? v.trim().replace(/[,\s]/g, "") : null;
  };
  const raw = Object.fromEntries(
    Object.entries(LIMIT_FIELDS).map(([k, name]) => [k, text(name)]),
  ) as Record<keyof typeof LIMIT_FIELDS, string | null>;
  if (Object.values(raw).some((v) => v === null)) {
    return { ok: false, message: "The form was not sent. Try again." };
  }
  const n = whole(raw.maxOpenPositions!, MAX_OPEN_POSITIONS);
  const amount = whole(raw.lossBrakeAmount!, MAX_LIMIT_AMOUNT);
  const stop = whole(raw.maxLossAtStop!, MAX_LIMIT_AMOUNT);
  const rt = percentBp(raw.maxRoundTripBp!);
  const adv = percentBp(raw.maxAdvBp!);
  const from = raw.lossBrakeFrom!;
  if (n === null)
    return { ok: false, message: `Open positions: a whole number up to ${MAX_OPEN_POSITIONS}.` };
  if (amount === null || stop === null)
    return { ok: false, message: "Amounts: a whole number up to 10,000,000." };
  if (rt === null || adv === null)
    return { ok: false, message: "Percentages: a number up to 100 with at most two decimals." };
  if (!isLimitDate(from)) return { ok: false, message: "The start date is not a valid date." };
  const limits = parseOwnerLimits({
    ...NO_LIMITS,
    maxOpenPositions: n,
    lossBrakeAmount: amount,
    lossBrakeFrom: from,
    maxRoundTripBp: rt,
    maxAdvBp: adv,
    maxLossAtStop: stop,
  });
  return limits === null
    ? { ok: false, message: "Enter a start date for the loss limit." }
    : { ok: true, limits };
}
