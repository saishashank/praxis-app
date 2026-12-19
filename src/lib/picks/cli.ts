// Command-line entry of the nightly picks phase (AGT-113, ARN-095; D-181). Started by the nightly
// orchestrator script scripts/arena/signals.mjs after its own run, through a separate bundle, so no
// arena, ranking or learning module imports this folder (tests/picks/isolation.test.ts): picks are
// published from the night's results and never read back by them.
//
//   picks [--date YYYY-MM-DD] [--phase all|picks|...]
//
// It runs only for a phase that includes the review (all, 3) or for `picks` alone, only in full
// mode, and only when batch 3 succeeded for the session (`arena-3:<market>:<d>`); otherwise it says
// why and writes nothing. Idempotent: a re-run of the same night writes nothing new.
// env: TURSO_MAIN_URL, TURSO_MAIN_TOKEN. Output: statuses and counts only.
// Exit codes: 0 success or expected skip, 1 failed.
import type { Client } from "@libsql/client";
import { scriptDb } from "@/lib/db/scriptClient.mjs";
import { reviewKey } from "@/lib/agents/batch3";
import { loadAgentParams } from "@/lib/agents/params";
import { loadCalendar } from "@/lib/arena/closeBooks";
import { marketDate } from "@/lib/data/calendar";
import { cortexLearnNight } from "@/lib/cortex/learn/stage";
import { runDailyLearning, type DailyLearningResult } from "@/lib/learning/daily";
import { candidateTally } from "./candidates";
import { pickHooks } from "./dailyHooks";
import { formatSkips } from "./generate";
import { runPicksNight } from "./nightly";
import { recordPicksNight } from "./noPicks";
import { runPickPortfolio } from "./portfolioStore";
import { resolveCliMarket } from "@/lib/arena/marketFlag";
import { loadProfile } from "@/lib/market/profile";
import { errorNote } from "@/lib/ops/errorNote";

const PHASES_WITH_PICKS = ["all", "3", "picks"];

export type PicksCliDeps = {
  readonly openDb?: (url: string, token: string | undefined) => Client;
  readonly nowMs?: () => number;
  readonly out?: (line: string) => void;
};

const has = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function flag(args: readonly string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 && has(args[i + 1]) ? args[i + 1] : null;
}

