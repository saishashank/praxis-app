// The nightly picks phase (AGT-113 + ARN-095). Runs after batch 3 and after AGT-112 (the factor
// buckets are READ here), before the Evening Review. It first follows the open picks through the
// bars up to D (tracking), checks the picks still waiting against tonight's information (D-187,
// ./validity.ts), then publishes tonight's picks. Idempotent for the same night: the same
// state writes nothing new. Wiring it into the batch 3 phase list is T11/T18's task; nothing in
// the trading path calls it.
import type { Client } from "@libsql/client";
import type { AgentParams } from "@/lib/agents/params";
import type { CalendarRow } from "@/lib/data/calendar";
import { isTradingDay } from "@/lib/data/calendar";
import { generatePicks, type ExistingPick, type SkipTally } from "./generate";
import { loadPickInputs } from "./inputs";
import { loadRegimeLabel } from "./regimeLoad";
import { countBlocks, noPicksSentence, type BlockCounts } from "./noPicks";
import { writePicks } from "./store";
import { evidenceCostProfile, loadShortlistInputs, type LoadedBars } from "./shortlistLoad";
import { preopenTrialVerdict } from "@/lib/preopenShadow/trial";
import { runToneShadow } from "@/lib/sentiment/toneNight";
import { toneTrialVerdict } from "@/lib/sentiment/toneTrial";
import { runMlShadowNight, type MlShadowNight } from "@/lib/scores/mlShadowNight";
import { loadNightIndexBars, type NightIndexBars } from "./nightIndex";
import { runMetaLabelNight, type MetaLabelNight } from "./metaLabelNight";
import { runOvernightGateNight, type OvernightNight } from "./overnightNight";
import { runSlResShadow, type SlResNight } from "./slResNight";
import { runHarmNight } from "./harmAlarm";
import { runProofMonitors } from "./proofMonitors";
import { runSl52hShadow, type Sl52hNight } from "./sl52hNight";
import { loadNightPicks, loadPriorPicks, type NightPick } from "./nightPicks";
import { runCrashGateNight, type CrashGateNight } from "./crashGateNight";
import { runTurnoverNight, type TurnoverNight } from "./turnoverNight";
import { runRaiseFlagNight, type RaiseFlagNight } from "./raiseFlagNight";
import { runShortMarketNight, type ShortMarketNight } from "./shortMarketNight";
import { runIndustryMomNight, type IndustryMomNight } from "./industryMomNight";
import { runNetCostNight, type NetCostNight } from "./netCostTrial";
import { runUniverseScoreNight, type UniverseScoreNight } from "@/lib/scores/universeScoreNight";
import { loadCandidateInputs } from "./candidates";
import { storeNightHealth, type NightFacts } from "./nightHealth";
import { TAKE_PER_DAY } from "./shortlist";
import type { PickInput } from "./types";
import { trackPicks, type TrackSummary } from "./track";
import { checkWaitingPicks, type CheckSummary } from "./validity";
import { errorNote } from "@/lib/ops/errorNote";

/**
 * D-1908: the codes each profile holds in My portfolio now. runPickPortfolio rewrites the table after the
 * night's picks, so at generation time these are the previous night's holdings. A failed read means no
 * names are skipped (the portfolio still skips a held name itself).
 */
async function loadHeldCodes(
  db: Parameters<typeof runPicksNight>[0],
  market: string,
): Promise<Map<string, Set<string>> | undefined> {
  try {
    // rows-ok: 3 profiles x a few dozen holdings; LIMIT 400 bounds it
    const r = await db.execute({
      sql: "SELECT profile, code FROM pick_portfolio_hold WHERE market = ? ORDER BY profile, code LIMIT 400",
      args: [market],
    });
    const out = new Map<string, Set<string>>();
    for (const x of r.rows) {
      const p = String(x.profile);
      if (!out.has(p)) out.set(p, new Set());
      out.get(p)!.add(String(x.code));
    }
    return out;
  } catch {
    return undefined;
  }
}

