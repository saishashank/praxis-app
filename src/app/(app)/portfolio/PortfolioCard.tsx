// D-950 "My portfolio" on Home and the Portfolio page (D-1849: moved off Picks): the three practice portfolios side by side, one
// per risk profile, each with its value, profit or loss, worst fall, holdings and strategy split.
import type { MyPortfolio, MyPortfoliosView } from "@/lib/ui/loaders/pickPortfolio";
import { GainLoss, Money, NotMeasured, SimulatedLabel } from "@/components/ui/Values";
import { currencyFormatFor, formatDay, formatMicro, formatPpm } from "@/lib/view/format";
import { profileLabel } from "../picks/text";
import { StrategyMark } from "./StrategyMark";

const pctText = (ppm: number | null) =>
  ppm === null ? null : formatPpm(ppm, { digits: 1, sign: "always" });

const PROFILE_NOTE: Record<string, string> = {
  conservative: "Largest shares, small risk per stock, more cash when picks are weak.",
  balanced: "The strategies in the ratio their records earn.",
  aggressive: "Smaller companies too, leans harder to the winning strategies.",
};

/**
 * Owner 2026-12-07: the Portfolio page shows each profile's holdings as a table: what is held, when it was
 * bought, how many days ago, what it cost, what it is worth now and the profit or loss so far. A masked
 * viewer gets the stock letter, strategy and percentage only (DAT-124).
 */
