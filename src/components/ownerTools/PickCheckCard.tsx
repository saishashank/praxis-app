// D-1917: one pick card on the Owner's recommendations (design 4.2), phone layout first. It only prints the text view
// model: no score, count, colour scale or sort by checks. A row is a tick, a flag or "not checked" with the fact beside it.
import Link from "next/link";
import { BrokerLinks } from "@/components/ownerTools/BrokerLinks";
import {
  BUY_HEADING,
  CHECKS_HEADING,
  FACTS_HEADING,
  RECORD_LINK_TEXT,
  type Line,
  type Mark,
  type PickCardView,
} from "@/lib/ownerTools/pickCard";

const MARKS: Readonly<Record<Mark, string>> = {
  ok: "✓",
  flag: "Flag:",
  not_checked: "Not checked:",
};

function Rows({ lines }: { lines: readonly Line[] }) {
  return (
    <dl className="m-0 flex flex-col gap-1">
      {lines.map((l) => (
        <div key={l.label} className="min-w-0">
          <dt className="inline font-medium">
            {l.flag ? "Flag: " : ""}
            {l.label}
          </dt>{" "}
          <dd className="m-0 inline">
            {l.text}
            {l.klass ? <span className="ml-2 text-xs text-text-muted">{l.klass}</span> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function PickCheckCard({ card }: { card: PickCardView }) {
  return (
    <li
      data-testid="pick-card"
      className="flex min-w-0 flex-col gap-2 break-words rounded-md border border-border p-3 text-sm"
    >
      <p className="m-0 font-semibold">
        {card.code}
        {card.company ? (
          <span className="font-normal text-text-muted"> · {card.company}</span>
        ) : null}
        <span className="font-normal text-text-muted"> · {card.strategy}</span>
        <span className="block text-xs font-normal text-text-muted">{card.heading}</span>
      </p>
      <p data-testid="card-profit" className="m-0 font-semibold">
        {card.profit}
      </p>
      <div>
        <h3 className="m-0 text-sm font-semibold">{CHECKS_HEADING}</h3>
        <ul className="m-0 list-none p-0">
          {card.checks.map((c) => (
            <li key={c.text} data-testid="check-row" data-mark={c.mark}>
              {MARKS[c.mark]} {c.text}
              {c.note ? ` (${c.note})` : ""}
              <span className="ml-2 text-xs text-text-muted">{c.klass}</span>
            </li>
          ))}
        </ul>
      </div>
      {card.buy === null ? (
        <p data-testid="no-buy" className="m-0">
          {card.noBuy}
        </p>
      ) : (
        <div data-testid="buy-block">
          <h3 className="m-0 text-sm font-semibold">{BUY_HEADING}</h3>
          <Rows lines={card.buy} />
        </div>
      )}
      {card.verified.length > 0 ? (
        <div data-testid="verified">
          <Rows lines={card.verified} />
        </div>
      ) : null}
      <p className="m-0">
        <span className="font-medium">Paper rule</span> {card.paperRule}
      </p>
      {card.facts.length > 0 ? (
        <div data-testid="facts">
          <h3 className="m-0 text-sm font-semibold">{FACTS_HEADING}</h3>
          <ul className="m-0 list-none p-0">
            {card.facts.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="m-0">{card.unknown}</p>
      <p className="m-0">
        <Link href="/picks/track-record" className="text-accent underline">
          {RECORD_LINK_TEXT}
        </Link>
        {card.statusPage ? (
          <>
            {" · "}
            <Link href="/picks/proof#careful" className="text-accent underline">
              What a careful person takes from this
            </Link>
          </>
        ) : null}
      </p>
      <BrokerLinks links={card.links} />
    </li>
  );
}
