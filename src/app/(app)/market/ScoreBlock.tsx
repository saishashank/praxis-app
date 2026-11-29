// D-1867: the "Praxis score" block of the company page: the score out of 100, the three reasons, the night it is
// for in trading terms and, until the forward check has passed, what it is. No internal run time, no jargon.
import type { ScoreView } from "@/lib/ui/loaders/score";
import { FIG } from "./Figures";

export function ScoreBlock({ view }: { view: ScoreView }) {
  return (
    <section aria-labelledby="score-h" data-testid="praxis-score" className="order-3 min-w-0">
      <h2 id="score-h" className="m-0 mb-2 text-lg font-semibold">
        Praxis score
      </h2>
      <p className="m-0 flex flex-wrap items-baseline gap-2">
        <span className={`${FIG} text-3xl font-semibold`} data-testid="praxis-score-value">
          {view.score}
        </span>
        <span className="text-text-muted">out of 100</span>
        <span className="text-sm text-text-muted">{view.dayText}</span>
      </p>
      {view.drivers.length > 0 ? (
        <ul className="m-0 mt-2 list-disc space-y-1 pl-5 text-sm">
          {view.drivers.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
      ) : null}
      {view.trial.text ? (
        <p data-testid="praxis-score-trial" className="m-0 mt-2 text-sm text-text-muted">
          {view.trial.text}
        </p>
      ) : null}
    </section>
  );
}
