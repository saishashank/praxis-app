// @vitest-environment node
// The gate, the AU rank-only turnover, the chunk reader, the prereg draft. Synthetic data only; the look itself is never run.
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
import { readAngleRaw } from "@/lib/research/in/angleChunk";
import {
  auTurnover,
  checkLookGate,
  LOOK_RECORD,
  RESULT_REL,
  main,
  placeboRows,
  PREREG_REL,
  PREREG_SHA_REL,
  sourceShas,
  textSha,
} from "@/lib/research/in/cli";
import { cleanPanel } from "@/lib/research/in/clean";
import { buildPrereg, SOURCE_FILES } from "@/lib/research/in/prereg";
import { dataReport } from "@/lib/research/in/report";
import { auP6RoundTrip, auP6RoundTripPpm } from "../../../scripts/research/d1912/auCost";
import { COST_PROFILES } from "@/lib/arena/costs";
import { AU_TIERS } from "@/lib/market/seed/au/tickTable.mjs";
import { tierRoundTripPpm } from "@/lib/picks/netCost";
import { makeWorld, ROUND_TRIP_COST, VARIANTS } from "@/lib/research/in/engine";
import { path as walk, synthDates, synthEntity } from "./synth";

const REPO = process.cwd();
const tmp = mkdtempSync(path.join(tmpdir(), "d1912-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** A throw-away repo root holding copies of the hashed source files. */
function fakeRoot(name: string): string {
  const root = path.join(tmp, name);
  for (const f of SOURCE_FILES) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    cpSync(path.join(REPO, f), path.join(root, f));
  }
  mkdirSync(path.join(root, "docs/research/prereg"), { recursive: true });
  return root;
}

function writePrereg(root: string, sources: Record<string, string>, hash = true): string {
  const text = JSON.stringify({ id: "D-1912", sources }, null, 2) + "\n";
  writeFileSync(path.join(root, PREREG_REL), text);
  if (hash)
    writeFileSync(
      path.join(root, PREREG_SHA_REL),
      `${createHash("sha256").update(text).digest("hex")}  D-1912.json\n`,
    );
  return text;
}

describe("look gate", () => {
  const out = path.join(tmp, "out");
  mkdirSync(out, { recursive: true });
  it("refuses without the flag", () => {
    const root = fakeRoot("a");
    writePrereg(root, sourceShas(root));
    expect(checkLookGate({ root, out, flag: false })).toEqual({
      ok: false,
      reason: expect.stringContaining("--i-am-the-one-look"),
    });
  });
  it("refuses while the prereg or its hash file is missing", () => {
    const root = fakeRoot("b");
    expect(checkLookGate({ root, out, flag: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("does not exist"),
    });
    writePrereg(root, sourceShas(root), false);
    expect(checkLookGate({ root, out, flag: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("not hashed"),
    });
  });
  it("refuses a prereg that does not match its hash", () => {
    const root = fakeRoot("c");
    writePrereg(root, sourceShas(root));
    writeFileSync(
      path.join(root, PREREG_REL),
      readFileSync(path.join(root, PREREG_REL), "utf8") + " ",
    );
    expect(checkLookGate({ root, out, flag: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("sha256"),
    });
  });
  it("refuses when a hashed source file has changed", () => {
    const root = fakeRoot("d");
    writePrereg(root, sourceShas(root));
    const f = path.join(root, "src/lib/research/in/clean.ts");
    writeFileSync(f, readFileSync(f, "utf8") + "\n// edited after the hash\n");
    expect(checkLookGate({ root, out, flag: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("clean.ts"),
    });
  });
  it("needs --out, refuses a second look, and opens only when everything holds", () => {
    const root = fakeRoot("e");
    writePrereg(root, sourceShas(root));
    expect(checkLookGate({ root, out: undefined, flag: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("--out"),
    });
    const o = path.join(tmp, "out-e");
    mkdirSync(o, { recursive: true });
    expect(checkLookGate({ root, out: o, flag: true })).toEqual({ ok: true });
    writeFileSync(path.join(o, LOOK_RECORD), "{}");
    expect(checkLookGate({ root, out: o, flag: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("already recorded"),
    });
  });
  it("refuses for good once the verdict is committed, whatever --out is", () => {
    const root = fakeRoot("spent");
    writePrereg(root, sourceShas(root));
    const o = path.join(tmp, "out-spent");
    mkdirSync(o, { recursive: true });
    expect(checkLookGate({ root, out: o, flag: true })).toEqual({ ok: true });
    writeFileSync(path.join(root, RESULT_REL), "{}");
    expect(checkLookGate({ root, out: o, flag: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("spent"),
    });
  });
  it("a line-ending change alone does not break the source hash", () => {
    expect(textSha("a\r\nb\r\n")).toBe(textSha("a\nb\n"));
  });
  it("main refuses (exit 2) before reading any data, and writes no look record", async () => {
    const root = fakeRoot("f");
    const o = path.join(tmp, "out-f");
    const lines: string[] = [];
    const code = await main(
      ["look", "--bhavcopy", path.join(tmp, "no-such-dir"), "--out", o, "--root", root],
      {
        log: (l) => lines.push(l),
      },
    );
    expect(code).toBe(2);
    expect(lines.join("\n")).toContain("refused");
    expect(existsSync(path.join(o, LOOK_RECORD))).toBe(false);
  });
  it("main refuses --out inside the repository", async () => {
    const lines: string[] = [];
    const code = await main(["data-report", "--bhavcopy", tmp, "--out", path.join(REPO, "x-out")], {
      log: (l) => lines.push(l),
    });
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("outside the repository");
  });
});

describe("the hard rule, in the source", () => {
  const cliSrc = readFileSync(path.join(REPO, "src/lib/research/in/cli.ts"), "utf8");
  it("only the gated look loads lookScore, and only by a dynamic import", () => {
    const lines = cliSrc
      .split("\n")
      .filter((l) => l.includes("lookScore") && !l.trim().startsWith("//"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/await import\("\.\/lookScore"\)/);
    const runLook = cliSrc.slice(
      cliSrc.indexOf("async function runLook"),
      cliSrc.indexOf("// ---- main"),
    );
    expect(runLook).toContain('flag: "wx"'); // the record is created exclusively, before any value
    expect(runLook.indexOf('flag: "wx"')).toBeLessThan(runLook.indexOf("lookScore"));
  });
  it("no other module reads the A-D1-02 function", () => {
    for (const f of ["bhavcopy", "clean", "schedule", "engine", "report", "prereg", "angleChunk"]) {
      const s = readFileSync(path.join(REPO, `src/lib/research/in/${f}.ts`), "utf8");
      expect(s, f).not.toMatch(/from "[^"]*(angles\/d1|lookScore)"|import\(|highProximityOf\(/);
    }
  });
});

describe("placebo rows on a synthetic world", () => {
  it("runs the two rankings through all three variants", () => {
    const ents = Array.from({ length: 50 }, (_, i) =>
      synthEntity({ id: `E${i}`, closes: walk(500, 200, 0, 0.003, i) }),
    );
    const base = makeWorld(cleanPanel({ sessions: synthDates(500), entities: ents }));
    const w = { ...base, reviews: [260, 280, 300, 320, 340, 360, 380, 400, 420, 440, 460] };
    const rows = placeboRows(w, "seed");
    expect(rows).toHaveLength(6);
    expect(rows.map((r) => `${r.ranking}-${r.variant}`)).toEqual([
      "random-V1",
      "random-V2",
      "random-V3",
      "shuffled-V1",
      "shuffled-V2",
      "shuffled-V3",
    ]);
    for (const r of rows) expect(r.blocks).toBe(10);
  });
});

describe("AU rank-only turnover", () => {
  it("is computed from rank changes alone", () => {
    const codes = Array.from({ length: 60 }, (_, i) => `C${i}`);
    const sessions = Array.from({ length: 700 }, (_, s) => ({
      values: codes.map((c, i) => [c, i] as const), // a fixed ranking
      s,
    }));
    const rows = auTurnover(sessions);
    expect(rows.map((r) => r.variant)).toEqual(["V1", "V2", "V3"]);
    for (const r of rows) {
      expect(r.meanTurnoverAfterFirst).toBe(0);
      expect(r.meanTurnover).toBeGreaterThan(0);
      expect(r.reviews).toBe(Math.ceil((700 - 252) / 20));
    }
  });
});

describe("angle chunk reader (PXA1)", () => {
  function encode(): Buffer {
    const header = {
      magic: "PXA1",
      sessions: [
        { t: 0, d: "2000-01-04" },
        { t: 1, d: "2000-01-05" },
      ],
      codes: ["AAA", "BBB"],
      offsets: { byteOffset: 0, length: 3 },
      universeCodes: { byteOffset: 12, length: 3 },
      angles: [{ id: "A-D1-02", raw: [{ byteOffset: 20, length: 3 }] }],
    };
    const json = Buffer.from(JSON.stringify(header), "utf8");
    const pad = (4 - (json.length % 4)) % 4;
    const data = Buffer.alloc(32);
    [0, 2, 3].forEach((v, i) => data.writeUInt32LE(v, i * 4));
    [0, 1, 0].forEach((v, i) => data.writeUInt16LE(v, 12 + i * 2));
    [0.5, Number.NaN, 0.75].forEach((v, i) => data.writeFloatLE(v, 20 + i * 4));
    const head = Buffer.alloc(8);
    head.write("PXA1", 0, "ascii");
    head.writeUInt32LE(json.length, 4);
    return gzipSync(Buffer.concat([head, json, Buffer.alloc(pad), data]));
  }
  it("returns one angle's raw values per session and code, leaving NaN out", () => {
    const s = readAngleRaw(encode(), "A-D1-02");
    expect(s.map((x) => x.d)).toEqual(["2000-01-04", "2000-01-05"]);
    expect(s[0]!.values).toEqual([["AAA", 0.5]]); // the NaN of BBB is dropped
    expect(s[1]!.values).toEqual([["AAA", 0.75]]);
    expect(() => readAngleRaw(encode(), "A-D9-99")).toThrow();
  });
});

describe("data report and cost lines", () => {
  it("counts rows, events, breaks and exclusion shares on a synthetic panel", () => {
    const base = walk(500, 100, 0, 0.003);
    const ents = [
      synthEntity({ id: "A", closes: base }),
      synthEntity({ id: "B", closes: base.map((c, i) => (i >= 300 ? c * 0.5 : c)) }),
      synthEntity({ id: "C", closes: base.slice(0, 200) }),
    ];
    const p = cleanPanel({ sessions: synthDates(500), entities: ents });
    const r = dataReport(p, { isins: 3, entities: 3, bridgedEntities: 0, symbolChanges: 0 });
    expect(r.sessions).toBe(500);
    expect(r.rows).toBe(1200);
    expect(r.breaks).toBe(1);
    expect(r.liquidBreaks).toBe(1);
    expect(r.liquidBreaksDown).toBe(1);
    expect(r.factorEventsConsecutive + r.factorEventsAfterGap).toBe(r.factorEvents);
    expect(r.delisted).toBe(1);
    expect(r.breakExcludedShareLiquid).toBeGreaterThan(0);
    expect(r.byYear.reduce((a, y) => a + y.sessions, 0)).toBe(500);
    expect(r.byYear[0]!.rowsPerSession.max).toBe(3);
  });
  it("the AU P6 provider equals the picks module's tierRoundTripPpm", () => {
    for (const parcel of [500, 1000, 2000])
      for (const tier of ["U1", "U2"] as const)
        expect(auP6RoundTripPpm(parcel, tier)).toBe(
          tierRoundTripPpm({
            profile: COST_PROFILES.P6,
            tier,
            advMicro: tier === "U1" ? AU_TIERS.u1.advMicro : AU_TIERS.u2.advMicro,
            parcelMicro: BigInt(parcel) * 1_000_000n,
            priceMicro: 5_000_000n,
          }),
        );
  });
  it("AU P6 round-trip falls with the parcel and rises from U1 to U2", () => {
    const a = auP6RoundTrip(500, "U1");
    const b = auP6RoundTrip(2000, "U1");
    expect(a).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(0);
    expect(auP6RoundTrip(500, "U2")).toBeGreaterThanOrEqual(a);
  });
});

describe("prereg draft", () => {
  const draft = buildPrereg({
    sources: sourceShas(REPO),
    placebo: { primaryPass: true },
    dataReport: { sessions: 1 },
    auTurnover: { rows: [] },
  }) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  it("states the constants the code uses and the required statements", () => {
    expect(draft.family.variants).toEqual(
      VARIANTS.map((v) => ({ id: v.id, exitBelow: v.exitBelow, minHoldSessions: v.minHold })),
    );
    expect(draft.statistic.cost.roundTrip).toBe(ROUND_TRIP_COST);
    const text = JSON.stringify(draft);
    for (const needle of [
      "chosen knowing D-1906",
      "Price return only",
      "India estimate, not an AU one",
      "not AU proof",
      "before hashing, never during or after the look",
      "ranks well in AU; profit after cost shown in India only, not proven in AU",
      "PREVCLOSE-implied dividends removed",
      "at most 10 % of the book",
    ])
      expect(text).toContain(needle);
    expect(Object.keys(draft.sources)).toEqual([...SOURCE_FILES]);
  });
  it("the prereg command writes the draft and never the hash file", async () => {
    const root = fakeRoot("g");
    const files = ["placebo", "report", "turnover"].map((n) => {
      const f = path.join(tmp, `${n}.json`);
      writeFileSync(f, JSON.stringify({ n }));
      return f;
    });
    const code = await main(
      [
        "prereg",
        "--placebo",
        files[0]!,
        "--report",
        files[1]!,
        "--turnover",
        files[2]!,
        "--root",
        root,
      ],
      { log: () => {} },
    );
    expect(code).toBe(0);
    expect(existsSync(path.join(root, PREREG_REL))).toBe(true);
    expect(existsSync(path.join(root, PREREG_SHA_REL))).toBe(false);
  });
  it("the committed prereg, once hashed, still matches its hash and sources", () => {
    const sha = path.join(REPO, PREREG_SHA_REL);
    if (!existsSync(sha)) return; // a draft: nothing is frozen yet
    const text = readFileSync(path.join(REPO, PREREG_REL), "utf8");
    expect(textSha(text)).toBe(readFileSync(sha, "utf8").trim().split(/\s+/)[0]);
    const frozen = (JSON.parse(text) as { sources: Record<string, string> }).sources;
    const now = sourceShas(REPO);
    for (const file of SOURCE_FILES) expect(frozen[file]).toBe(now[file]);
    const gate = checkLookGate({ root: REPO, out: path.join(tmp, "unused"), flag: true });
    if (existsSync(path.join(REPO, RESULT_REL)))
      expect(gate).toMatchObject({ ok: false, reason: expect.stringContaining("spent") });
    else expect(gate).toEqual({ ok: true });
  });
});