export function HoldingsTable({ v }: { v: MyPortfolio }) {
  const masked = v.holdings.every((h) => h.qty === null);
  const th = "px-2 py-1 text-left font-medium whitespace-nowrap";
  const num = "px-2 py-1 text-right whitespace-nowrap tabular-nums";
  return (
    <div className="min-w-0 overflow-x-auto" data-testid={`holdings-table-${v.profile}`}>
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">{`${profileLabel(v.profile)} holdings`}</caption>
        <thead className="text-text-muted">
          <tr className="border-b border-border">
            <th scope="col" className={th}>
              Stock
            </th>
            <th scope="col" className={th}>
              Strategy
            </th>
            {masked ? null : (
              <>
                <th scope="col" className={th}>
                  Bought
                </th>
                <th scope="col" className={`${th} text-right`}>
                  Days held
                </th>
                <th scope="col" className={`${th} text-right`}>
                  Shares
                </th>
                <th scope="col" className={`${th} text-right`}>
                  Cost
                </th>
                <th scope="col" className={`${th} text-right`}>
                  Worth now
                </th>
              </>
            )}
            <th scope="col" className={`${th} text-right`}>
              Today
            </th>
            <th scope="col" className={`${th} text-right`}>
              Profit or loss
            </th>
          </tr>
        </thead>
        <tbody>
          {v.holdings.map((h, i) => (
            <tr key={`${h.stock}-${i}`} className="border-b border-border last:border-b-0">
              <th scope="row" className="px-2 py-1 text-left font-semibold">
                {h.stock}
                {h.company ? (
                  <span className="block text-xs font-normal text-text-muted">{h.company}</span>
                ) : null}
              </th>
              <td className="px-2 py-1 whitespace-nowrap">
                <StrategyMark strategyKey={h.strategyKey} name={h.strategy} />
              </td>
              {masked ? null : (
                <>
                  <td className="px-2 py-1 whitespace-nowrap">
                    {h.entryD ? formatDay(h.entryD) : "—"}
                    {h.entry ? (
                      <span className="block text-xs text-text-muted">
                        at <Money micro={h.entry.micro} currency={h.entry.currency} />
                      </span>
                    ) : null}
                  </td>
                  <td className={num}>{h.daysHeld === null ? "—" : h.daysHeld}</td>
                  <td className={num}>{h.qty ?? "—"}</td>
                  <td className={num}>
                    {h.cost ? <Money micro={h.cost.micro} currency={h.cost.currency} /> : "—"}
                  </td>
                  <td className={num}>
                    {h.worth ? <Money micro={h.worth.micro} currency={h.worth.currency} /> : "—"}
                  </td>
                </>
              )}
              <td className={num} data-testid="holding-today">
                {h.dayChangePpm === null ? (
                  "—"
                ) : (
                  <GainLoss value={h.dayChangePpm}>
                    {h.dayGain
                      ? `${formatMicro(h.dayGain.micro, currencyFormatFor(h.dayGain.currency), { sign: "always" })} (${pctText(h.dayChangePpm)})`
                      : `${pctText(h.dayChangePpm)}`}
                  </GainLoss>
                )}
              </td>
              <td className={num}>
                {h.changePpm === null ? (
                  <NotMeasured />
                ) : (
                  <GainLoss value={h.changePpm}>
                    {h.gain
                      ? `${formatMicro(h.gain.micro, currencyFormatFor(h.gain.currency), { sign: "always" })} (${pctText(h.changePpm)})`
                      : `${pctText(h.changePpm)}`}
                  </GainLoss>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function One({ v, holdingsTable }: { v: MyPortfolio; holdingsTable: boolean }) {
  const id = `portfolio-${v.profile}-h`;
  return (
    <div
      role="group"
      aria-labelledby={id}
      className="flex min-w-0 flex-col gap-1 break-words rounded-md border border-border p-3"
      data-testid={`my-portfolio-${v.profile}`}
    >
      <h3 id={id} className="m-0 text-base font-semibold">
        {profileLabel(v.profile)}
      </h3>
      <p className="m-0 text-xs text-text-muted">{PROFILE_NOTE[v.profile] ?? ""}</p>
      {!v.started ? (
        <p className="m-0 mt-1">
          <NotMeasured>Starts with the first pick.</NotMeasured>
        </p>
      ) : (
        <>
          {v.holdingsCount === 0 ? (
            <p className="m-0 mt-1 text-base" data-testid="portfolio-nothing">
              Nothing invested yet
              {v.total ? (
                <>
                  : all <Money micro={v.total.micro} currency={v.total.currency} /> in cash
                </>
              ) : (
                ": all in cash"
              )}
              , waiting for a good pick.
            </p>
          ) : (
            <div className="mt-1 text-base" data-testid="portfolio-real">
              <p className="m-0">
                Invested{" "}
                {v.invested ? (
                  <Money micro={v.invested.micro} currency={v.invested.currency} />
                ) : null}{" "}
                <span className="text-text-muted">
                  in {v.holdingsCount} {v.holdingsCount === 1 ? "stock" : "stocks"}
                </span>
              </p>
              <p className="m-0">
                Worth now{" "}
                {v.worthNow ? (
                  <Money micro={v.worthNow.micro} currency={v.worthNow.currency} />
                ) : null}{" "}
                {v.investedGainPpm !== null ? (
                  <GainLoss value={v.investedGainPpm}>
                    {v.investedGain
                      ? `${formatMicro(v.investedGain.micro, currencyFormatFor(v.investedGain.currency), { sign: "always" })} (${pctText(v.investedGainPpm)})`
                      : `${pctText(v.investedGainPpm)}`}
                  </GainLoss>
                ) : null}
              </p>
              {v.dayGainPpm !== null ? (
                <p className="m-0" data-testid="portfolio-today">
                  Today{" "}
                  <GainLoss value={v.dayGainPpm}>
                    {v.dayGain
                      ? `${formatMicro(v.dayGain.micro, currencyFormatFor(v.dayGain.currency), { sign: "always" })} (${pctText(v.dayGainPpm)})`
                      : `${pctText(v.dayGainPpm)}`}
                  </GainLoss>
                  {v.dayLabel ? (
                    <span className="text-xs text-text-muted"> · {v.dayLabel}</span>
                  ) : null}
                </p>
              ) : null}
              <p className="m-0">
                Cash not invested{" "}
                {v.cash ? <Money micro={v.cash.micro} currency={v.cash.currency} /> : null}
                {v.cashPpm !== null ? ` (${formatPpm(v.cashPpm, { digits: 0 })} of the total)` : ""}
              </p>
              <p className="m-0 text-xs text-text-muted" data-testid="portfolio-total">
                {v.total ? (
                  <>
                    Total <Money micro={v.total.micro} currency={v.total.currency} />
                    {v.seed ? (
                      <>
                        {" "}
                        of a <Money micro={v.seed.micro} currency={v.seed.currency} /> start
                      </>
                    ) : null}
                  </>
                ) : (
                  "Total"
                )}
                {v.totalSinceStartPpm !== null ? `, ${pctText(v.totalSinceStartPpm)}` : ""}.
              </p>
            </div>
          )}
          {v.liveLabel ? (
            <p className="m-0 text-xs text-text-muted" data-testid="portfolio-live">
              {v.liveLabel}.
              {v.closeValue ? (
                <>
                  {" "}
                  End of day{v.asOfD ? ` ${formatDay(v.asOfD)}` : ""}:{" "}
                  <Money micro={v.closeValue.micro} currency={v.closeValue.currency} />
                  {v.closeSinceStartPpm !== null ? ` (${pctText(v.closeSinceStartPpm)})` : ""}.
                </>
              ) : v.closeSinceStartPpm !== null ? (
                <> End of day: {pctText(v.closeSinceStartPpm)}.</>
              ) : null}
            </p>
          ) : null}
          <p className="m-0 text-text-muted">
            Worst fall from a peak:{" "}
            {v.worstFallPpm !== null && v.worstFallPpm < 0
              ? formatPpm(v.worstFallPpm, { digits: 1 })
              : "none yet"}
            .
          </p>
          {v.split ? (
            <p className="m-0" data-testid="portfolio-split">
              <span className="font-medium">Split:</span> {v.split}
            </p>
          ) : null}
          {v.splitWhy ? <p className="m-0 text-xs text-text-muted">{v.splitWhy}</p> : null}
          {v.holdings.length > 0 && !holdingsTable ? (
            <ul
              className="m-0 mt-1 flex list-none flex-col gap-1 p-0"
              aria-label={`${profileLabel(v.profile)} holdings`}
            >
              {v.holdings.map((h, i) => (
                <li key={`${h.stock}-${i}`} className="min-w-0 break-words">
                  <strong>{h.stock}</strong>
                  {h.company ? <span className="text-text-muted"> · {h.company}</span> : null}{" "}
                  <span className="text-text-muted">({h.strategy})</span>
                  {h.entry ? (
                    <>
                      {" "}
                      bought at <Money micro={h.entry.micro} currency={h.entry.currency} />
                      {h.entryD ? ` on ${formatDay(h.entryD)}` : ""}
                    </>
                  ) : null}
                  {h.now ? (
                    <>
                      , now <Money micro={h.now.micro} currency={h.now.currency} />
                    </>
                  ) : null}{" "}
                  {h.changePpm !== null ? (
                    <GainLoss value={h.changePpm}>{`(${pctText(h.changePpm)})`}</GainLoss>
                  ) : null}
                  {h.qty !== null && h.cost ? (
                    <span className="block text-xs text-text-muted" data-testid="holding-money">
                      {h.qty} {h.qty === 1 ? "share" : "shares"}, cost{" "}
                      <Money micro={h.cost.micro} currency={h.cost.currency} />
                      {h.worth ? (
                        <>
                          , worth now <Money micro={h.worth.micro} currency={h.worth.currency} />
                        </>
                      ) : null}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="m-0 text-text-muted">
            {v.closed === 0
              ? "No holding sold in full yet."
              : `${v.closed} sold, ${v.wins} with a gain (${Math.round((100 * v.wins) / v.closed)}%).`}
          </p>
          {v.trades.length > 0 ? (
            <details className="text-text-muted">
              <summary className="cursor-pointer font-medium">Latest trades</summary>
              <ul className="m-0 mt-1 list-disc pl-5">
                {v.trades.map((t, i) => (
                  <li key={i} className="break-words">
                    {t.d ? `${formatDay(t.d)}: ` : ""}
                    <strong>{t.stock}</strong>
                    {t.company ? ` · ${t.company}` : ""}. {t.words}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </>
      )}
    </div>
  );
}

export function PortfolioCard({
  v,
  headingLevel = 2,
  holdingsTable = false,
}: {
  v: MyPortfoliosView;
  /** The Portfolio page owns the h1; Home keeps the card as a section with an h2. */
  headingLevel?: 1 | 2;
  /** Owner 2026-12-07: the Portfolio page shows holdings as full-width tables below the three summaries; Home keeps the short list. */
  holdingsTable?: boolean;
}) {
  const Heading = headingLevel === 1 ? "h1" : "h2";
  return (
    <section
      aria-labelledby="portfolio-h"
      className="min-w-0 break-words rounded-lg border border-border bg-surface p-4 text-sm"
      data-testid="pick-portfolio"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Heading
          id="portfolio-h"
          className={
            headingLevel === 1
              ? "m-0 text-2xl font-semibold tracking-tight"
              : "m-0 text-lg font-semibold"
          }
        >
          My portfolio
        </Heading>
        {!v.masked ? <SimulatedLabel /> : null}
      </div>
      <p className="m-0 mt-1 text-text-muted">
        Three practice portfolios, one per risk profile
        {v.seed ? (
          <>
            , each started with <Money micro={v.seed.micro} currency={v.seed.currency} />
          </>
        ) : null}
        . Each buys from every strategy&apos;s picks and shares its money by their records.
        {v.masked ? null : <> Started fresh on {formatDay(v.startD)}.</>}
      </p>
      <details className="mt-1 text-text-muted">
        <summary className="cursor-pointer font-medium">How they trade</summary>
        <ul className="m-0 mt-1 list-disc pl-5">
          <li>
            Each strategy gets a share by its finished picks, close to equal while its record is
            short, less when its results swing more, at most {v.strategyMaxPct}% each, a losing
            record counts for less; what that takes off goes to the other strategies.
          </li>
          <li>
            Buys a strategy&apos;s best picks that fit its share, at most {v.stockMaxPct}% in one
            stock.
          </li>
          <li>Skips a buy when the trading fees would be too large a part of it.</li>
          <li>
            Sells at the stop-loss, at the aim, when the time frame ends, when the stock is weak
            with no signal, or when its strategy gives its sell signal.
          </li>
          <li>Trims a strategy only when it drifts well past its share.</li>
          {v.masked ? null : (
            <li>Practice sizes: a real first buy of a share on the ASX needs at least A$500.</li>
          )}
        </ul>
      </details>
      <div className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-3">
        {v.portfolios.map((p) => (
          <One key={p.profile} v={p} holdingsTable={holdingsTable} />
        ))}
      </div>
      {holdingsTable && v.portfolios.some((p) => p.holdings.length > 0) ? (
        <div className="mt-4 flex flex-col gap-3" data-testid="holdings-tables">
          <h2 className="m-0 text-lg font-semibold">What is invested</h2>
          {v.portfolios
            .filter((p) => p.holdings.length > 0)
            .map((p) => (
              <div key={p.profile} className="flex min-w-0 flex-col gap-1">
                <h3 className="m-0 text-base font-semibold">{profileLabel(p.profile)}</h3>
                <HoldingsTable v={p} />
              </div>
            ))}
        </div>
      ) : null}
    </section>
  );
}
