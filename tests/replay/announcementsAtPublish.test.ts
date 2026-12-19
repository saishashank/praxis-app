// D-1904: the measure check counts a back-filled announcement from its ASX publish time; a decision
// replay keeps GL-05 (a row first stored days later stays invisible to the nights before it).
import { describe, expect, it } from "vitest";
import { defaultAgentParams } from "@/lib/agents/params";
import { buildSnapshot, loadSnapshot } from "@/lib/replay/snapshot";
import { SnapshotWorld } from "@/lib/replay/snapshotWorld";

const params = defaultAgentParams();
const DAYS = ["2026-06-01", "2026-06-02", "2026-06-03"];

function bytes(): Uint8Array {
  return buildSnapshot({
    from: DAYS[0]!,
    to: DAYS[2]!,
    inputs: {
      calendar: DAYS.map((d) => ({ d, kind: "session", close_time: null, confirmed: 1 })),
      universe: [],
      bars: [],
      index_bars: [],
      corporate_actions: [],
      announcements: [
        {
          code: "AAA",
          ann_id: "BACKFILL",
          // published 1 Jun 11:00 Sydney, stored by the deep back-fill on 18 Dec
          published_at: "2026-06-01T01:00:00.000Z",
          type: null,
          price_sensitive: 1,
          title: "Quarterly activities report",
          first_ingested_at: "2026-12-18T06:00:00.000Z",
        },
        {
          code: "BBB",
          ann_id: "LEGACY",
          published_at: "2026-06-02T01:00:00.000Z",
          type: null,
          price_sensitive: 0,
          title: "Change of director's interest",
          first_ingested_at: null,
        },
      ],
    },
  }).bytes;
}

describe("announcements at publish time (D-1904)", () => {
  it("a decision replay keeps GL-05: the back-filled row is invisible to the night it was published", () => {
    const w = new SnapshotWorld(loadSnapshot(bytes()), { params });
    expect([...w.announcementEvents().keys()]).toEqual(["BBB"]);
  });

  it("the measure check sees it from its publish time", () => {
    const w = new SnapshotWorld(loadSnapshot(bytes()), { params, announcementsAtPublish: true });
    const ev = w.announcementEvents();
    expect([...ev.keys()].sort()).toEqual(["AAA", "BBB"]);
    // published 11:00 Sydney on 1 Jun: its event day is that session
    expect(ev.get("AAA")![0]!.day0).toBe("2026-06-01");
  });
});
