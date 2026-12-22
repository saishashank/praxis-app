// D-1922: the app's own measure code for the risk look, joined to the research engine. It lives outside src/lib/research
// because the research boundary forbids the picks folder there; this file is the one named exception in the picks
// isolation test. Offline research only: nothing here ranks, sizes or decides anything.
import { dailyVol60 } from "../../../src/lib/picks/volSizing";
import { shortlistReplayKit, type ShortlistCode } from "../../../src/lib/picks/shortlist";
import type { AppKit } from "../../../src/lib/research/risk/kit";
import { main as riskMain, type Io } from "../../../src/lib/research/risk/cli";

export const appKit: AppKit = {
  dailyVol60,
  // SL.v1 as the night runs it: every survivor, in its order (trend filters, top-fifth cut, stop)
  survivors: (codes, d) =>
    shortlistReplayKit(codes as readonly ShortlistCode[])
      .select(d, Number.POSITIVE_INFINITY)
      .map((x) => ({ code: x.s.code, stopMicro: x.stopMicro })),
};

export const main = (argv: readonly string[], io?: Io): Promise<number> =>
  riskMain(argv, { kit: appKit }, io);
