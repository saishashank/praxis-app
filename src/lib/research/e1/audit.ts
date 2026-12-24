// D-1923: the planted-event audit of the vendor's ex-dates (design 3.9, as D-1903 did): seven large names, ex-dates a
// person can check against the companies' own announcements. These dates were written from public knowledge, NOT copied
// from the extract (a copy would audit nothing). A mismatch is either a vendor error or an error in this list: a person
// checks the announcement before any date here is changed. Dates only; no price is read.
// Corrected 22 Dec 2026, before any value existed: six remembered dates were wrong and the stored ones right, each
// confirmed on the company's own notice (CBA FY23 profit announcement; NAB dividend payment history; Wesfarmers
// Appendix 3A.1 notices of 15 Feb 2023, 24 Aug 2023, 22 Feb 2024 and 28 Aug 2024).
import { readFileSync } from "node:fs";
import path from "node:path";
import { exDates } from "./data";

export const AUDIT_EXPECTED: Readonly<Record<string, readonly string[]>> = {
  CBA: ["2023-02-22", "2023-08-16", "2024-02-21", "2024-08-21", "2025-02-19"],
  WBC: ["2023-05-11", "2023-11-09", "2024-05-09", "2024-11-07"],
  NAB: ["2023-11-14", "2024-05-07", "2024-11-12"],
  TLS: ["2023-03-01", "2023-08-30", "2024-02-28", "2024-08-28"],
  WES: ["2023-02-20", "2023-08-30", "2024-02-20", "2024-09-03"],
  BHP: ["2023-03-09", "2023-09-07", "2024-03-07", "2024-09-12", "2025-03-06"],
  RIO: ["2023-03-09", "2023-08-10", "2024-03-07", "2024-08-15", "2025-03-06"],
};

export type AuditRow = {
  readonly code: string;
  readonly expected: string;
  readonly found: boolean;
  /** The nearest stored ex-date, or null when the code has none. */
  readonly nearest: string | null;
};

export type AuditResult = {
  readonly pass: boolean;
  readonly matched: number;
  readonly total: number;
  readonly rows: readonly AuditRow[];
};

const day = (d: string): number => Date.parse(`${d}T00:00:00Z`);

export function runAudit(
  dir: string,
  expected: Readonly<Record<string, readonly string[]>> = AUDIT_EXPECTED,
): AuditResult {
  const rows: AuditRow[] = [];
  for (const [code, wanted] of Object.entries(expected)) {
    let stored: string[] = [];
    try {
      stored = exDates(JSON.parse(readFileSync(path.join(dir, "yahoo", `${code}.json`), "utf8")));
    } catch {
      // a missing file reads as no stored date: every expected date is then not found
    }
    for (const d of wanted) {
      let nearest: string | null = null;
      for (const s of stored)
        if (nearest === null || Math.abs(day(s) - day(d)) < Math.abs(day(nearest) - day(d)))
          nearest = s;
      rows.push({ code, expected: d, found: nearest === d, nearest });
    }
  }
  const matched = rows.filter((r) => r.found).length;
  return { pass: rows.length > 0 && matched === rows.length, matched, total: rows.length, rows };
}
