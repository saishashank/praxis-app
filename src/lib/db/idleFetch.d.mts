export declare const IDLE_MS: number;
export declare const SETTLE_MS: number;
export declare function idleSafeFetch(deps?: {
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}): typeof fetch;
