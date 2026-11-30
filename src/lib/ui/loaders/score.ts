// D-1867: the Praxis score on screen. Reads only: the stored night's score of a company (universe_score) and the
// state of the pre-registered forward trial (one stored verdict or one stored progress row, never a computation).
// Trading terms only: the night the score is for ("End of day, Fri 27 Nov"), never an internal run time.
import { SCORE_TRIAL_NIGHTS, readScoreProgress, readScoreVerdict } from "@/lib/scores/scoreTrial";
import { readLatestScore, readLatestScores } from "@/lib/scores/universeScoreStore";
import { formatDay } from "@/lib/view/format";
import type { Db } from "./shell";

export type ScoreStatus = "unproven" | "pass" | "fail";
export type ScoreTrialView = { status: ScoreStatus; nights: number; text: string | null };
export type ScoreView = {
  score: number;
  /** "End of day, Fri 27 Nov". */
  dayText: string;
  drivers: string[];
  trial: ScoreTrialView;
};

/** The sentence under the score (null once the trial passed: the score then stands on its own). */
export function scoreTrialText(status: ScoreStatus, nights: number): string | null {
  if (status === "pass") return null;
  if (status === "fail")
    return "The score did not beat random picks in its first test; shown for information only";
  return `Unproven: the score is being checked against random picks (${nights} of ${SCORE_TRIAL_NIGHTS} nights so far)`;
}

/** The trial's state from the stored verdict or the stored count of counted nights. */
export async function loadScoreTrial(db: Db, market: string): Promise<ScoreTrialView> {
  const v = await readScoreVerdict(db, market);
  if (v !== null) {
    const status: ScoreStatus = v.verdict === "PASS" ? "pass" : "fail";
    return { status, nights: v.nights, text: scoreTrialText(status, v.nights) };
  }
  const nights = await readScoreProgress(db, market);
  return { status: "unproven", nights, text: scoreTrialText("unproven", nights) };
}

/** The company page block: the latest stored score of `code`, or null when it has none. */
export async function loadScoreView(
  db: Db,
  o: { market: string; code: string },
): Promise<ScoreView | null> {
  const s = await readLatestScore(db, o);
  if (s === null) return null;
  return {
    score: s.score,
    dayText: `End of day, ${formatDay(s.d)}`,
    drivers: [...s.drivers],
    trial: await loadScoreTrial(db, o.market),
  };
}

/** The market list column: the latest night's score of each listed code (one bounded read) and the trial's state. */
export async function loadScoreColumn(
  db: Db,
  o: { market: string; codes: readonly string[] },
): Promise<{ scores: Map<string, number>; status: ScoreStatus }> {
  const m = await readLatestScores(db, o);
  const scores = new Map([...m].map(([code, s]) => [code, s.score]));
  if (scores.size === 0) return { scores, status: "unproven" };
  return { scores, status: (await loadScoreTrial(db, o.market)).status };
}
