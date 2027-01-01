// The `fetch` of every script's database client (D-1930). A long calculation blocks the event loop (the Cortex
// night, the ML training, a replay), and the server closes the idle connection meanwhile. Node only notices once
// the loop turns again, so a request sent straight after the calculation goes out on the dead socket and fails
// with `fetch failed` (ECONNRESET, UND_ERR_SOCKET; seen before as D-198 and D-883). Running the step again (D-1901)
// repeats the calculation and so the fault: every lost Cortex night since 18 Dec 2026 failed all three tries.
//
// After an idle gap this wrapper lets the loop turn once, so closed sockets leave the pool, and then sends a
// harmless GET (the protocol version check the client itself makes: no SQL, no token, no rows read) until one is
// answered. The real request follows on a live connection. The real request itself is never sent twice.

/** A gap since the last request after which the connection may be gone. */
export const IDLE_MS = 2_000;
/** Long enough for Node to process the close events that queued up during the calculation. */
export const SETTLE_MS = 50;
const PROBES = 3;
const PROBE_TIMEOUT_MS = 5_000;

/**
 * @param {{ fetchImpl?: typeof fetch, nowMs?: () => number, sleep?: (ms: number) => Promise<void> }} [deps]
 * @returns {typeof fetch}
 */
export function idleSafeFetch(deps = {}) {
  const send = deps.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const nowMs = deps.nowMs ?? Date.now;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  /** @type {number | null} */
  let last = null;
  /** @type {Promise<void> | null} one revival at a time: parallel requests wait for the same one */
  let reviving = null;

  const revive = async (url) => {
    await sleep(SETTLE_MS);
    for (let i = 1; i <= PROBES; i += 1) {
      try {
        const res = await send(new URL("/v3-protobuf", url).href, {
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        await res.arrayBuffer(); // the socket returns to the pool only when the body is read
        return;
      } catch {
        // a dead socket left the pool with this failure; the real request reports a lasting fault itself
        if (i < PROBES) await sleep(SETTLE_MS * i);
      }
    }
  };

  return async (input, init) => {
    if (reviving === null && last !== null && nowMs() - last > IDLE_MS) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      reviving = revive(url).finally(() => {
        last = nowMs();
        reviving = null;
      });
    }
    if (reviving !== null) await reviving;
    try {
      return await send(input, init);
    } finally {
      last = nowMs();
    }
  };
}
