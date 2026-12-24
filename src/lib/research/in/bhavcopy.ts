// D-1912 Stage 0: the NSE bhavcopy loader (pure: text in, rows and a panel out; no file or network access here).
// Two layouts exist on disk and both are read by their header:
//   old     SYMBOL,SERIES,OPEN,HIGH,LOW,CLOSE,LAST,PREVCLOSE,TOTTRDQTY,TOTTRDVAL,TIMESTAMP,TOTALTRADES,ISIN,
//   UDiFF   TradDt,BizDt,Sgmt,Src,FinInstrmTp,FinInstrmId,ISIN,TckrSymb,SctySrs,...,OpnPric,HghPric,LwPric,ClsPric,
//           LastPric,PrvsClsgPric,...,TtlTradgVol,TtlTrfVal,...
// Only the EQ series is kept. A share is keyed by ISIN; the symbol is just its current label, so a symbol change keeps
// the series whole. When an ISIN is replaced by a new one under the SAME symbol within a few sessions (the usual
// face-value re-base), the two are bridged into one entity so the adjustment chain runs across the change.
// Nothing here computes a measure or a return.

export type BhavRow = {
  readonly d: string;
  readonly symbol: string;
  readonly isin: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly prev: number;
  /** Traded value in INR. */
  readonly value: number;
  /** Traded quantity (shares). */
  readonly qty: number;
};

/** A new ISIN under the same symbol this many sessions or fewer after the old one's last row continues it. */
export const BRIDGE_MAX_GAP_SESSIONS = 5; // threshold-ok: D-1912 ISIN bridge window

/** Split one CSV line (quotes honoured). */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (q) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else q = false;
      } else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

type Cols = {
  readonly symbol: number;
  readonly series: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly prev: number;
  readonly value: number;
  readonly isin: number;
  readonly qty: number;
};

const OLD_NAMES = {
  symbol: "SYMBOL",
  series: "SERIES",
  open: "OPEN",
  high: "HIGH",
  low: "LOW",
  close: "CLOSE",
  prev: "PREVCLOSE",
  value: "TOTTRDVAL",
  qty: "TOTTRDQTY",
  isin: "ISIN",
} as const;
const NEW_NAMES = {
  symbol: "TckrSymb",
  series: "SctySrs",
  open: "OpnPric",
  high: "HghPric",
  low: "LwPric",
  close: "ClsPric",
  prev: "PrvsClsgPric",
  value: "TtlTrfVal",
  qty: "TtlTradgVol",
  isin: "ISIN",
} as const;

function columnsOf(header: readonly string[]): Cols | null {
  const names = header.includes("TckrSymb") ? NEW_NAMES : OLD_NAMES;
  const at = (n: string): number => header.indexOf(n);
  const cols = {
    symbol: at(names.symbol),
    series: at(names.series),
    open: at(names.open),
    high: at(names.high),
    low: at(names.low),
    close: at(names.close),
    prev: at(names.prev),
    value: at(names.value),
    qty: at(names.qty),
    isin: at(names.isin),
  };
  return Object.values(cols).some((i) => i < 0) ? null : cols;
}

/**
 * The EQ rows of one day's file. `date` is the session date (YYYY-MM-DD, from the file name). A row is dropped when a
 * price is missing or not positive, or when its ISIN is empty; a second row of the same ISIN on a day is dropped.
 * Returns null when the header is not one of the two known layouts.
 */
export function parseBhavcopy(text: string, date: string): BhavRow[] | null {
  const lines = text.split(/\r?\n/);
  const header = splitCsvLine(lines[0] ?? "").map((h) => h.trim());
  const cols = columnsOf(header);
  if (cols === null) return null;
  const seen = new Set<string>();
  const rows: BhavRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === "") continue;
    const f = splitCsvLine(line);
    if ((f[cols.series] ?? "").trim() !== "EQ") continue;
    const isin = (f[cols.isin] ?? "").trim();
    if (isin === "" || seen.has(isin)) continue;
    const open = Number(f[cols.open]);
    const high = Number(f[cols.high]);
    const low = Number(f[cols.low]);
    const close = Number(f[cols.close]);
    const prev = Number(f[cols.prev]);
    const value = Number(f[cols.value]);
    const qty = Number(f[cols.qty]);
    if (![open, high, low, close, prev].every((x) => Number.isFinite(x) && x > 0)) continue;
    if (!Number.isFinite(value) || value < 0 || !Number.isFinite(qty) || qty < 0) continue;
    seen.add(isin);
    rows.push({
      d: date,
      symbol: (f[cols.symbol] ?? "").trim(),
      isin,
      open,
      high,
      low,
      close,
      prev,
      value,
      qty,
    });
  }
  return rows;
}

