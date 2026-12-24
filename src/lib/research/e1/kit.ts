// D-1923: the app's own per-code model cost, handed in by scripts/research/e1/appKit.ts (research may not import the
// picks folder, where tierRoundTripPpm lives). Nothing here re-implements it.
export type CostKit = {
  /** Model round trip in parts per million of a A$2,000 parcel (fees, spread, impact). */
  readonly roundTripPpm: (i: {
    readonly tier: "U1" | "U2";
    readonly advMicro: bigint;
    readonly priceMicro: bigint;
    readonly code: string;
  }) => number;
  /** The fees alone, both sides, ppm. */
  readonly feePpm: (i: { readonly priceMicro: bigint; readonly code: string }) => number;
};