export type PicksNightResult = {
  readonly published: number;
  readonly candidates: number;
  /** D-920: shortlist candidates added to the strategy signals tonight (-1 when the shortlist failed). */
  readonly shortlist: number;
  /** OPS-110: first blocking reason per candidate (empty on a non-trading day). */
  readonly blocked: BlockCounts;
  /** OPS-110: plain-words reason when nothing was published on a trading day, else null. */
  readonly noPicksLine: string | null;
  /** D-980: candidate-measure inputs offered tonight (-1 when that step failed). */
  readonly candidateMeasures: number;
  readonly tracking: TrackSummary;
  readonly checks: CheckSummary;
  /**
   * D-1866: the market regime label the night's sizes used (RISK-OFF halves trend and breakout picks);
   * null when no regime row was found, which is recorded here and never blocks the night.
   */
  readonly regime?: string | null;
  /** D-1899: the log-safe error note of each shadow step that failed tonight (`name=Class(phrase)`). */
  readonly shadowErrors?: readonly string[];
  /**
   * D-1867: tonight's universe score (every liquid company, with drivers); null when the shortlist bars were
   * not read (a rerun, a non-trading day or a failed shortlist); "failed" when the score step threw: it never stops the picks.
   */
  readonly universeScore?: UniverseScoreNight | "failed" | null;
  /** D-1868: the machine-learning ranker in shadow (nothing live reads it); "failed" never stops the picks. */
  readonly mlShadow?: MlShadowNight | "failed" | null;
  /** D-1877: the SL.res residual-momentum shadow (nothing live reads it); "failed" never stops the picks. */
  readonly slResShadow?: SlResNight | "failed" | null;
  /** D-1908: the SL.52h shadow (SL.v1 ranked by 52-week-high proximity) and its e-process trial; nothing live reads it. */
  readonly sl52hShadow?: Sl52hNight | "failed" | null;
  /** D-1882: the US overnight-move label of tonight (shadow, nothing live reads it); "failed" never stops the picks. */
  readonly overnightGate?: OvernightNight | "failed" | null;
  /** D-1888: the momentum crash gate in shadow (scale and the momentum picks it would scale); "failed" never stops the picks. */
  readonly crashGate?: CrashGateNight | "failed" | null;
  /** D-1889: churn, rolling turnover and the hold-band list per rule version, in shadow; "failed" never stops the picks. */
  readonly turnoverBand?: TurnoverNight | "failed" | null;
  /** D-1890: pick companies with a capital raising in the last 5 sessions, flagged in shadow (no veto); "failed" never stops the picks. */
  readonly raiseFlag?: RaiseFlagNight | "failed" | null;
  /** D-1891: market-level short interest and days to cover of the picks, in shadow; "failed" never stops the picks. */
  readonly shortMarket?: ShortMarketNight | "failed" | null;
  /** D-1893: industry momentum ranks, winners and losers, picks by side and its forward trial, in shadow; "failed" never stops the picks. */
  readonly industryMom?: IndustryMomNight | "failed" | null;
  /** D-1892: the NET-of-cost re-score of the two forward trials once each has its verdict, in shadow; "failed" never stops the picks. */
  readonly netCost?: NetCostNight | "failed" | null;
  /** D-1880: the take-or-skip model's night line ("waiting: 37 closed", shadow, nothing live reads it); "failed" never stops the picks. */
  readonly metaLabel?: MetaLabelNight | "failed" | null;
  /** D-1869: the pre-open shadow pass's forward trial ("pending 3", "PASS", "FAIL"); "failed" never stops the picks. */
  readonly preopenShadow?: string | null;
  /** D-1872: the announcement-tone shadow ("3 up 2 down, trial pending 4", "... PASS"); "failed" never stops the picks. */
  readonly toneShadow?: string | null;
  /** D-1856: on a dated rerun, the published picks kept and the strategy picks added after them. */
  readonly appended?: {
    readonly kept: number;
    readonly added: number;
    /** D-1858: per profile, why candidates did not become picks (fixed reason codes and counts). */
    readonly skipped: SkipTally;
  };
};

