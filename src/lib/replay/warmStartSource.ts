// D-1078: the feature nights a warm start (src/lib/cortex/learn/warmStart.ts) could not read from
// `cortex_feature_daily`: the fixed Cortex as of each evening, built the way the pick scorecard builds
// its Cortex line (src/lib/scorecard/pickReplay.ts): `createCortexReplay` over the snapshot world, one
// replay per distinct angle set, the statuses of the newest passport frozen on or before that evening
// (D-1066) and, before the first frozen passport, the earliest frozen set (D-1070), never today's.
// Read only: the database reads are the rule-version set and the passports.
import type { Client } from "@libsql/client";
import type { AgentParams } from "@/lib/agents/params";
import type { AngleStatus } from "@/lib/cortex/angles/types";
import type { FeatureNightSource } from "@/lib/cortex/learn/warmStart";
import {
  createCortexReplay,
  cortexTierFrom,
  type CortexReplay,
  type CortexReplayConfig,
} from "@/lib/replay/cortexReplay";
import {
  featureNightTallied,
  newCortexTally,
  openReplay,
  passportsAsOf,
  type CortexTally,
} from "@/lib/scorecard/pickReplay";
import type { SnapshotWorld } from "./snapshotWorld";

/** The manifest's schema stamp: the pick scorecard's constant, so a night's manifest id is stable. */
const SCHEMA_SHA = "pick-scorecard-replay";

export async function snapshotFeatureSource(deps: {
  readonly db: Client;
  readonly world: SnapshotWorld;
  readonly params: AgentParams;
  readonly market: string;
  /** D-1082: the first night the warm start will ask for; the tier series starts a lookback before it. */
  readonly firstNight?: string;
  /** D-1083: receives why feature nights came back empty (counts only). */
  readonly tally?: CortexTally;
  /** D-1860: also compute the trial angles (passport measured / candidate) into each feature night. */
  readonly trial?: boolean;
  /**
   * D-1905: read the passports as of this one date for every night (the pre-registered confirmation runs
   * on 2022-2026 nights, before any passport existed; its named measures are computed whatever the
   * status, so the date only fixes the proven set, which is empty there).
   */
  readonly passportsAt?: string;
  /** D-1903: historic check only: the shadow measures, computed despite `needsData`. */
  readonly shadowTrial?: readonly string[];
  /** D-1902: load the snapshot's announcements as unclassified events (historic probe check only). */
  readonly events?: boolean;
  /** D-1902: short interest and dividend actions from the database (historic probe check only). */
  readonly extraShorts?: CortexReplayConfig["extraShorts"];
  readonly extraCorpActions?: CortexReplayConfig["extraCorpActions"];
}): Promise<FeatureNightSource> {
  const fromD =
    deps.firstNight === undefined
      ? undefined
      : cortexTierFrom(deps.world.sessions, deps.firstNight);
  const opened = await openReplay(deps);
  const by = new Map<string, CortexReplay>();
  const cortexOf = (passports: Map<string, AngleStatus>): CortexReplay => {
    const key = JSON.stringify([...passports]);
    let c = by.get(key);
    if (c === undefined) {
      c = createCortexReplay({
        world: deps.world,
        params: opened.live,
        passports,
        schemaSha: SCHEMA_SHA,
        ...(deps.trial === true ? { trial: true } : {}),
        ...(deps.events === true ? { events: true } : {}),
        ...(deps.shadowTrial === undefined ? {} : { shadowTrial: deps.shadowTrial }),
        ...(deps.extraShorts === undefined ? {} : { extraShorts: deps.extraShorts }),
        ...(deps.extraCorpActions === undefined ? {} : { extraCorpActions: deps.extraCorpActions }),
        ...(fromD === undefined ? {} : { fromD }),
      });
      by.set(key, c);
    }
    return c;
  };
  const tally = deps.tally ?? newCortexTally();
  return async (d) => {
    tally.nights += 1;
    if (!deps.world.sessions.includes(d)) {
      tally.noSession += 1;
      return null;
    }
    const { statuses } = await passportsAsOf(deps.db, deps.market, deps.passportsAt ?? d);
    if (statuses.size === 0) {
      tally.noPassports += 1;
      return null;
    }
    return featureNightTallied(cortexOf(statuses).hook.night(d, []), d, tally);
  };
}
