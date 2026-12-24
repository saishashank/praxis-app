// D-1920: the cost section of the trade log: fee arithmetic, the auction match on the Owner's own buys and the spread on
// quoted fills. Display only; nothing here changes a book, an idea or an alert.
import { Banner } from "@/components/ui/States";
import {
  C2_MIN_FILLS,
  COST_ALARM_TEXT,
  CURRENCY_SIGN,
  feeTable,
  PAPER_PARCEL_SENTENCE,
  type CostReport as Model,
  type SpreadGroup,
} from "@/lib/ownerTools/tradeLog/costReport";

const PERCENT = 100; // threshold-ok: percent base
const MICRO = 1_000_000; // threshold-ok: micro per dollar
const pct = (fraction: number): string => `${(fraction * PERCENT).toFixed(2)} %`;
const dollars = (micro: bigint): string => {
  const v = Number(micro) / MICRO; // money-float-ok: display of a parcel or fee
  return `${CURRENCY_SIGN}${v.toLocaleString("en-AU", { minimumFractionDigits: v % 1 === 0 ? 0 : 2 })}`;
};

function range(g: SpreadGroup): string {
  if (g.halfSpread === null) return "no quoted fill";
  const bounds =
    g.lower === null || g.upper === null ? "" : ` (${pct(g.lower)} to ${pct(g.upper)})`;
  return `${pct(g.halfSpread)} a side${bounds}, from ${g.n} fill${g.n === 1 ? "" : "s"}`;
}

export function FeeTable() {
  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Fees by parcel">
      <table className="w-full text-left text-sm" data-testid="fee-table">
        <caption className="sr-only">Calculated brokerage by parcel size</caption>
        <thead>
          <tr>
            <th scope="col" className="py-1 pr-3">
              Parcel
            </th>
            <th scope="col" className="py-1 pr-3">
              Fee a side
            </th>
            <th scope="col" className="py-1">
              Buy and sell
            </th>
          </tr>
        </thead>
        <tbody>
          {feeTable().map((l) => (
            <tr key={l.parcelMicro.toString()}>
              <th scope="row" className="py-1 pr-3 font-medium">
                {dollars(l.parcelMicro)}
              </th>
              <td className="py-1 pr-3">{dollars(l.feeSideMicro)}</td>
              <td className="py-1">{`${l.roundTripPct.toFixed(2)} %`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CostReportSection({ model }: { model: Model | null }) {
  return (
    <section aria-labelledby="cost-h" className="flex flex-col gap-2" data-testid="cost-section">
      <h2 id="cost-h" className="m-0 text-lg font-semibold">
        Cost of your trades
      </h2>
      <FeeTable />
      <p className="m-0 text-xs text-text-muted">{PAPER_PARCEL_SENTENCE}</p>
      {model === null ? (
        <p className="m-0 text-sm">Your fills could not be checked. Try again later.</p>
      ) : (
        <>
          {model.spread.alarm ? (
            <Banner tone="warning" title="Cost alarm">
              {COST_ALARM_TEXT}
            </Banner>
          ) : null}
          <p className="m-0 text-sm" data-testid="cost-fees">
            Fees typed against the calculated fee: {model.feeCheck.matched} of {model.feeCheck.n}{" "}
            match to the cent.
          </p>
          <p className="m-0 text-sm" data-testid="cost-match">
            {model.match.text}
            {model.match.state === "waiting" ? ` ${model.match.n} tagged buys so far.` : ""}
          </p>
          <div className="text-sm" data-testid="cost-spread">
            {model.spread.verdictReady ? (
              <>
                <p className="m-0">Spread on your quoted fills: {range(model.spread.all)}.</p>
                {model.spread.roundTrip !== null ? (
                  <p className="m-0">
                    Round trip {pct(model.spread.roundTrip.mean)} (
                    {pct(model.spread.roundTrip.lower)} to {pct(model.spread.roundTrip.upper)}); if
                    it were twice as wide, {pct(model.spread.roundTrip.stress)}.
                  </p>
                ) : null}
                <p className="m-0">Buys: {range(model.spread.buys)}.</p>
                <p className="m-0">Sells: {range(model.spread.sells)}.</p>
                {model.spread.tiers.map((t) => (
                  <p key={t.tier} className="m-0">
                    Size group {t.tier}: {range(t)}.
                  </p>
                ))}
              </>
            ) : (
              <p className="m-0">
                Spread: not yet measured ({model.spread.all.n} of {C2_MIN_FILLS} quoted fills).
              </p>
            )}
          </div>
        </>
      )}
      <p className="m-0 text-xs text-text-muted">
        To record how an order was placed, add tags to its note: #open (a limit entered before the
        open), #mkt, #lim, bid=… and ask=… as you saw them when you ordered, and t=10:00.
      </p>
    </section>
  );
}
