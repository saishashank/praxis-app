// D-1924 (CXA-004b): the nightly store of the announcement measures. The Cortex night never computes them (each still
// needs a forward archive, so it is a candidate) and their values are stored nowhere else, so the frozen CXA-004 check
// could not read them as they were seen. On each live night the cortex stage hands this module the point-in-time view it
// already built (announcements published by the night's cut-off only) and the values are written once. Nothing here
// reads a price outcome, ranks anything or changes a rule. rows-ok: one market probe, one keyed probe and one batch of
// inserts a night; no read of prices beyond the view the stage already loaded.
import type { Client, InStatement } from "@libsql/client";
import { ANGLES, defaultGrid } from "@/lib/cortex/angles/registry";
import type { AngleDef } from "@/lib/cortex/angles/types";
import type { AsOfView } from "@/lib/cortex/pit/types";

/** The announcement angles that have a compute (the other eleven of CXA-004 are stored as absent). */
export const ANN_VALUE_ANGLES: readonly string[] = [
  "A-D3-01",
  "A-D3-02",
  "A-D3-03",
  "A-D3-04",
  "A-D3-06",
  "A-D3-09",
  "A-D4-04",
  "A-D5-10",
  "A-D6-02",
  "A-D6-07",
  "A-D6-08",
];

/**
 * The value of a code with nothing to read (null = not defined). A code gets its own row only where a measure differs,
 * and the base of each night is stored with its code list, so an older night always rebuilds with its own base.
 */
export const ANN_VALUE_BASE: Readonly<Record<string, number | null>> = {
  "A-D3-01": 0,
  "A-D3-02": 0,
  "A-D3-03": 0,
  "A-D3-04": 0,
  "A-D3-06": 0,
  "A-D3-09": 0,
  "A-D4-04": 0,
  "A-D5-10": 0,
  "A-D6-02": null, // undefined without an open index-change window
  "A-D6-07": 0,
  "A-D6-08": 3, // threshold-ok: 3 - crowd count with no condition met
};

/** The code of the night's list row (no listed code contains it). */
export const ANN_LIST_CODE = "*";
export const ANN_VALUE_VERSION = 1; // threshold-ok: the row format
const ROWS_PER_STATEMENT = 50; // threshold-ok: SQLite variable budget per statement
const IN_CHUNK = 200; // threshold-ok: Turso free quota, IN lists chunked at 200

export type AnnValues = Readonly<Record<string, number | null>>;
export type AnnNight = {
  /** The session's codes, sorted. */
  readonly codes: readonly string[];
  /** code -> only the measures that differ from the base. */
  readonly rows: ReadonlyMap<string, AnnValues>;
  readonly base: AnnValues;
};

/** The same view with the answers the measures ask for again and again kept (exact: same arguments, same answer). */
function memoised(view: AsOfView): AsOfView {
  const keep = <T>(map: Map<string, T>, key: string, make: () => T): T => {
    let v = map.get(key);
    if (v === undefined) {
      v = make();
      map.set(key, v);
    }
    return v;
  };
  const adj = new Map<string, ReturnType<AsOfView["adj"]>>();
  const codes = new Map<string, readonly string[]>();
  return {
    ...view,
    codes: (t) => keep(codes, String(t), () => view.codes(t)),
    adj: (code, t, count) => keep(adj, `${code}|${t}|${count}`, () => view.adj(code, t, count)),
  };
}

const defsOf = (): readonly AngleDef[] =>
  ANN_VALUE_ANGLES.map((id) => ANGLES.find((a) => a.id === id)!);

/**
 * Every code of the session and, for each, the measures that differ from the base, computed at each measure's
 * registered default grid point. The sector measure depends on the sector alone, so it is computed once per sector.
 */
