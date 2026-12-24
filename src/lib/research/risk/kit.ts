// D-1922: the app's own measure code the risk engine runs on. The research folder may not import the picks folder, so
// the runner builds this kit from `dailyVol60` (picks/volSizing) and the SL.v1 selection (picks/shortlist) and passes it
// in (scripts/research/risk/appKit.ts). Nothing here re-implements either.
export type KitBar = {
  readonly d: string;
  readonly openMicro: bigint;
  readonly highMicro: bigint;
  readonly lowMicro: bigint;
  readonly closeMicro: bigint;
  readonly volume: number;
};

export type KitCode = {
  readonly code: string;
  readonly tier: "U1" | "U2";
  readonly bars: readonly KitBar[];
};

export type AppKit = {
  /** Daily standard deviation of the 60 simple returns ending at index i, or null. */
  readonly dailyVol60: (closes: readonly bigint[], i: number) => number | null;
  /** Tonight's SL.v1 survivors at the close of d (trend filters, top-fifth cut, stop), in rank order. */
  readonly survivors: (
    codes: readonly KitCode[],
    d: string,
  ) => readonly { readonly code: string; readonly stopMicro: bigint }[];
};