export type DayRows = { readonly d: string; readonly rows: readonly BhavRow[] };

/** One share's raw series over the sessions it traded (oldest first); `s` is the session index in `Panel.sessions`. */
export type Entity = {
  /** The first ISIN of the chain. */
  readonly id: string;
  readonly isins: string[];
  readonly symbols: { symbol: string; from: string; to: string }[];
  readonly s: number[];
  readonly open: number[];
  readonly high: number[];
  readonly low: number[];
  readonly close: number[];
  readonly prev: number[];
  readonly value: number[];
  readonly qty: number[];
};

export type Panel = { readonly sessions: readonly string[]; readonly entities: Entity[] };

type IsinSeries = { isin: string; rows: { s: number; r: BhavRow }[] };

/** Build the panel from the days in date order (the caller sorts them; a repeated date is refused). */
export function buildPanel(days: readonly DayRows[]): Panel {
  const sessions: string[] = [];
  const byIsin = new Map<string, IsinSeries>();
  for (const day of days) {
    if (sessions.length > 0 && day.d <= sessions[sessions.length - 1]!)
      throw new RangeError(`days must be strictly increasing: ${day.d}`);
    const s = sessions.length;
    sessions.push(day.d);
    for (const r of day.rows) {
      let e = byIsin.get(r.isin);
      if (!e) byIsin.set(r.isin, (e = { isin: r.isin, rows: [] }));
      e.rows.push({ s, r });
    }
  }
  // Bridge: an ISIN that starts shortly after another ISIN with the same last symbol ended continues it.
  const all = [...byIsin.values()].sort((a, b) => a.rows[0]!.s - b.rows[0]!.s);
  const chains: IsinSeries[][] = [];
  const openByLastSymbol = new Map<string, IsinSeries[]>(); // chains' tail, by the tail's last symbol
  const chainOfTail = new Map<IsinSeries, IsinSeries[]>();
  for (const e of all) {
    const first = e.rows[0]!;
    const cands = openByLastSymbol.get(first.r.symbol) ?? [];
    let tail: IsinSeries | undefined;
    for (const c of cands) {
      const lastS = c.rows[c.rows.length - 1]!.s;
      if (lastS < first.s && first.s - lastS <= BRIDGE_MAX_GAP_SESSIONS) {
        tail = c;
        break;
      }
    }
    let chain: IsinSeries[];
    if (tail) {
      chain = chainOfTail.get(tail)!;
      chainOfTail.delete(tail);
      openByLastSymbol.set(
        tail.rows[tail.rows.length - 1]!.r.symbol,
        (openByLastSymbol.get(tail.rows[tail.rows.length - 1]!.r.symbol) ?? []).filter(
          (x) => x !== tail,
        ),
      );
      chain.push(e);
    } else {
      chain = [e];
      chains.push(chain);
    }
    chainOfTail.set(e, chain);
    const lastSym = e.rows[e.rows.length - 1]!.r.symbol;
    const list = openByLastSymbol.get(lastSym) ?? [];
    list.push(e);
    openByLastSymbol.set(lastSym, list);
  }
  const entities: Entity[] = chains.map((chain) => {
    const ent: Entity = {
      id: chain[0]!.isin,
      isins: chain.map((c) => c.isin),
      symbols: [],
      s: [],
      open: [],
      high: [],
      low: [],
      close: [],
      prev: [],
      value: [],
      qty: [],
    };
    for (const part of chain) {
      for (const { s, r } of part.rows) {
        const last = ent.symbols[ent.symbols.length - 1];
        if (!last || last.symbol !== r.symbol)
          ent.symbols.push({ symbol: r.symbol, from: r.d, to: r.d });
        else last.to = r.d;
        ent.s.push(s);
        ent.open.push(r.open);
        ent.high.push(r.high);
        ent.low.push(r.low);
        ent.close.push(r.close);
        ent.prev.push(r.prev);
        ent.value.push(r.value);
        ent.qty.push(r.qty);
      }
    }
    return ent;
  });
  entities.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { sessions, entities };
}
