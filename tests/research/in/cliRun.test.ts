// @vitest-environment node
// D-1912: the CLI commands end to end on a small synthetic bhavcopy folder (never real IN data). The look runs only
// inside a throw-away repo root whose prereg is hashed there; the real repository's look is spent.
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import {
  LOOK_RECORD,
  loadDays,
  main,
  PREREG_REL,
  PREREG_SHA_REL,
  RESULT_REL,
  sourceShas,
} from "@/lib/research/in/cli";
import { buildPanel } from "@/lib/research/in/bhavcopy";
import { cleanPanel } from "@/lib/research/in/clean";
import { SOURCE_FILES } from "@/lib/research/in/prereg";
import { dataReport } from "@/lib/research/in/report";

const REPO = process.cwd();
const tmp = mkdtempSync(path.join(tmpdir(), "d1912-run-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const HEADER =
  "SYMBOL,SERIES,OPEN,HIGH,LOW,CLOSE,LAST,PREVCLOSE,TOTTRDQTY,TOTTRDVAL,TIMESTAMP,TOTALTRADES,ISIN,";
const NAMES = 40;

/** Weekday sessions from 2018-11-12; deterministic prices; every name liquid (value 1e8 INR) and above INR 50. */
// Five special names after the 40 plain ones: a fund unit, a delisting, a 1:2 split, a 1:4 bonus (0.8) and a crash.
const FUND = NAMES;
const DELIST = NAMES + 1;
const SPLIT = NAMES + 2;
const BONUS = NAMES + 3;
const CRASH = NAMES + 4;
const ALL = NAMES + 5;
const EVENT_AT: Record<number, { s: number; ratio: number; qty: boolean }> = {
  [SPLIT]: { s: 330, ratio: 0.5, qty: true },
  [BONUS]: { s: 340, ratio: 0.8, qty: true },
  [CRASH]: { s: 350, ratio: 0.55, qty: false },
};

function writeBhav(dir: string, sessions: number): void {
  const close = Array.from({ length: ALL }, (_, i) => (i === SPLIT ? 300 : 100 + i));
  const qtyOf = Array.from({ length: ALL }, () => 1_000_000);
  const d = new Date(Date.UTC(2018, 10, 12));
  for (let s = 0; s < sessions; s++) {
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
    const iso = d.toISOString().slice(0, 10);
    const lines = [HEADER];
    for (let i = 0; i < ALL; i++) {
      if (i === DELIST && s >= 300) continue;
      const prev = close[i]!;
      const ev = EVENT_AT[i];
      const jump = ev && ev.s === s ? ev.ratio : 1;
      if (ev && ev.s === s && ev.qty) qtyOf[i] = Math.round(qtyOf[i]! / ev.ratio);
      const step = (1 + 0.01 * Math.sin(s * 0.37 + i * 1.3) + 0.0004 * ((i % 5) - 2)) * jump;
      const c = Math.round(prev * step * 100) / 100;
      const o = Math.round(prev * jump * (1 + 0.002 * Math.cos(s + i)) * 100) / 100;
      const hi = Math.max(o, c) + 0.5;
      const lo = Math.min(o, c) - 0.5;
      const qty = qtyOf[i]!;
      const sym = `S${String(i).padStart(2, "0")}`;
      const isin = i === FUND ? "INF000A01010" : `INE${String(i).padStart(3, "0")}A01010`;
      lines.push(
        `${sym},EQ,${o},${hi},${lo},${c},${c},${prev},${qty},${Math.round(qty * c)},X,10,${isin},`,
      );
      close[i] = c;
    }
    const yd = path.join(dir, iso.slice(0, 4));
    mkdirSync(yd, { recursive: true });
    writeFileSync(path.join(yd, `${iso}.csv`), lines.join("\n") + "\n");
    d.setUTCDate(d.getUTCDate() + 1);
  }
  // a holiday marker and an unreadable file
  writeFileSync(path.join(dir, "2019", "2019-01-26.csv.none"), "");
  writeFileSync(path.join(dir, "2019", "2019-01-27.csv"), "NOT,A,BHAVCOPY\n");
}

const BHAV = path.join(tmp, "bhav");
writeBhav(BHAV, 420);

function fakeRoot(name: string): string {
  const root = path.join(tmp, name);
  for (const f of SOURCE_FILES) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    cpSync(path.join(REPO, f), path.join(root, f));
  }
  mkdirSync(path.join(root, "docs/research/prereg"), { recursive: true });
  const text = JSON.stringify({ id: "D-1912", sources: sourceShas(root) }, null, 2) + "\n";
  writeFileSync(path.join(root, PREREG_REL), text);
  writeFileSync(
    path.join(root, PREREG_SHA_REL),
    `${createHash("sha256").update(text).digest("hex")}  D-1912.json\n`,
  );
  return root;
}

const run = async (argv: string[], deps = {}): Promise<{ code: number; out: string }> => {
  const lines: string[] = [];
  const code = await main(argv, { log: (l) => lines.push(l) }, deps);
  return { code, out: lines.join("\n") };
};

describe("D-1912 CLI on a synthetic folder", () => {
  it("loadDays reads sessions in date order, skips the holiday marker and reports the unreadable file", () => {
    const { days, skipped } = loadDays(BHAV);
    expect(days).toHaveLength(420);
    expect(days[0]!.d).toBe("2018-11-12");
    expect(skipped).toEqual(["2019-01-27.csv"]);
  });

  it("an empty panel reports zeros, not NaN", () => {
    const r = dataReport(cleanPanel(buildPanel([])), {
      isins: 0,
      entities: 0,
      bridgedEntities: 0,
      symbolChanges: 0,
    });
    expect(r.sessions).toBe(0);
    expect(r.firstSession).toBe("");
    expect(r.noFillShareAll).toBe(0);
    expect(r.noFillShareLiquid).toBe(0);
    expect(r.breakExcludedShareLiquid).toBe(0);
    expect(r.fundLiquidPerSessionMean).toBe(0);
  });

  it("data-report writes its file outside the repository", async () => {
    const out = path.join(tmp, "out-report");
    const r = await run(["data-report", "--bhavcopy", BHAV, "--out", out]);
    expect(r.code).toBe(0);
    const rep = JSON.parse(readFileSync(path.join(out, "d1912-data-report.json"), "utf8"));
    expect(rep.sessions).toBe(420);
    expect(rep.skippedFiles).toBe(1);
    expect(rep.entities).toBe(ALL);
    expect(rep.delisted).toBe(1);
    expect(rep.fundEntities).toBe(1);
    expect(rep.splitDetections).toBeGreaterThanOrEqual(1);
    expect(rep.breaks).toBeGreaterThanOrEqual(1);
  });

  it("placebo writes the primary rows and the extra-seed shares", async () => {
    const out = path.join(tmp, "out-placebo");
    const r = await run(["placebo", "--bhavcopy", BHAV, "--out", out, "--seeds", "2"]);
    expect([0, 1]).toContain(r.code);
    const res = JSON.parse(readFileSync(path.join(out, "d1912-placebo.json"), "utf8"));
    expect(res.primary).toHaveLength(6);
    expect(res.extraSeeds).toBe(2);
    expect(res.extraPassShare).toHaveLength(6);
    expect(r.code === 0).toBe(res.primaryPass);
  });

  it("turnover-au reads the angle files that exist and reports rank-only turnover", async () => {
    const dir = path.join(tmp, "angles");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "angles_2000.bin.gz"), encodeAngles(300, 40));
    const out = path.join(tmp, "out-turnover");
    const r = await run([
      "turnover-au",
      "--angles",
      dir,
      "--out",
      out,
      "--from",
      "2000",
      "--to",
      "2001",
    ]);
    expect(r.code).toBe(0);
    const res = JSON.parse(readFileSync(path.join(out, "d1912-au-turnover.json"), "utf8"));
    expect(res.sessions).toBe(300);
    expect(res.rows.map((x: { variant: string }) => x.variant)).toEqual(["V1", "V2", "V3"]);
  });

  it("an unknown command prints the usage; a missing option is an error", async () => {
    expect((await run(["nope"])).code).toBe(2);
    const r = await run(["data-report"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("--out is required");
  });

  it("the look in a throw-away root records itself, writes the result, and a second run is refused", async () => {
    const root = fakeRoot("look-root");
    const out = path.join(tmp, "out-look");
    const au = (parcel: number, tier: "U1" | "U2"): number =>
      (tier === "U1" ? 0.01 : 0.017) + 1 / parcel;
    const r = await run(
      ["look", "--bhavcopy", BHAV, "--out", out, "--root", root, "--i-am-the-one-look"],
      { auRoundTrip: au },
    );
    expect(r.code).toBe(0);
    const rec = JSON.parse(readFileSync(path.join(out, LOOK_RECORD), "utf8"));
    expect(rec.done).toBe(true);
    const res = JSON.parse(readFileSync(path.join(out, "D-1912.result.json"), "utf8"));
    expect(res.verdicts).toHaveLength(3);
    expect(res.reportOnly[0].netAtAuP6).toHaveLength(3);
    const again = await run([
      "look",
      "--bhavcopy",
      BHAV,
      "--out",
      out,
      "--root",
      root,
      "--i-am-the-one-look",
    ]);
    expect(again.code).toBe(2);
    expect(again.out).toContain("already recorded");
  });

  it("without an AU cost provider the AU lines are null; a committed result spends the look", async () => {
    const root = fakeRoot("look-root-2");
    const out = path.join(tmp, "out-look-2");
    const r = await run([
      "look",
      "--bhavcopy",
      BHAV,
      "--out",
      out,
      "--root",
      root,
      "--i-am-the-one-look",
    ]);
    expect(r.code).toBe(0);
    const res = JSON.parse(readFileSync(path.join(out, "D-1912.result.json"), "utf8"));
    expect(res.reportOnly[0].netAtAuP6).toBeNull();
    writeFileSync(path.join(root, RESULT_REL), "{}");
    const o2 = path.join(tmp, "out-look-3");
    const again = await run([
      "look",
      "--bhavcopy",
      BHAV,
      "--out",
      o2,
      "--root",
      root,
      "--i-am-the-one-look",
    ]);
    expect(again.code).toBe(2);
    expect(again.out).toContain("spent");
    expect(existsSync(path.join(o2, LOOK_RECORD))).toBe(false);
  });
});

/** A PXA1 angle file with `sessions` sessions and `codes` codes of A-D1-02 (same layout as the angleChunk test). */
function encodeAngles(sessions: number, codes: number): Buffer {
  const n = sessions * codes;
  const offsetsBytes = (sessions + 1) * 4;
  const codesBytes = n * 2;
  const codesAt = offsetsBytes;
  const rawAt = codesAt + codesBytes + ((4 - (codesBytes % 4)) % 4);
  const header = {
    magic: "PXA1",
    sessions: Array.from({ length: sessions }, (_, t) => ({
      t,
      d: `2000-${String(1 + (t % 12)).padStart(2, "0")}-01`,
    })),
    codes: Array.from({ length: codes }, (_, i) => `C${i}`),
    offsets: { byteOffset: 0, length: sessions + 1 },
    universeCodes: { byteOffset: codesAt, length: n },
    angles: [{ id: "A-D1-02", raw: [{ byteOffset: rawAt, length: n }] }],
  };
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const pad = (4 - (json.length % 4)) % 4;
  const data = Buffer.alloc(rawAt + n * 4);
  for (let t = 0; t <= sessions; t++) data.writeUInt32LE(t * codes, t * 4);
  for (let k = 0; k < n; k++) {
    data.writeUInt16LE(k % codes, codesAt + k * 2);
    const t = Math.floor(k / codes);
    const c = k % codes;
    data.writeFloatLE(0.5 + 0.5 * Math.sin(t * 0.05 + c * 0.7), rawAt + k * 4);
  }
  const head = Buffer.alloc(8);
  head.write("PXA1", 0, "ascii");
  head.writeUInt32LE(json.length, 4);
  return gzipSync(Buffer.concat([head, json, Buffer.alloc(pad), data]));
}
