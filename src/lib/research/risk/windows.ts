// D-1922: the fixed windows and block shape of the risk look (design 3.0).
export const WINDOWS = {
  w0: { from: "2003-01-02", to: "2021-12-31" },
  w1: { from: "2022-01-03", to: "2026-05-19" },
} as const;

export type WindowName = keyof typeof WINDOWS;

export const BLOCK = 20; // threshold-ok: design 3.0, non-overlapping 20-session blocks

export const ERAS = [
  { id: "2022", from: "2022-01-01", to: "2022-12-31" },
  { id: "2023-2024", from: "2023-01-01", to: "2024-12-31" },
  { id: "2025-2026", from: "2025-01-01", to: "2026-05-19" },
] as const;
