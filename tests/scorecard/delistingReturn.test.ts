// @vitest-environment node
// D-1886: realised delisting return per reason against the assumed survivorship haircut.
import { describe, expect, it } from "vitest";
import {
  classifyDelistReason,
  confirmedDelisted,
  delistingReturn,
  type DelistedInstrument,
  type SnapshotStatus,
} from "@/lib/scorecard/delistingReturn";

const M = 1_000_000n;
const snaps = (code: string, ...statuses: string[]): SnapshotStatus[] =>
  statuses.map((status, i) => ({ code, asOf: `2026-0${i + 1}-01`, status }));

function ins(
  code: string,
  reason: string | null,
  ref: bigint | null,
  last: bigint | null,
  exit?: bigint | null,
): DelistedInstrument {
  return {
    code,
    delistedOn: "2026-06-01",
    delistReason: reason,
    refCloseMicro: ref,
    lastCloseMicro: last,
    exitValueMicro: exit,
  };
}

describe("classifyDelistReason", () => {
  it("classifies reasons and leaves out relistings and code reuse", () => {
    expect(classifyDelistReason("scheme of arrangement")).toBe("takeover");
    expect(classifyDelistReason("takeover by Acme")).toBe("takeover");
    expect(classifyDelistReason("placed in administration")).toBe("failure");
    expect(classifyDelistReason("liquidation")).toBe("failure");
    expect(classifyDelistReason("voluntary delisting at company request")).toBe("voluntary");
    expect(classifyDelistReason("absent_from_listed_companies")).toBe("unclassified");
    expect(classifyDelistReason(null)).toBe("unclassified");
    expect(classifyDelistReason("code_reuse_suspected:OLD")).toBeNull();
    expect(classifyDelistReason("relist_confirmed")).toBeNull();
  });
});

describe("confirmedDelisted", () => {
  it("needs an active snapshot followed by a non-active one", () => {
    expect(confirmedDelisted(snaps("A", "active", "active", "delisted"))).toBe(true);
    expect(confirmedDelisted(snaps("A", "active", "active"))).toBe(false);
    expect(confirmedDelisted(snaps("A", "delisted"))).toBe(false);
    expect(confirmedDelisted([])).toBe(false);
    // order of the input does not matter
    expect(confirmedDelisted([...snaps("A", "active", "delisted")].reverse())).toBe(true);
  });
});

describe("delistingReturn", () => {
  const snapshots = [
    ...snaps("TK", "active", "delisted"),
    ...snaps("FL", "active", "delisted"),
    ...snaps("FL2", "active", "delisted"),
    ...snaps("NOSNAP", "delisted"),
  ];
  const instruments = [
    ins("TK", "takeover", 10n * M, 14n * M), // +40 %
    ins("FL", "administration", 10n * M, 2n * M), // -80 %
    ins("FL2", "liquidation", 10n * M, 5n * M, 0n), // wipe-out: exit value 0 -> -100 %
    ins("NOSNAP", "takeover", 10n * M, 12n * M), // no confirming snapshots: skipped
    ins("TK", null, null, 1n * M), // no reference close: skipped
    { ...ins("LIVE", null, 1n * M, 1n * M), delistedOn: null }, // not delisted: ignored
    ins("REUSE", "code_reuse_suspected:OLD", 1n * M, 1n * M), // not a delisting: ignored
  ];
  it("gives takeovers as positive cash exits, failures as losses, against the assumed loss", () => {
    const r = delistingReturn({ instruments, snapshots, assumedLossPct: 50 });
    expect(r.delisted).toBe(5);
    expect(r.skipped).toBe(2);
    const tk = r.perReason.find((x) => x.cls === "takeover")!;
    const fl = r.perReason.find((x) => x.cls === "failure")!;
    expect(tk.n).toBe(1);
    expect(tk.meanPpm).toBeCloseTo(400_000, 6);
    expect(tk.shareLoss).toBe(0);
    expect(fl.n).toBe(2);
    expect(fl.meanPpm).toBeCloseTo(-900_000, 6);
    expect(fl.shareLoss).toBe(1);
    expect(fl.medianPpm).toBeCloseTo(-900_000, 6);
    expect(r.assumedPpm).toBe(-500_000);
    // all three: (+0.4 - 0.8 - 1.0) / 3
    expect(r.allMeanPpm).toBeCloseTo(-466_666.667, 2);
    expect(r.gapPpm).toBeCloseTo(33_333.333, 2); // slightly kinder than the assumption
    expect(r.failureGapPpm).toBeCloseTo(-400_000, 6); // failures alone are far worse than 50 %
  });
  it("is empty-safe", () => {
    const r = delistingReturn({ instruments: [], snapshots: [], assumedLossPct: 50 });
    expect(r.allMeanPpm).toBeNull();
    expect(r.gapPpm).toBeNull();
    expect(r.failureGapPpm).toBeNull();
    expect(r.perReason).toEqual([]);
  });
});
