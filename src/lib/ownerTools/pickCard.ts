// D-1917 (card) and D-1918 (limits): the view model of the Owner's pick card and of the page-wide gates. Pure. The card
// is TEXT ONLY: no number, score, count or colour scale is stored in it, and nothing here reads a rank score or a
// scenario figure, so checks can never reorder or grade the picks. Every row names its class.
import { formatDay, formatMicro, formatInstant } from "@/lib/view/format";
import type { CurrencyFormat } from "@/lib/market/profileCore.mjs";
import { untradeableReason } from "@/lib/arena/slippage";
import type { TickBand } from "@/lib/money/tick";
import { tickFor } from "@/lib/money/tick";
import { PROFIT_NOT_PROVEN, PROOF_CLASS_LABELS } from "@/lib/proof/evidence";
import type { NightHealthView } from "@/lib/picks/nightHealthTypes";
import type { OwnerLimits } from "@/lib/preferences/ownerLimits";
import type { BrokerHref } from "./brokerLinks";
import { atPositionLimit, brakeFired, NO_TRADES_TEXT, type Book } from "./limits";
import { MIN_STOP_TICKS, pctText, stopTicks, TICK_FLAG_BP } from "./preTrade";
import { formatBp, type Parcel } from "./sizing";

export const CHECKS_HEADING = "Checks  (what was checked, not a forecast)";
export const BUY_HEADING = "If you buy";
export const ENTER_AMOUNT_CARD = "Enter an amount to see a parcel";
export const UNKNOWN_TEXT = "What is not known: whether this pick will make money.";
export const PAPER_RULE_TEXT =
  "The paper portfolio buys at the open only when the open is at or below the limit and above the stop.";
export const FACTS_HEADING = "Facts, not tested as signals";
export const RECORD_LINK_TEXT = "Record of all picks so far ›";
export const NOT_ACTIONABLE_SHARE_CHANGE = "Not actionable: share change today, levels not valid.";
export const NOT_ACTIONABLE_THIN =
  "Not actionable: the parcel would be more than 0.5 % of a normal day's trading (an app tolerance), or the share is thinly traded.";
export const NOT_ACTIONABLE_NO_ADV =
  "Not actionable: the share's usual trading value is not known.";
export const NOT_ACTIONABLE_WITHDRAWN = "Not actionable: the night check withdrew this idea.";
export const HIDDEN_TEXT = "No parcel is shown: see the message at the top.";
export const TOO_SMALL_CARD = "Too small for a parcel";
export const LIQUIDITY_FIT_TEXT =
  "Liquidity fits your parcel (checked on history; today's surviving companies only).";
export const REGIME_TEXT = "In a risk-off market shares have swung more.";
export const paperFeeText = (symbol: string): string =>
  `The paper book trades ${symbol}250 parcels and pays about 0.8 % a round trip in fees; your parcel pays the figure above.`;

export type Mark = "ok" | "flag" | "not_checked";
export type CheckRow = { mark: Mark; text: string; klass: string; note: string | null };
export type Line = { label: string; text: string; klass: string | null; flag: boolean };
export type PickCardView = {
  code: string;
  company: string | null;
  strategy: string;
  heading: string;
  /** Always the first line of the card. */
  profit: string;
  checks: CheckRow[];
  /** The "If you buy" block, or null when there is no parcel (then `noBuy` says why). */
  buy: Line[] | null;
  noBuy: string | null;
  /** Verified-on-history lines and dated facts. */
  verified: Line[];
  facts: string[];
  paperRule: string;
  unknown: string;
  /** Every check ticked, no flag and a parcel: what the "all checks passed" view shows. */
  allPassed: boolean;
  links: BrokerHref[];
  /** The proof status page is on, so the card links to it. */
  statusPage: boolean;
};

export type Banner = { tone: "danger" | "warning" | "info"; title: string; text: string };
export type PageGates = {
  banners: Banner[];
  /** No parcel of any pick is shown. */
  hideParcels: boolean;
  /** The night is not verified: no order line either. */
  hideOrders: boolean;
};

export const brakeBannerText = (limit: string, since: string, at: string): string =>
  `You set a loss limit of ${limit} since ${since}. Your logged trades are at ${at}. New parcels are hidden until you change the limit or the date.`;

export const positionLimitText = (n: number): string =>
  `You are at your limit of ${n} open positions`;

