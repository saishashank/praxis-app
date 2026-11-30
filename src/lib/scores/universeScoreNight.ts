// D-1867: the nightly step that scores every liquid company. It reuses the bars the shortlist already loaded
// (no second read of price_bar), scores them on the basis of D and stores the night once (append-only).
import type { Client } from "@libsql/client";
import type { CalendarRow } from "@/lib/data/calendar";
import type { LoadedBars } from "@/lib/picks/shortlistLoad";
import { scoreUniverse } from "./universeScore";
import { scoreTrialVerdict } from "./scoreTrial";
import { writeUniverseScores } from "./universeScoreStore";

export type UniverseScoreNight = {
  readonly scored: number;
  /** Left without a score, by reason (fixed codes). */
  readonly left: { readonly short_history: number; readonly price_break: number };
  /** Rows new tonight (0 on a rerun of the same night). */
  readonly written: number;
  /** The forward trial after tonight: "pending 7", "PASS" or "FAIL"; "error" when it could not run (never stops the score). */
  readonly trial: string;
};

export async function runUniverseScoreNight(
  db: Pick<Client, "execute" | "batch">,
  o: {
    market: string;
    d: string;
    loaded: LoadedBars;
    now: string;
    calendar: readonly CalendarRow[];
  },
): Promise<UniverseScoreNight> {
  const r = scoreUniverse({
    d: o.d,
    codes: o.loaded.codes,
    bars: o.loaded.bars,
    broken: o.loaded.left,
  });
  const written = await writeUniverseScores(db, {
    market: o.market,
    d: o.d,
    scores: r.scored,
    now: o.now,
  });
  let trial = "error";
  try {
    const t = await scoreTrialVerdict(db, {
      market: o.market,
      asOfD: o.d,
      calendar: o.calendar,
      now: o.now,
    });
    trial = t.state === "decided" ? t.verdict : `pending ${t.nights}`;
  } catch {
    trial = "error";
  }
  return {
    scored: r.scored.length,
    left: {
      short_history: r.left.filter((x) => x.reason === "short_history").length,
      price_break: r.left.filter((x) => x.reason === "price_break").length,
    },
    written,
    trial,
  };
}
