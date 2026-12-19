// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildPanel, parseBhavcopy, splitCsvLine } from "@/lib/research/in/bhavcopy";

const OLD = [
  "SYMBOL,SERIES,OPEN,HIGH,LOW,CLOSE,LAST,PREVCLOSE,TOTTRDQTY,TOTTRDVAL,TIMESTAMP,TOTALTRADES,ISIN,",
  "AAA,EQ,10,11,9,10.5,10.5,10,100,1050,12-NOV-2018,5,INE000A01010,",
  "AAA,BE,10,11,9,10.5,10.5,10,100,1050,12-NOV-2018,5,INE000A01011,",
  "BBB,EQ,0,11,9,10.5,10.5,10,100,1050,12-NOV-2018,5,INE000B01010,",
  "CCC,EQ,20,21,19,20.5,20.5,20,100,2050,12-NOV-2018,5,INE000C01010,",
  "CCC,EQ,20,21,19,20.5,20.5,20,100,2050,12-NOV-2018,5,INE000C01010,",
  "",
].join("\r\n");

const NEW = [
  "TradDt,BizDt,Sgmt,Src,FinInstrmTp,FinInstrmId,ISIN,TckrSymb,SctySrs,XpryDt,FininstrmActlXpryDt,StrkPric,OptnTp,FinInstrmNm,OpnPric,HghPric,LwPric,ClsPric,LastPric,PrvsClsgPric,UndrlygPric,SttlmPric,OpnIntrst,ChngInOpnIntrst,TtlTradgVol,TtlTrfVal,TtlNbOfTxsExctd,SsnId,NewBrdLotQty,Rmks,Rsvd1,Rsvd2,Rsvd3,Rsvd4",
  '2026-01-01,2026-01-01,CM,NSE,STK,1,INE000A01010,AAA,EQ,,,,,"A, B LTD",10,11,9,10.5,10.5,10,,10.5,,,100,1050,5,F1,1,,,,,',
  "2026-01-01,2026-01-01,CM,NSE,STK,2,IN0020200104,SGB,GB,,,,,GOLD,1,1,1,1,1,1,,1,,,1,1,1,F1,1,,,,,",
].join("\n");

describe("parseBhavcopy", () => {
  it("reads the old layout: EQ only, no bad price, no duplicate ISIN", () => {
    const rows = parseBhavcopy(OLD, "2018-11-12")!;
    expect(rows.map((r) => r.isin)).toEqual(["INE000A01010", "INE000C01010"]);
    expect(rows[0]).toMatchObject({
      d: "2018-11-12",
      symbol: "AAA",
      open: 10,
      close: 10.5,
      prev: 10,
      value: 1050,
    });
  });
  it("reads the UDiFF layout, quotes included", () => {
    const rows = parseBhavcopy(NEW, "2026-01-01")!;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      symbol: "AAA",
      isin: "INE000A01010",
      close: 10.5,
      prev: 10,
      value: 1050,
    });
  });
  it("returns null for an unknown header", () => {
    expect(parseBhavcopy("a,b,c\n1,2,3", "2020-01-01")).toBeNull();
  });
  it("splits quoted fields", () => {
    expect(splitCsvLine('a,"b,c","d""e",')).toEqual(["a", "b,c", 'd"e', ""]);
  });
});

const row = (d: string, symbol: string, isin: string, c = 10) => ({
  d,
  symbol,
  isin,
  open: c,
  high: c,
  low: c,
  close: c,
  prev: c,
  value: 1,
  qty: 1,
});

describe("buildPanel", () => {
  it("keeps a symbol change in one entity (keyed by ISIN)", () => {
    const p = buildPanel([
      { d: "2020-01-01", rows: [row("2020-01-01", "OLD", "INE1")] },
      { d: "2020-01-02", rows: [row("2020-01-02", "NEW", "INE1")] },
    ]);
    expect(p.entities).toHaveLength(1);
    expect(p.entities[0]!.symbols.map((s) => s.symbol)).toEqual(["OLD", "NEW"]);
    expect(p.entities[0]!.s).toEqual([0, 1]);
  });
  it("bridges a new ISIN under the same symbol a few sessions later", () => {
    const days = ["2020-01-01", "2020-01-02", "2020-01-03", "2020-01-04"].map((d, i) => ({
      d,
      rows: i < 2 ? [row(d, "SPL", "INE1")] : i === 2 ? [] : [row(d, "SPL", "INE2")],
    }));
    const p = buildPanel(days);
    expect(p.entities).toHaveLength(1);
    expect(p.entities[0]!.isins).toEqual(["INE1", "INE2"]);
    expect(p.entities[0]!.s).toEqual([0, 1, 3]);
  });
  it("does not bridge across a long gap, and keeps a delisted ISIN to its last day", () => {
    const days = Array.from({ length: 12 }, (_, i) => {
      const d = `2020-01-${String(i + 1).padStart(2, "0")}`;
      return { d, rows: i < 2 ? [row(d, "X", "INE1")] : i === 11 ? [row(d, "X", "INE2")] : [] };
    });
    const p = buildPanel(days);
    expect(p.entities.map((e) => e.isins)).toEqual([["INE1"], ["INE2"]]);
    expect(p.entities[0]!.s).toEqual([0, 1]);
  });
  it("refuses days out of order", () => {
    expect(() =>
      buildPanel([
        { d: "2020-01-02", rows: [] },
        { d: "2020-01-01", rows: [] },
      ]),
    ).toThrow();
  });
});