/** The night state in a card heading. */
export function nightLabel(h: NightHealthView | null): string {
  if (h === null || h.state === "failed") return "night not verified";
  if (h.state === "reduced") return "night reduced";
  return h.parityPending ? "night complete, replay check pending" : "night complete";
}

/**
 * The page-wide gates. `healthOn` = the night-state gate is in force (its key, or the pick card which carries G1 and G2);
 * a missing health view is Failed. The harm alarm only when its gate key is on; the Owner's brake and position limit
 * only when a `book` of logged trades is given (they belong to the pick card).
 */
export function pageGates(a: {
  d: string | null;
  now: Date;
  health: NightHealthView | null;
  healthOn: boolean;
  /** The harm alarm's text when it has fired and its gate key is on, else null. */
  harmText: string | null;
  owner: { limits: OwnerLimits; book: Book; lossMicro: bigint; unpriced: number } | null;
  fmt: CurrencyFormat;
}): PageGates {
  const out: PageGates = { banners: [], hideParcels: false, hideOrders: false };
  const night = (text: string) => {
    out.banners.push({ tone: "danger", title: "Tonight's picks", text });
    out.hideOrders = true;
    out.hideParcels = true;
  };
  if (a.healthOn) {
    const h = a.health;
    if (h === null) {
      night(
        "Tonight's picks are not verified: the night check is not available. No parcels are shown.",
      );
    } else {
      if (h.state === "failed") {
        const ref =
          h.lastCompleteD === null
            ? ""
            : ` Last complete night, ${formatDay(h.lastCompleteD, a.now)}, for reference.`;
        night(
          `Tonight's picks are not verified: ${h.reasons.join("; ")}. No parcels are shown.${ref}`,
        );
      } else if (h.state === "reduced") {
        out.banners.push({
          tone: "warning",
          title: "Reduced night",
          text: `Night: ${h.reasons.join("; ")}.`,
        });
      }
      if (a.d !== null && a.d !== h.d) {
        night(
          `These picks are from ${formatDay(a.d, a.now)}, not the latest closed session (${formatDay(h.d, a.now)}). No parcels are shown.`,
        );
      }
    }
  }
  if (a.harmText !== null) {
    out.banners.push({
      tone: "danger",
      title: "Harm alarm",
      text: a.harmText,
    });
    out.hideParcels = true;
  }
  const o = a.owner;
  if (o === null) return out;
  const { limits, book } = o;
  if ((limits.lossBrakeAmount > 0 || limits.maxOpenPositions > 0) && book.trades === 0) {
    out.banners.push({ tone: "info", title: "Your limits", text: NO_TRADES_TEXT });
  }
  if (brakeFired(o.lossMicro, limits)) {
    out.banners.push({
      tone: "warning",
      title: "Your loss limit",
      text: brakeBannerText(
        formatMicro(BigInt(limits.lossBrakeAmount) * 1_000_000n, a.fmt), // threshold-ok: micro per unit
        formatDay(limits.lossBrakeFrom, a.now),
        formatMicro(-o.lossMicro, a.fmt),
      ),
    });
    out.hideParcels = true;
  }
  if (atPositionLimit(book, limits)) {
    out.banners.push({
      tone: "warning",
      title: "Your position limit",
      text: positionLimitText(limits.maxOpenPositions),
    });
    out.hideParcels = true;
  }
  if (limits.lossBrakeAmount > 0 && o.unpriced > 0) {
    out.banners.push({
      tone: "info",
      title: "Your loss limit",
      text: "Some logged positions have no stored price, so the loss so far may be understated.",
    });
  }
  return out;
}

export type CardInput = {
  code: string;
  company: string | null;
  strategy: string;
  rank: number;
  of: number;
  now: Date;
  health: NightHealthView | null;
  createdAt: string;
  /** Null when the session calendar cannot say. */
  publishedBeforeOpen: boolean | null;
  limitMicro: bigint;
  /** The stop on the price grid. */
  stopMicro: bigint;
  tickTable: readonly TickBand[];
  tier: "U1" | "U2" | "U3";
  /** G3: a split, consolidation or bonus issue between the night and the next open. */
  shareChange: boolean;
  withdrawn: boolean;
  /** The night's universe list says whether the share was halted. */
  haltKnown: boolean;
  /** The night's usual daily traded value, micro; null when the night's universe list has none. */
  advMicro: bigint | null;
  parcel: Parcel;
  /** Buy and sell fees of the parcel at its value, micro. */
  feesMicro: bigint;
  limits: OwnerLimits;
  /** Null when no holdings were ever uploaded. */
  held: boolean | null;
  exDividend: string | null;
  raiseFlagged: boolean;
  short: { ppm: number; asOf: string } | null;
  swing: number | null;
  moveInTen: number | null;
  liquidityFit: boolean;
  /** A page-wide gate hides the parcel (and, for an unverified night, the order line). */
  hideParcel: boolean;
  fmt: CurrencyFormat;
  /** The paper book's fee sentence (home market only). */
  paperFeeNote: boolean;
  links: BrokerHref[];
  statusPage: boolean;
};

