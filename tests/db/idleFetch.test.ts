// @vitest-environment node
// D-1930: a long calculation blocks the event loop, the server closes the idle connection, and the next database
// request used to fail with `fetch failed` (every lost Cortex night since 18 Dec 2026, and the ML shadow with it).
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { IDLE_MS, SETTLE_MS, idleSafeFetch } from "@/lib/db/idleFetch.mjs";

const ok = () => new Response("ok");
type Call = { url: string; method: string };

function rig(fail: (c: Call, n: number) => boolean = () => false) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const clock = { ms: 0 };
  const f = idleSafeFetch({
    nowMs: () => clock.ms,
    sleep: async (ms) => void sleeps.push(ms),
    fetchImpl: (async (input: Request | string, init?: RequestInit) => {
      const c =
        typeof input === "string"
          ? { url: input, method: init?.method ?? "GET" }
          : { url: input.url, method: input.method };
      calls.push(c);
      if (fail(c, calls.length)) throw new TypeError("fetch failed");
      return ok();
    }) as typeof fetch,
  });
  const post = () =>
    f(new Request("https://db.example.test/v3-protobuf/pipeline", { method: "POST", body: "x" }));
  return { calls, sleeps, clock, post };
}

describe("idleSafeFetch", () => {
  it("sends a request straight on while the connection is in use", async () => {
    const r = rig();
    await r.post();
    r.clock.ms += IDLE_MS;
    await r.post();
    expect(r.calls.map((c) => c.method)).toEqual(["POST", "POST"]);
    expect(r.sleeps).toEqual([]);
  });

  it("after an idle gap it settles and probes before the request, once", async () => {
    const r = rig();
    await r.post();
    r.clock.ms += IDLE_MS + 1;
    await r.post();
    await r.post();
    expect(r.calls).toEqual([
      { url: "https://db.example.test/v3-protobuf/pipeline", method: "POST" },
      { url: "https://db.example.test/v3-protobuf", method: "GET" },
      { url: "https://db.example.test/v3-protobuf/pipeline", method: "POST" },
      { url: "https://db.example.test/v3-protobuf/pipeline", method: "POST" },
    ]);
    expect(r.sleeps).toEqual([SETTLE_MS]);
  });

  it("a dead connection costs a probe, never the request", async () => {
    const r = rig((c, n) => c.method === "GET" && n === 2);
    await r.post();
    r.clock.ms += IDLE_MS + 1;
    await expect(r.post()).resolves.toBeInstanceOf(Response);
    expect(r.calls.map((c) => c.method)).toEqual(["POST", "GET", "GET", "POST"]);
  });

  it("requests sent together share one probe", async () => {
    const r = rig();
    await r.post();
    r.clock.ms += IDLE_MS + 1;
    await Promise.all([r.post(), r.post(), r.post()]);
    expect(r.calls.filter((c) => c.method === "GET")).toHaveLength(1);
  });

  it("a lasting outage is reported by the request itself, which is sent once", async () => {
    const r = rig((_c, n) => n > 1);
    await r.post();
    r.clock.ms += IDLE_MS + 1;
    await expect(r.post()).rejects.toThrow("fetch failed");
    expect(r.calls.map((c) => c.method)).toEqual(["POST", "GET", "GET", "GET", "POST"]);
  });
});

describe("against a server that resets idle connections", () => {
  let server: Worker | null = null;
  afterEach(async () => {
    await server?.terminate();
  });

  it("plain fetch fails after a blocking calculation; the wrapper does not", async () => {
    const IDLE_CLOSE = 400;
    server = new Worker(
      `const net = require("node:net"); const { parentPort } = require("node:worker_threads");
       const s = net.createServer((c) => { let t; c.on("error", () => {}); c.on("data", (b) => {
         clearTimeout(t);
         if (/^(POST|GET) /.test(b.toString())) c.write("HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok");
         t = setTimeout(() => c.resetAndDestroy(), ${IDLE_CLOSE}); }); });
       s.listen(0, "127.0.0.1", () => parentPort.postMessage(s.address().port));`,
      { eval: true },
    );
    const port = await new Promise<number>((r) => server!.once("message", r));
    const url = `http://127.0.0.1:${port}/v3-protobuf/pipeline`;
    const block = (ms: number) => {
      const t = Date.now();
      while (Date.now() - t < ms);
    };
    const send = async (f: typeof fetch) => (await f(url, { method: "POST", body: "x" })).text();

    await send(fetch);
    await new Promise((r) => setImmediate(r));
    block(IDLE_CLOSE * 3);
    await expect(send(fetch)).rejects.toThrow("fetch failed");

    const safe = idleSafeFetch();
    await send(safe);
    await new Promise((r) => setImmediate(r));
    block(IDLE_MS + IDLE_CLOSE);
    await expect(send(safe)).resolves.toBe("ok");
  });
});
