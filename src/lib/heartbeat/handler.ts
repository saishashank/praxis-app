// GET /api/cron/heartbeat-morning and /heartbeat-evening handler (PLT-074). Opus reviews every line.
// Same shape as the watchdog route (src/lib/watchdog/handler.ts):
//   1. CRON_SECRET must be configured (>= 16 chars) or the answer is 503 before anything else;
//   2. the bearer is compared in constant time;
//   3. outside production it is a 200 no-op (staging never raises heartbeat incidents);
//   4. idempotent per Melbourne date: a finished check for `<job>:<date>` is not repeated;
//   4a. D-1932: a database that does not answer (or refuses reads, quota used up) sends one email per check and
//      day straight through the provider. From 27 to 31 Dec 2026 this route answered 503 and told nobody;
//   5. runs the checks, writes a run record, and opens an S2 incident once per problem kind.
// Every failure body is generic: no secret, URL or upstream text is returned or logged.
import { HOME_MARKET } from "@/lib/market/homeMarket.mjs";
import { OWNER_TZ } from "@/lib/market/profileCore.mjs";
import type { Client } from "@libsql/client";
import { finishRun, startRun } from "@/lib/runs/runRecord";
import { bearerMatches, isProduction, melbourneDate, type Env } from "@/lib/watchdog/handler";
import type { EmailProvider } from "@/lib/email/provider";
import {
  detectAsxTrip,
  detectAuditChain,
  detectDispatchAuth,
  detectDataQualityTwoNights,
  detectQuota,
  detectReviewMissing,
  type Detected,
} from "@/lib/incidents/detectors";
import { escalateIncidents } from "@/lib/incidents/escalate";
import { notifyIncident, type NotifyCtx } from "@/lib/incidents/notify";
import { sendTokensDue } from "@/lib/incidents/tokensDue";
import { dbFault, sendDbDown } from "@/lib/watchdog/script";
import { runChecks, type CheckResult } from "./checks";
import { openS2Once } from "./incidents";
import { heartbeatJob, type HeartbeatKind } from "./state";

export type Deps = {
  env: Env;
  mainDb: () => Client;
  /** Auth DB (audit_event, NFR-023). Absent = the chain check is skipped. */
  authDb?: () => Client;
  now: () => Date;
  /** Email provider and sleep for tests; production selects its own. */
  provider?: EmailProvider;
  sleep?: (ms: number) => Promise<void>;
};

const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * V1-I2 (D-772), R2-S1 (D-800): Vercel crons are fixed UTC and Hobby fires "anywhere within the scheduled
 * hour" (+0..59 min), so the evening check has a line per DST regime and a scheduled call (user agent
 * `vercel-cron`) is accepted by REGIME, not by a Melbourne clock window: the `?dst=aedt` lines run
 * whenever Melbourne is at UTC+11, the plain lines whenever it is at UTC+10; the other regime's line is
 * a 200 no-op. A manual call (no such agent) always runs. Exactly-once per night is `alreadyDone`.
 * Ordering with the 21:50 watchdog (D-801): both open the SAME stable incident kinds through
 * `notifyIncident` (one open incident per kind), so a heartbeat that fires after 21:50 only finds the
 * condition already open; neither order loses or doubles an alert.
 */
const CRON_AGENT = /^vercel-cron\//i;

/** Melbourne's UTC offset in minutes at `now` (660 in AEDT, 600 in AEST). */
export function melbourneOffsetMinutes(now: Date): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: OWNER_TZ,
    timeZoneName: "shortOffset",
  }).formatToParts(now);
  const name = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT+10";
  const m = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(name);
  if (!m) return 600; // threshold-ok: fail to AEST
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
}

/** True when a scheduled evening call belongs to the regime Melbourne is in now (R2-S1). */
export function eveningLineInRegime(url: string, now: Date): boolean {
  let aedtLine = false;
  try {
    aedtLine = new URL(url).searchParams.get("dst") === "aedt";
  } catch {
    // an unparsable URL is the plain (AEST) line
  }
  return melbourneOffsetMinutes(now) === (aedtLine ? 660 : 600); // threshold-ok: UTC offsets
}

const has = (v: string | undefined): v is string => typeof v === "string" && v.trim() !== "";
const MIN_SECRET_LENGTH = 16;

async function alreadyDone(db: Client, key: string): Promise<boolean> {
  // "final" = the check completed and was acted on (ok, or problems with every incident written).
  // A failed lookup stays retryable by a manual call the same day.
  const res = await db.execute({
    sql: `SELECT 1 FROM run_record WHERE concurrency_key = ?
          AND json_extract(details_json, '$.final') = 1 LIMIT 1`,
    args: [key],
  });
  return res.rows.length > 0;
}

