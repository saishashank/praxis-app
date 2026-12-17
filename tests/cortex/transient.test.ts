// D-1901: which errors count as a dropped database request (the Cortex stage retries those only).
import { describe, expect, it } from "vitest";
import { isTransientNetworkError, networkCauseCode } from "@/lib/cortex/transient";

const withCode = (msg: string, code: string): Error => Object.assign(new Error(msg), { code });

describe("isTransientNetworkError", () => {
  it("is true for undici's fetch failed and for reset or timed-out sockets", () => {
    expect(isTransientNetworkError(new TypeError("fetch failed"))).toBe(true);
    const wrapped = new TypeError("fetch failed", {
      cause: withCode("other side closed", "UND_ERR_SOCKET"),
    });
    expect(isTransientNetworkError(wrapped)).toBe(true);
    expect(isTransientNetworkError(withCode("read", "ECONNRESET"))).toBe(true);
    expect(isTransientNetworkError(new Error("outer", { cause: withCode("x", "ETIMEDOUT") }))).toBe(
      true,
    );
  });

  it("is false for data and logic errors", () => {
    expect(
      isTransientNetworkError(new RangeError("the world ends on 2026-12-14, not 2026-12-15")),
    ).toBe(false);
    expect(isTransientNetworkError(withCode("UNIQUE constraint failed", "SQLITE_CONSTRAINT"))).toBe(
      false,
    );
    expect(isTransientNetworkError(new Error("cortex stage aborted (time box)"))).toBe(false);
    expect(isTransientNetworkError("fetch failed")).toBe(false);
    expect(isTransientNetworkError(null)).toBe(false);
  });
});

describe("networkCauseCode", () => {
  it("names the cause's fixed code, never a message", () => {
    const e = new TypeError("fetch failed", {
      cause: withCode("secret-ish text", "UND_ERR_SOCKET"),
    });
    expect(networkCauseCode(e)).toBe("UND_ERR_SOCKET");
    expect(networkCauseCode(withCode("x", "ECONNRESET"))).toBe("ECONNRESET");
    expect(networkCauseCode(new TypeError("fetch failed"))).toBeNull();
  });
});
