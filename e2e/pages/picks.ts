// Page registry, Picks area (M7 T14; UXN-040..045, AT-25).
import type { PageEntry } from "./types";

export const PICKS_PAGES: PageEntry[] = [
  { file: "src/app/(app)/picks/page.tsx", path: "/picks", action: "read", h1: "Picks" },
  {
    file: "src/app/(app)/picks/track-record/page.tsx",
    path: "/picks/track-record",
    action: "read",
    h1: "Track record",
  },
  // D-1919: a missing route while proof_status_page is 0 (the default), so the sweeps do not open it
  {
    file: "src/app/(app)/picks/proof/page.tsx",
    path: "/picks/proof",
    action: "read",
    needsData: true,
  },
  {
    file: "src/app/(app)/alerts/page.tsx",
    path: "/alerts",
    action: "own_preferences",
    h1: "My alerts",
  },
  {
    file: "src/app/(app)/picks/[id]/page.tsx",
    path: "/picks/[id]",
    action: "read",
    needsData: true,
  },
];
