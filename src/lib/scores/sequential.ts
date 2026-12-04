// D-1881: probabilistic Sharpe ratio, minimum track record length and a sequential (Wald) boundary. Pure: no clock,
// no randomness. SHADOW ONLY: the boundary can end ONLY the new SL.res trial early, and only for futility; an upper
// crossing is a note ("early PASS candidate") and the fixed 20-night rule still decides a PASS.
// Bailey and Lopez de Prado (2012): with per-period Sharpe SR, skew g3, plain kurtosis g4 over n periods
//   PSR(SR*)    = Phi( (SR - SR*) sqrt(n - 1) / sqrt(1 - g3 SR + (g4 - 1) / 4 SR^2) )
//   MinTRL(SR*) = 1 + (1 - g3 SR + (g4 - 1) / 4 SR^2) (Z_p / (SR - SR*))^2      (infinite when SR <= SR*)
// Wald SPRT on the per-night mean excess return: H0 mean = 0, H1 mean = delta, Gaussian with the variance estimated
// from the data so far; log likelihood ratio after n nights = (delta / s2) * sum(x_i - delta / 2); stop for futility
// at or below ln(beta / (1 - alpha)), early PASS candidate at or above ln((1 - beta) / alpha).
import { normCdf, normInv, seriesStats } from "./deflatedSharpe";

export const SEQ_DELTA = 0.005; // threshold-ok: D-1881 H1 mean excess per night (0.5 %, the trial's cost line)
export const SEQ_ALPHA = 0.05; // threshold-ok: D-1881 type I error
export const SEQ_BETA = 0.2; // threshold-ok: D-1881 type II error
export const SEQ_MIN_NIGHTS = 5; // threshold-ok: D-1881 no verdict before this many nights
export const MIN_TRL_P = 0.95; // threshold-ok: D-1881 confidence of the minimum track record
const FOUR = 4; // threshold-ok: the (kurtosis - 1) / 4 term
const HALF = 0.5; // threshold-ok: delta / 2 in the likelihood ratio

/** The text a futility crossing starts with (the SL.res trial reads it to end the trial). */
export const FUTILE_TEXT = "STOP: futile";
export const EARLY_PASS_TEXT = "early PASS candidate";

function denominator(sr: number, skew: number, kurt: number): number {
  return 1 - skew * sr + ((kurt - 1) / FOUR) * sr ** 2;
}

/** The probabilistic Sharpe ratio: P(true per-period Sharpe > srBenchmark). 0 with fewer than 2 returns or no spread. */
export function psr(returns: readonly number[], srBenchmark = 0): number {
  const s = seriesStats(returns);
  if (s.n < 2 || s.sd <= 0) return 0;
  const den = denominator(s.sharpe, s.skew, s.kurt);
  if (den <= 0) return 0;
  return normCdf(((s.sharpe - srBenchmark) * Math.sqrt(s.n - 1)) / Math.sqrt(den));
}

/**
 * The number of periods needed for the probabilistic Sharpe ratio to reach `p` (default 0.95) against `srBenchmark`.
 * Infinity when the observed Sharpe is not above the benchmark or the series has too few returns or no spread.
 */
export function minTrackRecord(returns: readonly number[], srBenchmark = 0, p = MIN_TRL_P): number {
  const s = seriesStats(returns);
  if (s.n < 2 || s.sd <= 0 || s.sharpe <= srBenchmark) return Infinity;
  const den = denominator(s.sharpe, s.skew, s.kurt);
  if (den <= 0) return Infinity;
  return 1 + den * (normInv(p) / (s.sharpe - srBenchmark)) ** 2;
}

export type SequentialDecision = "continue" | "futile" | "early-pass";

export type SequentialOutcome = {
  readonly decision: SequentialDecision;
  readonly nights: number;
  /** The log likelihood ratio after the nights (0 before the minimum). */
  readonly llr: number;
  readonly lower: number;
  readonly upper: number;
  /** One plain line, e.g. "STOP: futile (7 nights)". */
  readonly text: string;
};

/** The Wald boundary on the per-night excess series (oldest first). Deterministic. */
export function sequentialVerdict(
  excess: readonly number[],
  o: { delta?: number; alpha?: number; beta?: number } = {},
): SequentialOutcome {
  const delta = o.delta ?? SEQ_DELTA;
  const alpha = o.alpha ?? SEQ_ALPHA;
  const beta = o.beta ?? SEQ_BETA;
  const lower = Math.log(beta / (1 - alpha));
  const upper = Math.log((1 - beta) / alpha);
  const n = excess.length;
  const mk = (decision: SequentialDecision, llr: number, text: string): SequentialOutcome => ({
    decision,
    nights: n,
    llr,
    lower,
    upper,
    text,
  });
  if (n < SEQ_MIN_NIGHTS) return mk("continue", 0, `continue (${n} of ${SEQ_MIN_NIGHTS} nights)`);
  const s = seriesStats(excess);
  const variance = s.sd ** 2;
  if (!(variance > 0)) return mk("continue", 0, `continue (${n} nights, no spread yet)`);
  const sum = excess.reduce((a, x) => a + (x - delta * HALF), 0);
  const llr = (delta / variance) * sum;
  if (llr <= lower) return mk("futile", llr, `${FUTILE_TEXT} (${n} nights)`);
  if (llr >= upper) return mk("early-pass", llr, `${EARLY_PASS_TEXT} (${n} nights)`);
  return mk("continue", llr, `continue (${n} nights)`);
}
