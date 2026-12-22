// D-1923: the app's own per-code model cost, joined to the E1 engine. It lives outside src/lib/research because the
// research boundary forbids the picks folder there; a named exception in the picks isolation test. Offline research only.
import { costProfileByCode } from "../../../src/lib/arena/costs";
import { tierRoundTripPpm } from "../../../src/lib/picks/netCost";
import { profileCostFn, roundTripCostPpm } from "../../../src/lib/research/costs";
import type { CostKit } from "../../../src/lib/research/e1/kit";
import { main as e1Main, type Io } from "../../../src/lib/research/e1/cli";

const PARCEL_MICRO = 2_000_000_000n; // threshold-ok: design 3.9, A$2,000
const PROFILE = "P6"; // the Owner's broker profile (design acceptance 15)

export const appKit: CostKit = {
  roundTripPpm: (i) =>
    tierRoundTripPpm({
      profile: costProfileByCode(PROFILE),
      tier: i.tier,
      advMicro: i.advMicro,
      parcelMicro: PARCEL_MICRO,
      priceMicro: i.priceMicro,
    }),
  feePpm: (i) =>
    Number(
      roundTripCostPpm({
        code: i.code,
        priceMicro: i.priceMicro,
        parcelMicro: PARCEL_MICRO,
        cost: profileCostFn(PROFILE),
      }),
    ),
};

export const main = (argv: readonly string[], io?: Io): Promise<number> =>
  e1Main(argv, { kit: appKit }, io);
