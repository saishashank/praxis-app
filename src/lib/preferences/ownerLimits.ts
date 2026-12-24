// D-1918: the Owner's own limits, stored beside `real_capital` (never config keys: there is no default to propose, and
// 0 always means "off"). Pure: the shape, the validator and the reader of the stored value. The app proposes no value.

/** Whole units of the home-market currency (amounts), basis points (percent limits), a count, or a date ("" = none). */
export type OwnerLimits = {
  readonly maxOpenPositions: number;
  readonly lossBrakeAmount: number;
  readonly lossBrakeFrom: string;
  readonly maxRoundTripBp: number;
  readonly maxAdvBp: number;
  readonly maxLossAtStop: number;
};

export const NO_LIMITS: OwnerLimits = Object.freeze({
  maxOpenPositions: 0,
  lossBrakeAmount: 0,
  lossBrakeFrom: "",
  maxRoundTripBp: 0,
  maxAdvBp: 0,
  maxLossAtStop: 0,
});

export const MAX_OPEN_POSITIONS = 200; // threshold-ok: input bound of a typed count
export const MAX_LIMIT_BP = 10_000; // threshold-ok: 100 %
export const MAX_LIMIT_AMOUNT = 10_000_000; // threshold-ok: the bound of real_capital

const int = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;

/** A calendar date in ISO form, or "" for none. */
export function isLimitDate(v: unknown): v is string {
  if (v === "") return true;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === v;
}

/** The limits when the value is a whole, valid set; else null (a partial or unknown key is refused). */
export function parseOwnerLimits(v: unknown): OwnerLimits | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if (Object.keys(r).length !== Object.keys(NO_LIMITS).length) return null;
  const { maxOpenPositions, lossBrakeAmount, lossBrakeFrom } = r;
  const { maxRoundTripBp, maxAdvBp, maxLossAtStop } = r;
  if (!int(maxOpenPositions, MAX_OPEN_POSITIONS)) return null;
  if (!int(lossBrakeAmount, MAX_LIMIT_AMOUNT) || !isLimitDate(lossBrakeFrom)) return null;
  if (lossBrakeAmount > 0 && lossBrakeFrom === "") return null; // a brake needs its start date
  if (!int(maxRoundTripBp, MAX_LIMIT_BP) || !int(maxAdvBp, MAX_LIMIT_BP)) return null;
  if (!int(maxLossAtStop, MAX_LIMIT_AMOUNT)) return null;
  return {
    maxOpenPositions,
    lossBrakeAmount,
    lossBrakeFrom,
    maxRoundTripBp,
    maxAdvBp,
    maxLossAtStop,
  };
}