const C = PROOF_CLASS_LABELS;
const line = (label: string, text: string, klass: string | null = null, flag = false): Line => ({
  label,
  text,
  klass,
  flag,
});

const anyLimit = (l: OwnerLimits): boolean =>
  l.maxRoundTripBp > 0 ||
  l.maxAdvBp > 0 ||
  l.maxLossAtStop > 0 ||
  l.maxOpenPositions > 0 ||
  l.lossBrakeAmount > 0;

/** The "If you buy" lines of an actionable parcel. */
function buyLines(c: CardInput, p: Extract<Parcel, { kind: "ok" }>): Line[] {
  const money = (m: bigint) => formatMicro(m, c.fmt);
  const tick = tickFor(c.limitMicro, c.tickTable);
  const ticks = stopTicks(c.limitMicro, c.stopMicro, c.tickTable);
  const bigTick = tick * 10_000n > c.limitMicro * TICK_FLAG_BP; // threshold-ok: basis points per whole
  const fewTicks = ticks < MIN_STOP_TICKS;
  const feeHigh =
    c.limits.maxRoundTripBp > 0 &&
    c.feesMicro * 10_000n > p.valueMicro * BigInt(c.limits.maxRoundTripBp); // threshold-ok: basis points per whole
  const advHigh =
    c.limits.maxAdvBp > 0 &&
    c.advMicro !== null &&
    p.valueMicro * 10_000n > c.advMicro * BigInt(c.limits.maxAdvBp); // threshold-ok: basis points per whole
  const lossHigh =
    c.limits.maxLossAtStop > 0 && p.riskMicro > BigInt(c.limits.maxLossAtStop) * 1_000_000n; // threshold-ok: micro per unit
  const out: Line[] = [
    line("Buy limit", money(c.limitMicro)),
    line("Parcel", `${p.shares.toString()} shares = ${money(p.valueMicro)}`),
    line(
      "Fees, buy + sell",
      `${money(c.feesMicro)} (${pctText(c.feesMicro, p.valueMicro, 2)} %)${feeHigh ? ", above your limit" : ""}`,
      C.certain,
      feeHigh,
    ),
    line(
      "One tick",
      `${pctText(tick, c.limitMicro, 2)} % of price${bigTick ? ", more than 0.5 %" : ""}`,
      C.certain,
      bigTick,
    ),
    line(
      "Liquidity",
      `parcel is ${pctText(p.valueMicro, c.advMicro ?? 0n, 3)} % of a normal day's trading${advHigh ? ", above your limit" : ""}`,
      C.certain,
      advHigh,
    ),
    line(
      "Stop",
      `${money(c.stopMicro)} (${ticks.toString()} ${ticks === 1n ? "tick" : "ticks"} below the limit)${fewTicks ? ", very few ticks" : ""}`,
      C.certain,
      fewTicks,
    ),
    line(
      "Loss at the stop",
      `${money(p.riskMicro)} incl. fees (${formatBp(p.riskBp)} of your amount)${lossHigh ? ", above your limit" : ""}. A gap through the stop loses more.`,
      C.certain,
      lossHigh,
    ),
  ];
  if (c.paperFeeNote) out.push(line("Paper book", paperFeeText(c.fmt.symbol)));
  return out;
}