export function annNightValues(view: AsOfView, t: number, codes?: readonly string[]): AnnNight {
  const v = memoised(view);
  const list = [...(codes ?? v.codes(t))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const bySector = new Map<string, number | null>();
  const rows = new Map<string, AnnValues>();
  const defs = defsOf();
  for (const code of list) {
    const diff: Record<string, number | null> = {};
    for (const def of defs) {
      const run = (): number | null => {
        const x = def.compute!(v, code, t, defaultGrid(def));
        return typeof x === "number" ? x : null;
      };
      let value: number | null;
      if (def.id === "A-D5-10") {
        const sector = v.industry(code, t);
        if (sector === null) value = null;
        else {
          if (!bySector.has(sector)) bySector.set(sector, run());
          value = bySector.get(sector)!;
        }
      } else value = run();
      if (value !== ANN_VALUE_BASE[def.id]) diff[def.id] = value;
    }
    if (Object.keys(diff).length > 0) rows.set(code, diff);
  }
  return { codes: list, rows, base: ANN_VALUE_BASE };
}

/** The value of one measure for one code of a night: its own row's, else the night's base. */
export function annValueOf(night: AnnNight, code: string, angleId: string): number | null {
  const own = night.rows.get(code);
  if (own !== undefined && angleId in own) return own[angleId]!;
  return night.base[angleId] ?? null;
}

export type RecordResult =
  | {
      readonly status: "written";
      /** Code rows plus the list row. */
      readonly rows: number;
    }
  | { readonly status: "skipped_market" | "already" | "no_codes" };

/**
 * Stores the night once. A market that is off, a night already stored or a view that does not end on `d` writes
 * nothing. The rows go in one write batch (one transaction), so a half-stored night does not exist.
 */
export async function recordAnnValues(
  db: Client,
  o: { market: string; d: string; view: AsOfView; t: number },
): Promise<RecordResult> {
  // rows-ok: one primary-key probe of the market row
  const m = await db.execute({
    sql: "SELECT enabled FROM market WHERE code = ?",
    args: [o.market],
  });
  if (Number(m.rows[0]?.enabled ?? 0) !== 1) return { status: "skipped_market" };
  // rows-ok: one primary-key probe of the night's list row
  const done = await db.execute({
    sql: "SELECT 1 FROM ann_value_daily WHERE market = ? AND d = ? AND code = ?",
    args: [o.market, o.d, ANN_LIST_CODE],
  });
  if (done.rows.length > 0) return { status: "already" };
  if (o.view.sessions[o.t] !== o.d || o.view.codes(o.t).length === 0) return { status: "no_codes" };
  const night = annNightValues(o.view, o.t);
  const values: [string, string][] = [...night.rows].map(([code, diff]) => [
    code,
    JSON.stringify(diff),
  ]);
  values.push([
    ANN_LIST_CODE,
    JSON.stringify({ v: ANN_VALUE_VERSION, codes: night.codes, base: night.base }),
  ]);
  const stmts: InStatement[] = [];
  for (let i = 0; i < values.length; i += ROWS_PER_STATEMENT) {
    const slice = values.slice(i, i + ROWS_PER_STATEMENT);
    stmts.push({
      sql:
        "INSERT INTO ann_value_daily (market, d, code, values_json) VALUES " +
        `${slice.map(() => "(?,?,?,?)").join(",")} ON CONFLICT DO NOTHING`,
      args: slice.flatMap(([code, json]) => [o.market, o.d, code, json]),
    });
  }
  await db.batch(stmts, "write");
  return { status: "written", rows: values.length };
}

/** The first stored session of a market (the lock night), or null. */
export async function firstStoredSession(db: Client, market: string): Promise<string | null> {
  // rows-ok: the first key of the market, one row
  const r = await db.execute({
    sql: "SELECT d FROM ann_value_daily WHERE market = ? ORDER BY d LIMIT 1",
    args: [market],
  });
  return r.rows[0] === undefined ? null : String(r.rows[0].d);
}

/** The stored nights among `sessions`; a session without a list row is not in the map. */
export async function readAnnNights(
  db: Client,
  market: string,
  sessions: readonly string[],
): Promise<Map<string, AnnNight>> {
  const out = new Map<string, AnnNight>();
  for (let i = 0; i < sessions.length; i += IN_CHUNK) {
    const chunk = sessions.slice(i, i + IN_CHUNK);
    // rows-ok: primary-key range (market, d) over at most 200 sessions
    const r = await db.execute({
      sql: `SELECT d, code, values_json FROM ann_value_daily WHERE market = ? AND d IN (${chunk
        .map(() => "?")
        .join(", ")})`,
      args: [market, ...chunk],
    });
    const rows = new Map<string, Map<string, AnnValues>>();
    const lists = new Map<string, { codes: string[]; base: AnnValues }>();
    for (const x of r.rows) {
      const d = String(x.d);
      const parsed = JSON.parse(String(x.values_json)) as Record<string, unknown>;
      if (String(x.code) === ANN_LIST_CODE) {
        lists.set(d, { codes: parsed.codes as string[], base: parsed.base as AnnValues });
      } else {
        if (!rows.has(d)) rows.set(d, new Map());
        rows.get(d)!.set(String(x.code), parsed as AnnValues);
      }
    }
    for (const [d, list] of lists)
      out.set(d, { codes: list.codes, base: list.base, rows: rows.get(d) ?? new Map() });
  }
  return out;
}
