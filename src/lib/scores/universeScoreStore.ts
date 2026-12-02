// D-1867: the store of the nightly universe score (table universe_score, migration 0044, append-only).
// A rerun of the same night writes nothing new (INSERT OR IGNORE on the primary key market + d + code).
// Reads are bounded: one night, or the latest night of a few codes.
import type { Client } from "@libsql/client";
import { SCORE_VERSION, type ScoredCode } from "./universeScore";

type Db = Pick<Client, "execute" | "batch">;

const WRITE_CHUNK = 100; // threshold-ok: rows per write batch
const CODE_CHUNK = 200; // threshold-ok: codes per batched read

/** Stores the night's scores; returns how many rows were new (a rerun returns 0). */
export async function writeUniverseScores(
  db: Db,
  o: { market: string; d: string; scores: readonly ScoredCode[]; now: string },
): Promise<number> {
  let written = 0;
  for (let i = 0; i < o.scores.length; i += WRITE_CHUNK) {
    const part = o.scores.slice(i, i + WRITE_CHUNK);
    const res = await db.batch(
      part.map((s) => ({
        sql: `INSERT OR IGNORE INTO universe_score
                (market, d, code, score, factors_json, drivers_json, version, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          o.market,
          o.d,
          s.code,
          s.score,
          JSON.stringify(s.factors),
          JSON.stringify(s.drivers.map((x) => x.text)),
          SCORE_VERSION,
          o.now,
        ],
      })),
      "write",
    );
    written += res.reduce((n, r) => n + r.rowsAffected, 0);
  }
  return written;
}

export type StoredScore = {
  readonly code: string;
  readonly d: string;
  readonly score: number;
  readonly drivers: readonly string[];
};

const parseDrivers = (v: unknown): string[] => {
  try {
    const a: unknown = JSON.parse(String(v));
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
};

/** The latest stored score of one code on or before `asOfD` (null when none). One primary-key range read. */
export async function readLatestScore(
  db: Pick<Client, "execute">,
  o: { market: string; code: string; asOfD?: string },
): Promise<StoredScore | null> {
  const r = await db.execute({
    sql: `SELECT d, score, drivers_json FROM universe_score
          WHERE market = ? AND code = ? AND d <= ? ORDER BY d DESC LIMIT 1`,
    args: [o.market, o.code, o.asOfD ?? "9999-12-31"],
  });
  const x = r.rows[0];
  if (x === undefined) return null;
  return {
    code: o.code,
    d: String(x.d),
    score: Number(x.score),
    drivers: parseDrivers(x.drivers_json),
  };
}

/** The latest night's score of each listed code (codes in chunks of 200, one bounded read per chunk). */
export async function readLatestScores(
  db: Pick<Client, "execute">,
  o: { market: string; codes: readonly string[] },
): Promise<Map<string, StoredScore>> {
  const out = new Map<string, StoredScore>();
  if (o.codes.length === 0) return out;
  // the latest night with any score; a code without a score on that night shows none (never an old one)
  const last = await db.execute({
    sql: "SELECT MAX(d) AS d FROM universe_score WHERE market = ?",
    args: [o.market],
  });
  const d = last.rows[0]?.d;
  if (d === null || d === undefined) return out;
  for (let i = 0; i < o.codes.length; i += CODE_CHUNK) {
    const part = o.codes.slice(i, i + CODE_CHUNK);
    const r = await db.execute({
      sql: `SELECT code, score, drivers_json FROM universe_score
            WHERE market = ? AND d = ? AND code IN (${part.map(() => "?").join(", ")})`,
      args: [o.market, String(d), ...part],
    });
    for (const x of r.rows) {
      out.set(String(x.code), {
        code: String(x.code),
        d: String(d),
        score: Number(x.score),
        drivers: parseDrivers(x.drivers_json),
      });
    }
  }
  return out;
}
