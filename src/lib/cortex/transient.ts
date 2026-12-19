// D-1901: a dropped database request on the runner (the libsql client's HTTP `fetch failed`, a reset socket) is a
// transient fault: the Cortex stage reads and writes again rather than losing the night. Six nights in Dec 2026
// (2, 3, 7, 8, 11, 15) lost their Cortex night to one such request, and the learning the evening after had no
// features to score. Only network faults count: a data or logic error fails at once, as before.

/** Node / undici codes of a connection that failed before or while a request was answered. */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
]);

const codeOf = (e: unknown): string | null => {
  if (typeof e !== "object" || e === null) return null;
  const c = (e as { code?: unknown }).code;
  return typeof c === "string" ? c : null;
};

/** The fixed code of a network error (its own or its cause's), when it has one; never any data. */
export function networkCauseCode(e: unknown): string | null {
  const own = codeOf(e);
  if (own !== null && TRANSIENT_CODES.has(own)) return own;
  const cause = e instanceof Error ? e.cause : undefined;
  const c = codeOf(cause);
  return c !== null && /^[A-Z][A-Z0-9_]{1,39}$/.test(c) ? c : null; // threshold-ok: code width
}

/** True for a dropped request (`fetch failed`, a reset or timed-out socket), at any depth of `cause`. */
export function isTransientNetworkError(e: unknown, depth = 0): boolean {
  if (depth > 4 || typeof e !== "object" || e === null) return false; // threshold-ok: cause chain depth
  const code = codeOf(e);
  if (code !== null && TRANSIENT_CODES.has(code)) return true;
  if (e instanceof Error) {
    if (e.name === "TypeError" && e.message === "fetch failed") return true;
    if (/\bfetch failed\b/.test(e.message) && e.cause !== undefined) return true;
    return isTransientNetworkError(e.cause, depth + 1);
  }
  return false;
}

type Stmt = string | { readonly sql: string };
const sqlOf = (s: Stmt): string => (typeof s === "string" ? s : s.sql);
/** A statement that only reads (SELECT / WITH ... SELECT / PRAGMA): safe to send again. */
export const isReadSql = (s: Stmt): boolean => /^\s*(select|with|pragma)\b/i.test(sqlOf(s));

/**
 * D-1902: the same client whose READ requests (`execute` of a read statement, `batch` of only read
 * statements) are sent again after a dropped request, up to `tries` times with a growing pause. Writes
 * pass through untouched (a write the server may have applied is never sent twice).
 */
export function withReadRetry<
  C extends {
    execute: (...a: never[]) => Promise<unknown>;
    batch: (...a: never[]) => Promise<unknown>;
  },
>(
  db: C,
  tries = 5,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): C {
  const again = async <T>(read: boolean, f: () => Promise<T>): Promise<T> => {
    for (let i = 1; ; i += 1) {
      try {
        return await f();
      } catch (e) {
        if (!read || i >= tries || !isTransientNetworkError(e)) throw e;
        await sleep(1_000 * i); // threshold-ok: one more second per retry
      }
    }
  };
  return new Proxy(db, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (prop === "execute" && typeof v === "function") {
        return (...a: unknown[]) =>
          again(isReadSql(a[0] as Stmt), () =>
            (v as (...x: unknown[]) => Promise<unknown>).apply(target, a),
          );
      }
      if (prop === "batch" && typeof v === "function") {
        return (...a: unknown[]) =>
          again(Array.isArray(a[0]) && (a[0] as Stmt[]).every(isReadSql), () =>
            (v as (...x: unknown[]) => Promise<unknown>).apply(target, a),
          );
      }
      return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(target) : v;
    },
  });
}
