// D-1886 offline report (a REPORT only; nothing live reads it): what did a delisting really cost, per reason,
// against the loss the survivorship haircut assumes (config `survivorship_loss_assumed_pct`, default 50 %,
// read by cortex/survivorship.ts)? Realised delisting return of a code = exit value / reference close − 1:
//   reference close  the close the caller picks as "before the trouble" (e.g. the last close 60 sessions
//                    before the delisting date, or the close at the last active universe snapshot);
//   exit value       `exitValueMicro` when the caller knows the cash paid (a takeover price, a liquidation
//                    distribution; 0 for a wipe-out), else the code's last close.
// A takeover is a cash exit and normally positive; a failure is a loss. The Owner reads the mean of every
// delisting against the assumed loss to see whether the 50 % assumption is right (Shumway 1997 on delisting
// returns; the same logic as CRSP delisting-return replacement). Only codes whose universe snapshots show an
// active status and then a non-active one count as delisted; relistings and code reuse are left out.
// Pure: plain rows in, plain values out. Money is bigint micro; the ratio is a statistic, never a price.
import { median } from "./pickSplits";

const PPM = 1_000_000; // threshold-ok: D-1886 parts per million
const PCT = 100; // threshold-ok: percent

export const DELIST_CLASSES = ["takeover", "failure", "voluntary", "unclassified"] as const;
export type DelistClass = (typeof DELIST_CLASSES)[number];

const EXCLUDED_REASON = /relist|reuse/i; // code reuse and confirmed relistings are not delistings
const TAKEOVER_REASON = /takeover|acqui|scheme|merg|bid|buy.?out|cash/i;
const FAILURE_REASON = /administ|liquidat|receiv|insolv|bankrupt|wound|struck|deregist|suspend/i;
const VOLUNTARY_REASON = /voluntar|request|own.?motion|redemption|consolidat/i;

/** The class of a `delist_reason` text; null when the code is not a real delisting (relisting, code reuse). */
export function classifyDelistReason(reason: string | null): DelistClass | null {
  if (reason === null || reason.trim() === "") return "unclassified";
  if (EXCLUDED_REASON.test(reason)) return null;
  if (TAKEOVER_REASON.test(reason)) return "takeover";
  if (FAILURE_REASON.test(reason)) return "failure";
  if (VOLUNTARY_REASON.test(reason)) return "voluntary";
  return "unclassified";
}

export type SnapshotStatus = {
  readonly code: string;
  readonly asOf: string;
  readonly status: string;
};

export type DelistedInstrument = {
  readonly code: string;
  readonly delistedOn: string | null;
  readonly delistReason: string | null;
  /** The close taken as "before the trouble", money micro; null = unknown (the code is skipped). */
  readonly refCloseMicro: bigint | null;
  /** The last close, money micro; null = unknown. */
  readonly lastCloseMicro: bigint | null;
  /** Cash actually paid out when known (0n for nothing), money micro; wins over the last close. */
  readonly exitValueMicro?: bigint | null;
};

export type ReasonStats = {
  readonly cls: DelistClass;
  readonly n: number;
  /** Mean realised delisting return, ppm (negative = a loss). */
  readonly meanPpm: number;
  readonly medianPpm: number;
  /** Share of codes that lost money. */
  readonly shareLoss: number;
};

export type DelistingReturnReport = {
  /** The assumed loss, percent (config `survivorship_loss_assumed_pct`). */
  readonly assumedLossPct: number;
  readonly delisted: number;
  /** Delisted codes left out: no active-then-inactive snapshot, or no reference or exit price. */
  readonly skipped: number;
  readonly perReason: readonly ReasonStats[];
  /** Mean over every counted delisting, ppm; null when none. */
  readonly allMeanPpm: number | null;
  /** The assumed haircut as a return, ppm (−assumedLossPct / 100 · 1e6). */
  readonly assumedPpm: number;
  /** allMeanPpm − assumedPpm: positive = the assumption is too harsh, negative = too mild. */
  readonly gapPpm: number | null;
  /** Mean loss of the failures alone against the assumption, ppm (same sign convention). */
  readonly failureGapPpm: number | null;
};

/** True when the snapshots show the code active at some date and not active at a later one. */
export function confirmedDelisted(snaps: readonly SnapshotStatus[]): boolean {
  const s = [...snaps].sort((a, b) => (a.asOf < b.asOf ? -1 : a.asOf > b.asOf ? 1 : 0));
  const firstActive = s.findIndex((x) => x.status === "active");
  if (firstActive < 0) return false;
  return s.slice(firstActive + 1).some((x) => x.status !== "active");
}

export function delistingReturn(o: {
  readonly instruments: readonly DelistedInstrument[];
  readonly snapshots: readonly SnapshotStatus[];
  /** The value of `survivorship_loss_assumed_pct`. */
  readonly assumedLossPct: number;
}): DelistingReturnReport {
  const byCode = new Map<string, SnapshotStatus[]>();
  for (const s of o.snapshots) {
    const g = byCode.get(s.code);
    if (g === undefined) byCode.set(s.code, [s]);
    else g.push(s);
  }
  const groups = new Map<DelistClass, number[]>();
  let skipped = 0;
  let delisted = 0;
  for (const ins of o.instruments) {
    if (ins.delistedOn === null) continue;
    const cls = classifyDelistReason(ins.delistReason);
    if (cls === null) continue;
    delisted += 1;
    const exit = ins.exitValueMicro ?? ins.lastCloseMicro;
    if (
      !confirmedDelisted(byCode.get(ins.code) ?? []) ||
      ins.refCloseMicro === null ||
      ins.refCloseMicro <= 0n ||
      exit === null
    ) {
      skipped += 1;
      continue;
    }
    const ret = (Number(exit) / Number(ins.refCloseMicro) - 1) * PPM; // money-float-ok: statistic
    const g = groups.get(cls);
    if (g === undefined) groups.set(cls, [ret]);
    else g.push(ret);
  }
  const perReason: ReasonStats[] = [];
  const all: number[] = [];
  for (const cls of DELIST_CLASSES) {
    const xs = groups.get(cls);
    if (xs === undefined) continue;
    all.push(...xs);
    perReason.push({
      cls,
      n: xs.length,
      meanPpm: xs.reduce((a, b) => a + b, 0) / xs.length,
      medianPpm: median(xs),
      shareLoss: xs.filter((v) => v < 0).length / xs.length,
    });
  }
  const assumedPpm = -(o.assumedLossPct / PCT) * PPM;
  const allMeanPpm = all.length === 0 ? null : all.reduce((a, b) => a + b, 0) / all.length;
  const fail = perReason.find((r) => r.cls === "failure");
  return {
    assumedLossPct: o.assumedLossPct,
    delisted,
    skipped,
    perReason,
    allMeanPpm,
    assumedPpm,
    gapPpm: allMeanPpm === null ? null : allMeanPpm - assumedPpm,
    failureGapPpm: fail === undefined ? null : fail.meanPpm - assumedPpm,
  };
}
