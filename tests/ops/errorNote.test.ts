import { describe, expect, it } from "vitest";
import { errorNote } from "@/lib/ops/errorNote";
import { ForwardLedgerError, NeedBars } from "@/lib/agents/forwardLedger";
import { LookAheadError } from "@/lib/arena/marketData";

describe("errorNote (D-1899): log-safe, fixed parts only", () => {
  it("gives the class and a lower-case phrase, digits as #", () => {
    expect(errorNote(new RangeError("division by zero"))).toBe("RangeError(division by zero)");
    expect(errorNote(new RangeError("no trading day within 30 days after 2026-12-25"))).toBe(
      "RangeError(no trading day within # days after #-#-#)",
    );
  });

  it("drops the value after the first colon", () => {
    expect(errorNote(new RangeError("bad published_at: 2026-12-02Tjunk"))).toBe(
      "RangeError(bad published_at)",
    );
    expect(errorNote(new LookAheadError("2026-12-03", "2026-12-02"))).toBe(
      "LookAheadError(look-ahead refused)",
    );
  });

  it("keeps a plain error code, never a stock code", () => {
    expect(errorNote(new ForwardLedgerError("no_inputs", "no family inputs for 2026-12-01"))).toBe(
      "ForwardLedgerError:no_inputs(no family inputs for #-#-#)",
    );
    // NeedBars carries the stock code in `code` and in the message: neither is logged
    expect(errorNote(new NeedBars("BHP"))).toBe("NeedBars");
    const driver = Object.assign(new Error("SERVER_ERROR: https://db.example/x?token=abc"), {
      name: "LibsqlError",
      code: "SERVER_ERROR",
    });
    expect(errorNote(driver)).toBe("LibsqlError:SERVER_ERROR");
  });

  it("drops a message with upper-case text, a URL or a title", () => {
    expect(errorNote(new Error("Company ABC Full Year Results"))).toBe("Error");
    expect(errorNote(new Error("fetch failed https://x.y/z"))).toBe("Error(fetch failed https)");
    expect(errorNote("a string")).toBe("unknown");
    const odd = new Error("x");
    odd.name = "bad name with spaces";
    expect(errorNote(odd)).toBe("Error(x)");
  });

  it("D-1930: names the network code of the cause, and nothing else of it", () => {
    const failed = (cause: unknown) => new TypeError("fetch failed", { cause });
    const coded = (code: unknown) => Object.assign(new Error("read ECONNRESET 10.0.0.1"), { code });
    expect(errorNote(failed(coded("ECONNRESET")))).toBe("TypeError(fetch failed)[ECONNRESET]");
    expect(errorNote(failed(coded("UND_ERR_SOCKET")))).toBe(
      "TypeError(fetch failed)[UND_ERR_SOCKET]",
    );
    for (const c of ["BHP", "https://x.y", 42, undefined])
      expect(errorNote(failed(coded(c)))).toBe("TypeError(fetch failed)");
    expect(errorNote(failed(undefined))).toBe("TypeError(fetch failed)");
  });
});
