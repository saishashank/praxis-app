// D-1902: the inputs the replay snapshot does not carry but two candidate measures need, read straight
// from the database for the historic probe check only (the snapshot format and every other replay are
// unchanged): ASIC short interest (A-D6-01) and the confirmed dividend actions (A-D4-05). Read only,
// keyset paging (never OFFSET: Turso bills scanned rows).
import type { CorpActionRecord } from "@/lib/arena/corpActions";
import type { ShortPoint } from "@/lib/cortex/pit/types";
import { corpActionsWithProvenance, type ActionEventRow, type ActionRow } from "@/lib/cortex/stage";
import type { BatchExec } from "@/lib/cortex/store/common";

const PAGE = 20_000; // threshold-ok: rows per database read (snapshotLoad PAGE_ROWS)
const DIVIDEND_TYPES = ["cash_dividend", "special_dividend"] as const;

const text = (v: unknown): string => String(v);
const parse = (v: unknown): unknown => {
  if (v === null || v === undefined) return null;
  try {
    return JSON.parse(String(v));
  } catch {
    return null;
  }
};

export type ProbeExtras = {
  readonly shorts: Map<string, ShortPoint[]>;
  readonly corpActions: Map<string, CorpActionRecord[]>;
  readonly shortRows: number;
  readonly dividendRows: number;
};

/** Short-interest points with `as_of >= from` and the confirmed dividend actions with ex-date >= from. */
export async function loadProbeExtras(
  db: BatchExec,
  market: string,
  from: string,
): Promise<ProbeExtras> {
  const shorts = new Map<string, ShortPoint[]>();
  let shortRows = 0;
  for (let after: [string, string] | null = null; ;) {
    const rs: Awaited<ReturnType<BatchExec["execute"]>> = await db.execute({
      sql: `SELECT code, as_of, short_ppm FROM short_interest WHERE market = ? AND as_of >= ?${
        after === null ? "" : " AND (code, as_of) > (?, ?)"
      } ORDER BY code, as_of LIMIT ${PAGE}`,
      args: [market, from, ...(after ?? [])],
    });
    for (const r of rs.rows) {
      const code = text(r.code);
      const list = shorts.get(code) ?? [];
      list.push({ asOf: text(r.as_of), ppm: Number(r.short_ppm) });
      shorts.set(code, list);
    }
    shortRows += rs.rows.length;
    if (rs.rows.length < PAGE) break;
    const last: Record<string, unknown> = rs.rows[rs.rows.length - 1]!;
    after = [text(last.code), text(last.as_of)];
  }
  const marks = DIVIDEND_TYPES.map(() => "?").join(", ");
  const ca = await db.execute({
    sql: `SELECT id, code, type, ex_date, payload_json, evidence_json, known_at FROM corporate_action
          WHERE market = ? AND ex_date >= ? AND type IN (${marks}) ORDER BY id`,
    args: [market, from, ...DIVIDEND_TYPES],
  });
  const ev = await db.execute({
    sql: `SELECT e.action_id, e.at, e.status, e.note FROM corporate_action_event e
          JOIN corporate_action a ON a.id = e.action_id
          WHERE a.market = ? AND a.ex_date >= ? AND a.type IN (${marks}) ORDER BY e.id`,
    args: [market, from, ...DIVIDEND_TYPES],
  });
  const actions: ActionRow[] = ca.rows.map((a) => {
    const payload = parse(a.payload_json);
    return {
      id: text(a.id),
      code: text(a.code),
      type: text(a.type),
      exDate: text(a.ex_date),
      payload:
        payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>) : {},
      knownAt: a.known_at === null || a.known_at === undefined ? null : text(a.known_at),
      evidence: parse(a.evidence_json),
    };
  });
  const events: ActionEventRow[] = ev.rows.map((e) => ({
    actionId: text(e.action_id),
    at: text(e.at),
    status: text(e.status),
    note: e.note === null ? null : text(e.note),
  }));
  const corpActions = new Map<string, CorpActionRecord[]>();
  // only confirmed actions are read by the measures (as live: a pending one never credits a dividend)
  for (const a of corpActionsWithProvenance(actions, events)) {
    if (a.status !== "confirmed") continue;
    const list = corpActions.get(a.code) ?? [];
    list.push(a);
    corpActions.set(a.code, list);
  }
  return { shorts, corpActions, shortRows, dividendRows: actions.length };
}