async function runExtras(
  kind: HeartbeatKind,
  db: Client,
  now: Date,
  deps: Deps,
  notify: Omit<NotifyCtx, "db" | "now">,
): Promise<string[]> {
  const found: Detected[] = [];
  const safe = async (f: () => Promise<Detected[]>) => {
    try {
      found.push(...(await f()));
    } catch {
      // a detector that cannot read stays silent; the checks above still ran
    }
  };
  await safe(() => detectAsxTrip(db));
  await safe(() => detectQuota(db, now, deps.env));
  await safe(() => detectDispatchAuth(db, now));
  if (kind === "evening") {
    await safe(() => detectDataQualityTwoNights(db));
    await safe(() => detectReviewMissing(db, now));
    // NFR-023: the nightly verification of the audit hash chain (V1-S4).
    if (deps.authDb) await safe(() => detectAuditChain(deps.authDb!(), deps.env.PII_HASH_KEY));
  }
  const opened: string[] = [];
  for (const f of found) {
    try {
      const r = await notifyIncident(
        { ...notify, db, now: () => now },
        f.kind,
        f.severity,
        f.facts,
      );
      if (r.opened) opened.push(f.kind);
    } catch {
      // incident row could not be written; the next run finds the same condition
    }
  }
  if (kind === "evening") {
    try {
      await escalateIncidents({ ...notify, db, now: () => now });
    } catch {
      // retried by the next evening run
    }
    try {
      await sendTokensDue({ ...notify, db, now: () => now });
    } catch {
      // the key is per day; a manual re-run the same day sends it
    }
  }
  return opened;
}

export function createHeartbeatHandler(kind: HeartbeatKind, deps: Deps) {
  const job = heartbeatJob(kind);
  return async function handle(req: Request): Promise<Response> {
    try {
      const secret = deps.env.CRON_SECRET;
      if (!has(secret) || secret.length < MIN_SECRET_LENGTH) {
        return json(503, { error: "unavailable" });
      }
      if (!bearerMatches(req.headers.get("authorization"), secret)) {
        return json(401, { error: "unauthorized" });
      }
      if (!isProduction(deps.env)) return json(200, { skipped: "not production" });

      const now = deps.now();
      if (
        kind === "evening" &&
        CRON_AGENT.test(req.headers.get("user-agent") ?? "") &&
        !eveningLineInRegime(req.url, now)
      ) {
        return json(200, { skipped: "other regime" });
      }
      const date = melbourneDate(now);
      const key = `${job}:${date}`;
      const fault = await dbFault(() => deps.mainDb(), deps.sleep);
      if (fault !== null) {
        const email = await sendDbDown(deps.env, kind, now, deps.provider, fault);
        console.error(`heartbeat ${kind} ${date}: database ${fault}; email ${email}`);
        return json(503, { error: "unavailable" });
      }
      const db = deps.mainDb();
      if (await alreadyDone(db, key)) return json(200, { skipped: "already ran", date });

      const runId = await startRun(db, {
        job,
        market: HOME_MARKET,
        concurrencyKey: key,
        scheduledFor: date,
        now: now.toISOString(),
      });

      let checks: CheckResult | null;
      try {
        checks = await runChecks(kind, db, now);
      } catch {
        checks = null;
      }
      if (checks === null) {
        await finishRun(db, runId, {
          status: "failed",
          itemsProcessed: 0,
          errorSummary: "Check could not read the database.",
          details: { check: kind, status: "unknown", final: false },
        });
        return json(200, { status: "unknown", date });
      }

      const opened: string[] = [];
      const notifyCtx: Omit<NotifyCtx, "db" | "now"> = {
        env: deps.env,
        provider: deps.provider,
        sleep: deps.sleep,
      };
      let writeFailed = false;
      for (const p of checks.problems) {
        try {
          if (await openS2Once(db, p.kind, p.detail, now.toISOString(), notifyCtx, p.text)) {
            opened.push(p.kind);
          }
        } catch {
          writeFailed = true;
        }
      }
      // Detectors without a writer of their own, then (evening) the review record, escalation and
      // tokens due. A failure in any of them never fails the heartbeat run (M5 T11).
      const extra = await runExtras(kind, db, now, deps, notifyCtx);
      opened.push(...extra);
      const ok = checks.problems.length === 0;
      await finishRun(db, runId, {
        status: ok ? "success" : "failed",
        itemsProcessed: 1,
        ...(ok ? {} : { errorSummary: checks.problems.map((p) => p.text).join(" ") }),
        details: {
          check: kind,
          status: ok ? "ok" : "problems",
          sydneyDate: checks.date,
          problems: checks.problems.map((p) => p.kind),
          opened,
          notes: checks.notes,
          ...(writeFailed ? { incidentWriteFailed: true } : {}),
          final: !writeFailed,
        },
      });
      return json(200, { status: ok ? "ok" : "problems", date });
    } catch {
      return json(503, { error: "unavailable" });
    }
  };
}
