// D-1912 Stage A: the A-D1-02 score on a cleaned IN panel. THIS MODULE MAY ONLY BE LOADED BY THE GATED LOOK COMMAND
// (`cli.ts` imports it dynamically after the prereg, its hash, the source hashes and the one-look flag have all been
// checked). Stage 0 never imports it and never calls it on IN data; its tests use synthetic series only.
import { highProximityOf } from "@/lib/cortex/angles/d1";
import { rowAt } from "./clean";
import type { ScoreFn, World } from "./engine";

/** D-1908: A-D1-02 look-back in sessions (young_floor 0: a share too young is not scored). */
export const A_D1_02_LOOKBACK = 250; // threshold-ok: D-1908 lookback
const MICRO = 1_000_000; // threshold-ok: micro units per rupee

/** A-D1-02 (52-week-high proximity, `highProximityOf`) on the adjusted closes ending at the review session. */
export function aD102Score(world: World): ScoreFn {
  return (t, ents) =>
    ents.map((e) => {
      const ent = world.panel.entities[e]!;
      const r = rowAt(ent, t);
      if (r < 0 || r - ent.segStart[r]! + 1 < A_D1_02_LOOKBACK) return NaN;
      const closes: bigint[] = [];
      for (let i = r - A_D1_02_LOOKBACK + 1; i <= r; i++)
        closes.push(BigInt(Math.round(ent.c[i]! * MICRO)));
      return highProximityOf(closes, A_D1_02_LOOKBACK, 0) ?? NaN;
    });
}