export function buildCard(c: CardInput): PickCardView {
  const thin =
    c.advMicro !== null && c.parcel.kind === "ok"
      ? untradeableReason({
          tradeValueMicro: c.parcel.valueMicro,
          advMicro: c.advMicro,
          tier: c.tier,
        })
      : null;
  let noBuy: string | null = null;
  if (c.withdrawn) noBuy = NOT_ACTIONABLE_WITHDRAWN;
  else if (c.shareChange) noBuy = NOT_ACTIONABLE_SHARE_CHANGE;
  else if (c.hideParcel) noBuy = HIDDEN_TEXT;
  else if (c.parcel.kind === "no_amount") noBuy = ENTER_AMOUNT_CARD;
  else if (c.advMicro === null) noBuy = NOT_ACTIONABLE_NO_ADV;
  else if (c.parcel.kind === "too_small") noBuy = TOO_SMALL_CARD;
  else if (thin !== null) noBuy = NOT_ACTIONABLE_THIN;
  const buy = noBuy === null && c.parcel.kind === "ok" ? buyLines(c, c.parcel) : null;

  const limitFlag = buy?.some((l) => l.flag && l.text.includes("above your limit")) ?? false;
  const fits: Mark =
    !anyLimit(c.limits) || buy === null ? "not_checked" : limitFlag ? "flag" : "ok";
  const made: Mark =
    c.publishedBeforeOpen === null ? "not_checked" : c.publishedBeforeOpen ? "ok" : "flag";
  // a pick with a data fault never reaches a card; on an unverified night the tick itself is not earned
  const nightOk = c.health !== null && c.health.state !== "failed";
  const checks: CheckRow[] = [
    {
      mark: made,
      text: "Made by the stated rule, before the open",
      klass: C.certain,
      note: made === "flag" ? "published after the next open" : null,
    },
    {
      mark: nightOk ? "ok" : "not_checked",
      text: "Price data complete, no unexplained jumps",
      klass: C.certain,
      note: nightOk ? null : "the night is not verified",
    },
    {
      mark: c.shareChange ? "flag" : nightOk && c.haltKnown ? "ok" : "not_checked",
      text: "No halt, no share change before the open",
      klass: C.certain,
      note: c.shareChange
        ? "a share change goes ex before the next open"
        : !nightOk
          ? "the night is not verified"
          : c.haltKnown
            ? null
            : "no halt information for this share tonight",
    },
    {
      mark: fits,
      text: "Fits your limits",
      klass: C.settings,
      note: !anyLimit(c.limits) ? "no limits set" : null,
    },
  ];

  const verified: Line[] = [];
  // no verified line for a pick whose levels are not valid
  if (!c.withdrawn && !c.shareChange) {
    if (c.swing !== null) {
      verified.push(
        line(
          "Usual swing",
          `± ${c.swing} % in 20 sessions. 2 times in 10 the move was bigger. This is not a loss limit. Direction not predicted.`,
          C.verified,
        ),
      );
    }
    if (c.moveInTen !== null) {
      verified.push(
        line(
          "Stop distance",
          `A move as large as your stop distance, up or down, happened in about ${c.moveInTen} of 10 such cases within 20 sessions.`,
          C.verified,
        ),
      );
    }
    if (c.liquidityFit && buy !== null) {
      verified.push(line("Liquidity fit", LIQUIDITY_FIT_TEXT, C.verified));
    }
  }

  const facts: string[] = [];
  if (c.held === true) facts.push("You already hold this share.");
  else if (c.held === null) facts.push("Already held: not checked (no holdings uploaded).");
  if (c.exDividend !== null) {
    facts.push(
      `Expected ex-dividend about ${formatDay(c.exDividend, c.now)}. A broker stop does not allow for the dividend, as the paper stop does.`,
    );
  }
  if (c.raiseFlagged) facts.push("Capital raising announced in the last 5 sessions.");
  if (c.short !== null) {
    facts.push(
      `Short position ${pctText(BigInt(c.short.ppm), 1_000_000n, 1)} % (ASIC, ${formatDay(c.short.asOf, c.now)}).`, // threshold-ok: ppm of one
    );
  }

  const flagged = c.held === true || (buy?.some((l) => l.flag) ?? false) || c.exDividend !== null;
  return {
    code: c.code,
    company: c.company,
    strategy: c.strategy,
    heading: `idea ${c.rank} of ${c.of} · published ${formatInstant(c.createdAt, c.now)} · ${nightLabel(c.health)}`,
    profit: PROFIT_NOT_PROVEN,
    checks,
    buy,
    noBuy,
    verified,
    facts,
    paperRule: PAPER_RULE_TEXT,
    unknown: UNKNOWN_TEXT,
    allPassed: buy !== null && !flagged && checks.every((x) => x.mark === "ok"),
    links: c.hideParcel || c.withdrawn || c.shareChange ? [] : c.links,
    statusPage: c.statusPage,
  };
}