export async function picksMain(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  deps: PicksCliDeps = {},
): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const nowMs = deps.nowMs ?? Date.now;
  const phase = flag(argv, "--phase") ?? "all";
  if (!PHASES_WITH_PICKS.includes(phase) || argv.includes("--replay")) return 0;
  const url = env.TURSO_MAIN_URL;
  if (!has(url)) {
    out("arena-picks: failed (database not configured)");
    return 1;
  }
  let db: Client;
  try {
    const open = deps.openDb ?? ((u, t) => scriptDb({ url: u, token: t }));
    db = open(url, has(env.TURSO_MAIN_TOKEN) ? env.TURSO_MAIN_TOKEN : undefined);
  } catch {
    out("arena-picks: failed (cannot open database)");
    return 1;
  }
  try {
    const chosen = await resolveCliMarket(db, argv);
    if (!chosen.ok) {
      out(`arena-picks: ${chosen.line}`);
      return 2;
    }
    const market = chosen.market;
    const tz = (await loadProfile(db, market)).tz!;
    const d = flag(argv, "--date") ?? marketDate(new Date(nowMs()), tz);
    const mode = await db.execute({
      sql: "SELECT mode FROM market WHERE code = ?",
      args: [market],
    });
    // Not in full mode: batch 2b has already said so (data_only_guard); nothing to add.
    if (mode.rows.length === 0 || String(mode.rows[0].mode) !== "full") return 0;
    const reviewed = await db.execute({
      sql: `SELECT 1 FROM run_record WHERE concurrency_key = ? AND status IN ('success', 'degraded')`,
      args: [reviewKey(market, d)],
    });
    if (reviewed.rows.length === 0) {
      out(`arena-picks ${market} ${d}: skipped (no reviewed night)`);
      return 0;
    }
    const params = await loadAgentParams(db);
    const p = await runPicksNight(db, {
      market: market,
      d,
      params,
      calendar: await loadCalendar(db, market),
      now: new Date(nowMs()).toISOString(),
      // D-1856: the Owner's dated rerun keeps the published picks and adds strategy picks after them
      appendAfterPublished: argv.includes("--rerun"),
    });
    if (p.appended !== undefined) {
      out(
        `arena-picks ${market} ${d}: rerun_append kept=${p.appended.kept} added=${p.appended.added}` +
          ` skipped=${formatSkips(p.appended.skipped)}`,
      );
    }
    const t = p.tracking;
    out(
      `arena-picks ${market} ${d}: published=${p.published} candidates=${p.candidates}` +
        ` bought=${t.bought} missed=${t.missed} closed=${t.closed} open=${t.open}` +
        ` checked=${p.checks.checked} withdrawn=${p.checks.withdrawn} shortlist=${p.shortlist}` +
        ` candidate=${p.candidateMeasures}`,
    );
    // D-1899: why a shadow step failed (fixed codes only), so a "failed" line below can be diagnosed
    if (p.shadowErrors !== undefined && p.shadowErrors.length > 0) {
      out(`arena-shadow-errors ${market} ${d}: ${p.shadowErrors.join(" ")}`);
    }
    // D-1867: the universe score of the night (no line when it did not run; a failure is reported and never stops the picks)
    if (p.universeScore === "failed") {
      out(`arena-score ${market} ${d}: failed`);
    } else if (p.universeScore !== undefined && p.universeScore !== null) {
      const u = p.universeScore;
      out(
        `arena-score ${market} ${d}: scored=${u.scored} short_history=${u.left.short_history}` +
          ` price_break=${u.left.price_break} written=${u.written} trial=${u.trial}`,
      );
    }
    // D-1868: the machine-learning ranker in shadow (same rule: a failure is reported, never stops the picks)
    if (p.mlShadow === "failed") {
      out(`arena-ml ${market} ${d}: failed`);
    } else if (p.mlShadow !== undefined && p.mlShadow !== null) {
      const m = p.mlShadow;
      out(
        `arena-ml ${market} ${d}: variant=${m.variant} scored=${m.scored} train_dates=${m.trainDates}` +
          ` train_rows=${m.trainRows} written=${m.written} trial=${m.trial}`,
      );
    }
    // D-1908: the SL.52h shadow and its e-process trial (nothing live reads it)
    if (p.sl52hShadow === "failed") {
      out(`arena-sl52h ${market} ${d}: failed`);
    } else if (p.sl52hShadow !== undefined && p.sl52hShadow !== null) {
      const s = p.sl52hShadow;
      out(
        `arena-sl52h ${market} ${d}: selected=${s.selected} written=${s.written} trial=${s.trial}`,
      );
    }
    // D-1869: the pre-open shadow pass's forward trial (nothing live reads it)
    if (
      p.preopenShadow !== undefined &&
      p.preopenShadow !== null &&
      p.preopenShadow !== "pending 0" // nothing collected yet: no line (the stored rows show a missing feed)
    ) {
      out(`arena-preopen-shadow ${market} ${d}: trial=${p.preopenShadow}`);
    }
    if (p.noPicksLine !== null) {
      out(
        `arena-picks ${market} ${d}: no_picks blocked=${JSON.stringify(p.blocked)} ${p.noPicksLine}`,
      );
    }
    // OPS-110: the night's outcome and its plain-words reason, for Home and the Evening Review
    try {
      await recordPicksNight(db, {
        market: market,
        d,
        now: new Date(nowMs()).toISOString(),
        published: p.published,
        candidates: p.candidates,
        shortlist: p.shortlist,
        blocked: p.blocked,
        line: p.noPicksLine,
      });
    } catch {
      out(`arena-picks ${market} ${d}: outcome row not stored`);
    }
    // D-950: the three My portfolio practice portfolios, rebuilt after the picks; a failure never stops them
    try {
      const f = await runPickPortfolio(db, { market, d });
      const each = Object.entries(f)
        .map(([p, r]) => `${p}=${r.trades}/${r.open}/${r.days}/${r.splits}/${r.skipped}`)
        .join(" ");
      out(`arena-portfolio ${market} ${d}: trades/open/days/splits/skipped ${each}`);
    } catch (error) {
      out(
        `arena-portfolio ${market} ${d}: failed (${error instanceof Error ? error.name : "unknown"})`,
      );
    }
    // D-921: the daily learning loop, after the picks and the portfolio; a failure never stops them
    let night: DailyLearningResult["night"];
    let calendar: Awaited<ReturnType<typeof loadCalendar>> = [];
    try {
      calendar = await loadCalendar(db, market);
      const l = await runDailyLearning(db, {
        market: market,
        d,
        calendar,
        now: new Date(nowMs()).toISOString(),
        hooks: pickHooks,
      });
      night = l.night;
      out(
        `arena-learning ${market} ${d}: movers=${l.movers} lessons=${l.lessons} improvements=${l.improvements} hypotheses=${l.hypotheses}`,
      );
    } catch (error) {
      out(`arena-learning ${market} ${d}: failed (${errorNote(error)})`);
    }
    // D-923: the learning Cortex's scorecard, on the daily loop's World; a failure never stops the picks
    try {
      // D-983: the candidate picks' finished results, evidence words of their measures only
      const candidatePicks =
        night === undefined
          ? undefined
          : await candidateTally(db, market, d).catch(() => undefined);
      const c =
        night === undefined
          ? null
          : await cortexLearnNight(db, {
              market,
              d,
              calendar,
              world: night.world,
              movers: night.movers,
              now: new Date(nowMs()).toISOString(),
              cutoffHhmm: params.decisionCutoff,
              ...(candidatePicks === undefined ? {} : { candidatePicks }),
            });
      out(
        c === null
          ? `arena-cortex-learn ${market} ${d}: skipped (no daily learning tonight)`
          : `arena-cortex-learn ${market} ${d}: angles=${c.numbers.angles} rows=${c.numbers.rows} next_day_right=${c.numbers.nextDayRight}/${c.numbers.nextDayOf} data_breaks=${c.numbers.dataBreaks}` +
              (c.numbers.learner === undefined
                ? ""
                : ` learner_generation=${c.numbers.learner.generation} leader=${c.numbers.learner.leader} checkpoint=${c.numbers.learner.checkpoint ? 1 : 0} actions=${c.numbers.learner.actions.length}`) +
              (c.numbers.trial === undefined
                ? ""
                : ` trial_angles=${c.numbers.trial.angles} trial_rows=${c.numbers.trial.rows} trial_next_day_right=${c.numbers.trial.nextDayRight}/${c.numbers.trial.nextDayOf}`) +
              (c.numbers.learnerError === undefined
                ? ""
                : ` learner_failed=${c.numbers.learnerError}`),
      );
    } catch (error) {
      out(`arena-cortex-learn ${market} ${d}: failed (${errorNote(error)})`);
    }
    return 0;
  } catch (error) {
    out(
      `arena-picks: failed (unexpected error ${error instanceof Error ? error.name : "unknown"})`,
    );
    return 1;
  } finally {
    db.close();
  }
}
