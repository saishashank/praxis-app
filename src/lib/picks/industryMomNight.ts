// D-1893: the nightly industry-momentum shadow. After the picks it reads the daily industry composite ONCE (one bounded
// query: the last 45 calendar days, LIMIT 2500) and the point-in-time industry of tonight's loaded and picked codes (codes
// in chunks of 200, no OFFSET), ranks the industries (./industryMomentum.ts), and stores the night ONCE as one run_record
// row (job `industry-mom`, key `industry-mom:<market>:<d>`, no migration): the ranks, the winners and losers, which of
// tonight's picks sit in a winner or a loser industry, the trial's candidates and the U1/U2 pool. Nothing live reads it.
// The pre-registered forward trial (./industryMomTrial.ts) runs after it; its failure never touches the row.
import type { Client } from "@libsql/client";
import type { CalendarRow } from "@/lib/data/calendar";
import { addDays } from "@/lib/data/calendar";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import {
  INDUSTRY_JOB,
  INDUSTRY_VERSION,
  industryMomentum,
  industryOfCodes,
  sideOfPicks,
  winnerCandidates,
  type ClassRow,
  type CompositeRow,
  type IndustryMomentum,
  type MomCandidate,
  type PickSide,
} from "./industryMomentum";
import { industryMomTrialVerdict } from "./industryMomTrial";
import type { NightPick } from "./nightPicks";
import type { LoadedBars } from "./shortlistLoad";
import type { Tier } from "./types";

const COMPOSITE_DAYS = 45; // threshold-ok: D-1893 calendar days read (22 sessions plus holidays)
const COMPOSITE_LIMIT = 2500; // threshold-ok: D-1893 rows the composite read may return (22 sessions x about 60 industries, with a margin)
const CLASS_CHUNK = 200; // threshold-ok: codes per batched classification read

export const industryMomKey = (market: string, d: string): string =>
  `${INDUSTRY_JOB}:${market}:${d}`;

export type StoredIndustryMom = {
  readonly version: string;
  readonly d: string;
  readonly window: { readonly from: string; readonly to: string; readonly skipped: string };
  readonly ranks: IndustryMomentum["ranks"];
  readonly winners: readonly string[];
  readonly losers: readonly string[];
  readonly picks: readonly {
    readonly code: string;
    readonly industry: string | null;
    readonly side: PickSide;
  }[];
  /** The trial's candidates of the night (top 5 by 63-session return in the winner industries). */
  readonly candidates: readonly MomCandidate[];
  /** The night's U1/U2 pool (the trial's random draws). */
  readonly pool: readonly string[];
};

export type IndustryMomNight = {
  /** Industries ranked tonight (0 when the composite history is too short). */
  readonly ranked: number;
  readonly winners: number;
  /** Tonight's picks in a winner / loser industry. */
  readonly picksInWinners: number;
  readonly picksInLosers: number;
  /** 1 when tonight's row is new, 0 on a rerun or when nothing was ranked. */
  readonly written: number;
  /** The forward trial after tonight: "pending 7", "PASS" or "FAIL"; "error" when it could not run. */
  readonly trial: string;
};

const summarise = (s: StoredIndustryMom, written: number, trial: string): IndustryMomNight => ({
  ranked: s.ranks.length,
  winners: s.winners.length,
  picksInWinners: s.picks.filter((p) => p.side === "winner").length,
  picksInLosers: s.picks.filter((p) => p.side === "loser").length,
  written,
  trial,
});

export async function runIndustryMomNight(
  db: Pick<Client, "execute">,
  o: {
    market: string;
    d: string;
    loaded: LoadedBars;
    picks: readonly NightPick[];
    now: string;
    calendar: readonly CalendarRow[];
  },
): Promise<IndustryMomNight> {
  const key = industryMomKey(o.market, o.d);
  // rows-ok: at most one stored row per night
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  let stored: StoredIndustryMom | null = null;
  let written = 0;
  if (have.rows.length > 0) {
    stored = JSON.parse(String(have.rows[0]!.details_json)) as StoredIndustryMom;
  } else {
    const comp = await db.execute({
      sql: `SELECT d, industry, ret_ppm FROM sector_composite_daily
            WHERE market = ? AND d <= ? AND d >= ? ORDER BY d LIMIT ?`,
      args: [o.market, o.d, addDays(o.d, -COMPOSITE_DAYS), COMPOSITE_LIMIT],
    });
    const rows: CompositeRow[] = comp.rows.map((r) => ({
      d: String(r.d),
      industry: String(r.industry),
      retPpm: Number(r.ret_ppm), // money-float-ok: SQL integer ppm
    }));
    const m = industryMomentum(rows);
    if (m !== null) {
      const tierOf = new Map<string, Tier>(o.loaded.tierOf ?? []);
      const codes = o.loaded.codes.filter((c) => !o.loaded.left.has(c));
      const want = [...new Set([...codes, ...o.picks.map((p) => p.code)])].sort();
      const classRows: ClassRow[] = [];
      for (let i = 0; i < want.length; i += CLASS_CHUNK) {
        const part = want.slice(i, i + CLASS_CHUNK);
        const r = await db.execute({
          sql: `SELECT code, industry, as_of FROM instrument_class
                WHERE market = ? AND as_of <= ? AND code IN (${part.map(() => "?").join(", ")})
                ORDER BY code, as_of`,
          args: [o.market, o.d, ...part],
        });
        for (const x of r.rows) {
          classRows.push({
            code: String(x.code),
            industry: String(x.industry),
            asOf: String(x.as_of),
          });
        }
      }
      const industryOf = industryOfCodes(classRows, o.d);
      const candidates = winnerCandidates(codes, o.loaded.bars, tierOf, industryOf, m.winners, o.d);
      const pool = codes.filter((c) => {
        const t = tierOf.get(c) ?? "U2";
        const bars = o.loaded.bars.get(c);
        return (t === "U1" || t === "U2") && bars?.[bars.length - 1]?.d === o.d;
      });
      stored = {
        version: INDUSTRY_VERSION,
        d: o.d,
        window: { from: m.from, to: m.to, skipped: m.skipped },
        ranks: m.ranks,
        winners: m.winners,
        losers: m.losers,
        picks: sideOfPicks(
          o.picks.map((p) => p.code),
          industryOf,
          m,
        ),
        candidates,
        pool,
      };
      await recordSuccessOnce(db, {
        job: INDUSTRY_JOB,
        market: o.market,
        concurrencyKey: key,
        scheduledFor: o.d,
        now: o.now,
        itemsProcessed: candidates.length,
        details: stored,
      });
      written = 1;
    }
  }
  let trial = "error";
  try {
    const t = await industryMomTrialVerdict(db, {
      market: o.market,
      asOfD: o.d,
      calendar: o.calendar,
      now: o.now,
    });
    trial = t.state === "decided" ? t.verdict : `pending ${t.nights}`;
  } catch {
    trial = "error";
  }
  return stored === null
    ? { ranked: 0, winners: 0, picksInWinners: 0, picksInLosers: 0, written: 0, trial }
    : summarise(stored, written, trial);
}