/** D-1856: the session's published picks per profile (rank, company, family), oldest rank first. */
async function loadPublished(
  db: Client,
  market: string,
  d: string,
): Promise<Map<string, ExistingPick[]>> {
  const rs = await db.execute({
    sql: `SELECT profile, rank, code, family FROM pick WHERE market = ? AND d = ? ORDER BY profile, rank`,
    args: [market, d],
  });
  const out = new Map<string, ExistingPick[]>();
  for (const r of rs.rows) {
    const profile = String(r.profile);
    const list = out.get(profile) ?? [];
    list.push({ rank: Number(r.rank), code: String(r.code), family: String(r.family) });
    out.set(profile, list);
  }
  return out;
}

async function storeHealth(
  db: Client,
  o: { market: string; d: string; now: string; calendar: readonly CalendarRow[] },
  seen: Pick<NightFacts, "shortlistFailed" | "breaks">,
  errors: string[],
): Promise<void> {
  try {
    await storeNightHealth(db, {
      market: o.market,
      d: o.d,
      now: o.now,
      calendar: o.calendar,
      ...seen,
    });
  } catch (error) {
    errors.push(`nightHealth=${errorNote(error)}`);
  }
}

export async function runPicksNight(
  db: Client,
  o: {
    market: string;
    d: string;
    params: AgentParams;
    calendar: readonly CalendarRow[];
    /** ISO instant stamped on the picks (the caller's clock; never read here). */
    now: string;
    costProfile?: string;
    /**
     * D-1856: the Owner's dated rerun of a past session. The picks already published for it stay as they
     * are; tonight's strategy picks are added after them (next rank up to 10). No shortlist or
     * candidate-measure picks are added: the rerun is for the strategy signals the late bars allow.
     */
    appendAfterPublished?: boolean;
  },
): Promise<PicksNightResult> {
  const shadowErrors: string[] = [];
  const tracking = await trackPicks(db, {
    market: o.market,
    d: o.d,
    costProfile: o.costProfile,
    advWindow: o.params.windows.adv,
  });
  const checks = await checkWaitingPicks(db, {
    market: o.market,
    d: o.d,
    calendar: o.calendar,
    now: o.now,
  });
  if (!isTradingDay(o.d, o.calendar) || o.params.picks.picksPerProfile === 0) {
    if (isTradingDay(o.d, o.calendar))
      await storeHealth(db, o, { shortlistFailed: false, breaks: null }, shadowErrors);
    return {
      published: 0,
      candidates: 0,
      shortlist: 0,
      candidateMeasures: 0,
      blocked: {},
      noPicksLine: null,
      tracking,
      checks,
      ...(shadowErrors.length > 0 ? { shadowErrors } : {}),
    };
  }
  const { inputs, universe } = await loadPickInputs(db, {
    market: o.market,
    d: o.d,
    params: o.params,
    calendar: o.calendar,
  });
  // D-1866: the regime known at the cut-off (the row for D or the latest before it); missing = full size
  let regime: string | null = null;
  try {
    regime = await loadRegimeLabel(db, o.market, o.d);
  } catch {
    regime = null;
  }
  if (o.appendAfterPublished === true) {
    const existing = await loadPublished(db, o.market, o.d);
    const skipped: SkipTally = {};
    const picks = generatePicks(
      inputs,
      {
        market: o.market,
        d: o.d,
        calendar: o.calendar,
        picks: o.params.picks,
        universe,
        createdAt: o.now,
        existing,
        regime,
      },
      undefined,
      skipped,
    );
    const published = await writePicks(db, picks);
    await storeHealth(db, o, { shortlistFailed: false, breaks: null }, shadowErrors);
    return {
      published,
      candidates: inputs.length,
      shortlist: 0,
      candidateMeasures: 0,
      blocked: countBlocks(inputs),
      noPicksLine: null,
      tracking,
      checks,
      regime,
      ...(shadowErrors.length > 0 ? { shadowErrors } : {}),
      appended: {
        kept: [...existing.values()].reduce((n, l) => n + l.length, 0),
        added: published,
        skipped,
      },
    };
  }
  // D-920: the nightly shortlist fills the places the strategy signals leave empty (never blocks them)
  let shortlist: PickInput[] = [];
  let shortlistCount = 0;
  // D-1908: with the reserve on, the shortlist offers 5 + N names and each profile skips those it holds
  const reserve = o.params.picks.reserveRanks;
  const shared: { loaded: LoadedBars | null } = { loaded: null };
  try {
    shortlist = await loadShortlistInputs(db, {
      market: o.market,
      d: o.d,
      exclude: new Set(inputs.map((x) => x.code)),
      costProfile: o.costProfile ?? (await evidenceCostProfile(db)),
      take: TAKE_PER_DAY + reserve,
      share: (l) => {
        shared.loaded = l;
      },
    });
    shortlistCount = shortlist.length;
  } catch {
    shortlistCount = -1;
  }
  // D-980: the candidate measures' picks, after the strategy and shortlist picks (never displace them)
  let candidates: PickInput[] = [];
  let candidateCount = 0;
  try {
    candidates = await loadCandidateInputs(db, {
      market: o.market,
      d: o.d,
      // D-1908: only the top-5 names are excluded, as before the reserve
      exclude: new Set(
        [...inputs, ...shortlist.filter((x) => (x.slRank ?? 0) <= TAKE_PER_DAY)].map((x) => x.code),
      ),
    });
    candidateCount = candidates.length;
  } catch {
    candidateCount = -1;
  }
  const held = reserve > 0 ? await loadHeldCodes(db, o.market) : undefined;
  const picks = generatePicks(
    [...inputs, ...shortlist],
    {
      market: o.market,
      d: o.d,
      calendar: o.calendar,
      picks: o.params.picks,
      universe,
      createdAt: o.now,
      regime,
      held,
    },
    { inputs: candidates, perProfile: candidates.length },
  );
  const published = await writePicks(db, picks);
  // D-1867: the universe score, after the picks, on the bars the shortlist already read; a failure never stops them
  let universeScore: UniverseScoreNight | "failed" | null = null;
  if (shared.loaded !== null) {
    try {
      universeScore = await runUniverseScoreNight(db, {
        market: o.market,
        d: o.d,
        loaded: shared.loaded,
        now: o.now,
        calendar: o.calendar,
      });
    } catch (error) {
      shadowErrors.push(`universeScore=${errorNote(error)}`);
      universeScore = "failed";
    }
  }
  // D-1868: the ML ranker in shadow, after the universe score, on the same bars; a failure never stops anything
  let mlShadow: MlShadowNight | "failed" | null = null;
  if (shared.loaded !== null) {
    try {
      mlShadow = await runMlShadowNight(db, {
        market: o.market,
        d: o.d,
        loaded: shared.loaded,
        now: o.now,
        calendar: o.calendar,
      });
    } catch (error) {
      shadowErrors.push(`mlShadow=${errorNote(error)}`);
      mlShadow = "failed";
    }
  }
  // D-1908: the SL.52h shadow on the same bars; a failure never stops anything
  let sl52hShadow: Sl52hNight | "failed" | null = null;
  if (shared.loaded !== null) {
    try {
      sl52hShadow = await runSl52hShadow(db, {
        market: o.market,
        d: o.d,
        loaded: shared.loaded,
        now: o.now,
        calendar: o.calendar,
      });
    } catch (error) {
      shadowErrors.push(`sl52hShadow=${errorNote(error)}`);
      sl52hShadow = "failed";
    }
  }
  // D-1921: the harm alarm and the forward monitors on the same bars; idle until the forward lock date
  if (shared.loaded !== null) {
    const forward = {
      market: o.market,
      d: o.d,
      loaded: shared.loaded,
      now: o.now,
      calendar: o.calendar,
    };
    try {
      await runHarmNight(db, forward);
    } catch (error) {
      shadowErrors.push(`harmAlarm=${errorNote(error)}`);
    }
    try {
      await runProofMonitors(db, forward);
    } catch (error) {
      shadowErrors.push(`proofMonitors=${errorNote(error)}`);
    }
  }
  // D-1877 and D-1882: the SL.res shadow and the overnight gate, on the same bars and ONE small index read; a failure
  // never stops anything (logged here as "failed")
  let slResShadow: SlResNight | "failed" | null = null;
  let overnightGate: OvernightNight | "failed" | null = null;
  // D-1888..D-1891: tonight's published picks (one bounded read) feed the four shadows below
  let nightPicks: NightPick[] | null = null;
  try {
    nightPicks = await loadNightPicks(db, { market: o.market, d: o.d });
  } catch {
    nightPicks = null;
  }
  let crashGate: CrashGateNight | "failed" | null = null;
  if (shared.loaded !== null) {
    let index: NightIndexBars | null = null;
    try {
      index = await loadNightIndexBars(db, { market: o.market, d: o.d });
    } catch (error) {
      shadowErrors.push(`slResShadow=${errorNote(error)}`);
      slResShadow = "failed";
      overnightGate = "failed";
      crashGate = "failed";
    }
    if (index !== null) {
      try {
        slResShadow = await runSlResShadow(db, {
          market: o.market,
          d: o.d,
          loaded: shared.loaded,
          index,
          now: o.now,
          calendar: o.calendar,
        });
      } catch (error) {
        shadowErrors.push(`slResShadow=${errorNote(error)}`);
        slResShadow = "failed";
      }
      try {
        overnightGate = await runOvernightGateNight(db, {
          market: o.market,
          d: o.d,
          index,
          now: o.now,
        });
      } catch (error) {
        shadowErrors.push(`overnightGate=${errorNote(error)}`);
        overnightGate = "failed";
      }
      if (nightPicks !== null) {
        try {
          crashGate = await runCrashGateNight(db, {
            market: o.market,
            d: o.d,
            index,
            picks: nightPicks,
            regime,
            now: o.now,
          });
        } catch (error) {
          shadowErrors.push(`crashGate=${errorNote(error)}`);
          crashGate = "failed";
        }
      }
    }
  }
  // D-1889, D-1890 and D-1891: turnover and hold band, capital-raising flag, market short interest; each its own
  // bounded reads, a failure never stops anything
  let turnoverBand: TurnoverNight | "failed" | null = null;
  let raiseFlag: RaiseFlagNight | "failed" | null = null;
  let shortMarket: ShortMarketNight | "failed" | null = null;
  if (nightPicks !== null) {
    const picksNow = nightPicks;
    try {
      const prior = await loadPriorPicks(db, { market: o.market, d: o.d });
      turnoverBand = await runTurnoverNight(db, {
        market: o.market,
        d: o.d,
        picks: picksNow,
        prior,
        loaded: shared.loaded,
        now: o.now,
      });
    } catch (error) {
      shadowErrors.push(`turnoverBand=${errorNote(error)}`);
      turnoverBand = "failed";
    }
    try {
      raiseFlag = await runRaiseFlagNight(db, {
        market: o.market,
        d: o.d,
        codes: picksNow.map((p) => p.code),
        calendar: o.calendar,
        now: o.now,
      });
    } catch (error) {
      shadowErrors.push(`raiseFlag=${errorNote(error)}`);
      raiseFlag = "failed";
    }
    try {
      shortMarket = await runShortMarketNight(db, {
        market: o.market,
        d: o.d,
        picks: picksNow,
        loaded: shared.loaded,
        now: o.now,
      });
    } catch (error) {
      shadowErrors.push(`shortMarket=${errorNote(error)}`);
      shortMarket = "failed";
    }
  }
  // D-1893: industry momentum (one bounded composite read, chunked class reads) and D-1892: the net-of-cost re-score of the
  // two forward trials (a stored-row check; reads more only on the night a trial first has its verdict); each its own
  // try/catch, a failure never stops anything
  let industryMom: IndustryMomNight | "failed" | null = null;
  if (nightPicks !== null && shared.loaded !== null) {
    try {
      industryMom = await runIndustryMomNight(db, {
        market: o.market,
        d: o.d,
        loaded: shared.loaded,
        picks: nightPicks,
        now: o.now,
        calendar: o.calendar,
      });
    } catch (error) {
      shadowErrors.push(`industryMom=${errorNote(error)}`);
      industryMom = "failed";
    }
  }
  let netCost: NetCostNight | "failed" | null = null;
  try {
    netCost = await runNetCostNight(db, {
      market: o.market,
      d: o.d,
      calendar: o.calendar,
      now: o.now,
    });
  } catch (error) {
    shadowErrors.push(`netCost=${errorNote(error)}`);
    netCost = "failed";
  }
  // D-1880: the take-or-skip model in shadow, on tonight's published picks and the closed picks (bounded reads); a
  // failure never stops anything
  let metaLabel: MetaLabelNight | "failed" | null = null;
  try {
    metaLabel = await runMetaLabelNight(db, { market: o.market, d: o.d, now: o.now });
  } catch (error) {
    shadowErrors.push(`metaLabel=${errorNote(error)}`);
    metaLabel = "failed";
  }
  // D-1869: the forward trial of the pre-open shadow pass (needs tonight's bars); reads stored rows only
  let preopenShadow: string | null = null;
  try {
    const t = await preopenTrialVerdict(db, {
      market: o.market,
      asOfD: o.d,
      calendar: o.calendar,
      now: o.now,
    });
    preopenShadow = t.state === "decided" ? t.verdict : `pending ${t.sessions}`;
  } catch (error) {
    shadowErrors.push(`preopenShadow=${errorNote(error)}`);
    preopenShadow = "failed";
  }
  // D-1872: the announcement-tone shadow (stores tonight's tone codes once) and its forward trial; stored rows only
  let toneShadow: string | null = null;
  try {
    const n = await runToneShadow(db, {
      market: o.market,
      d: o.d,
      calendar: o.calendar,
      params: o.params,
      now: o.now,
    });
    const t = await toneTrialVerdict(db, {
      market: o.market,
      asOfD: o.d,
      calendar: o.calendar,
      now: o.now,
    });
    toneShadow = `${n.positive} up ${n.negative} down, trial ${t.state === "decided" ? t.verdict : `pending ${t.sessions}`}`;
  } catch (error) {
    shadowErrors.push(`toneShadow=${errorNote(error)}`);
    toneShadow = "failed";
  }
  const blocked = countBlocks([...inputs, ...shortlist]);
  // D-1915: the night's health proof, last; a failure to store it leaves the night without a record, which reads Failed
  await storeHealth(
    db,
    o,
    {
      shortlistFailed: shortlistCount === -1,
      breaks:
        shared.loaded === null
          ? null
          : { codes: shared.loaded.codes.length, left: shared.loaded.left.size },
    },
    shadowErrors,
  );
  const noPicksLine =
    published > 0
      ? null
      : noPicksSentence({
          signals: inputs.length,
          shortlist: shortlistCount,
          blocked: countBlocks(inputs),
        });
  return {
    published,
    candidates: inputs.length,
    shortlist: shortlistCount,
    candidateMeasures: candidateCount,
    blocked,
    noPicksLine,
    tracking,
    checks,
    regime,
    universeScore,
    mlShadow,
    slResShadow,
    sl52hShadow,
    overnightGate,
    crashGate,
    turnoverBand,
    raiseFlag,
    shortMarket,
    industryMom,
    netCost,
    metaLabel,
    preopenShadow,
    toneShadow,
    shadowErrors,
  };
}
