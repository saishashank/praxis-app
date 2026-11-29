// D-1873: the opt-in pre-open e-mail. Template text only over stored facts (no AI wording, no broker links):
// the picks still waiting to be bought this morning (published the evening before) and, for the stocks the
// reader watches, the price-sensitive announcements since the cut-off. Numbers arrive pre-formatted.
import {
  type Block,
  type EnvName,
  SMALL_MAX_BYTES,
  type SizedEmailOut,
  fitLadder,
  joinUrl,
  renderEmail,
  standardFooter,
  withEnvPrefix,
} from "./core";
import { plural, truncate } from "./format";

export interface PreopenPick {
  code: string;
  name: string;
  /** Profile words, e.g. "Balanced". */
  profile: string;
  /** Pre-formatted "buy up to" price. */
  buyUpTo: string;
  /** Pre-formatted stop price. */
  stop: string;
}

export interface PreopenAnnouncement {
  code: string;
  title: string;
  /** "17:42" Melbourne time. */
  time: string;
}

export interface PreopenDigestInput {
  env: EnvName;
  appUrl: string;
  /** Marks the facts as the pre-open mail (the pick-digest kind carries both). */
  preopen: true;
  /** "Tue 1 Dec" */
  dayLabel: string;
  picks: PreopenPick[];
  announcements: PreopenAnnouncement[];
}

const PICK_LIMIT = [10, 5, 3]; // threshold-ok: size ladder of the template
const ANN_LIMIT = [10, 5, 3]; // threshold-ok: size ladder of the template

export function renderPreopenDigest(input: PreopenDigestInput): SizedEmailOut {
  const np = input.picks.length;
  const na = input.announcements.length;
  const parts = [
    np > 0 ? `${np} ${plural(np, "pick")} waiting to be bought` : null,
    na > 0 ? `${na} price-sensitive ${plural(na, "announcement")}` : null,
  ].filter((x): x is string => x !== null);
  const subject = withEnvPrefix(
    input.env,
    `[Praxis] Before the open, ${input.dayLabel}: ${parts.join(", ") || "nothing new"}`,
  );
  const render = (level: number) => {
    const blocks: Block[] = [
      { t: "h", text: `Before the open, ${input.dayLabel}`, level: 1 },
      {
        t: "p",
        text: "Prices are from the last close; the market opens at 10:00 Sydney time. Picks here are as published and may no longer be worth buying; check the price with your broker.",
      },
    ];
    const pl = PICK_LIMIT[level] ?? 3;
    blocks.push({ t: "h", text: "Picks waiting to be bought", level: 2 });
    if (np === 0) blocks.push({ t: "p", text: "None this morning." });
    else {
      blocks.push({
        t: "table",
        head: ["Stock", "Strategy", "Buy up to", "Stop"],
        rows: input.picks
          .slice(0, pl)
          .map((p) => [`${p.code} ${truncate(p.name, 40)}`, p.profile, p.buyUpTo, p.stop]),
      });
      if (np > pl) blocks.push({ t: "p", text: `${np - pl} more in the app.`, tone: "warn" });
      blocks.push({ t: "link", label: "All picks", href: joinUrl(input.appUrl, "/picks") });
    }
    const al = ANN_LIMIT[level] ?? 3;
    blocks.push({ t: "h", text: "Price-sensitive announcements on stocks you watch", level: 2 });
    if (na === 0) blocks.push({ t: "p", text: "None since the cut-off." });
    else {
      blocks.push({
        t: "table",
        head: ["Stock", "Time", "Announcement"],
        rows: input.announcements.slice(0, al).map((a) => [a.code, a.time, truncate(a.title, 100)]),
      });
      if (na > al) blocks.push({ t: "p", text: `${na - al} more in the app.`, tone: "warn" });
    }
    blocks.push({
      t: "small",
      text: "You get this e-mail because you turned it on in Settings > Alerts. Turn it off there at any time.",
    });
    return renderEmail(subject, {
      title: subject,
      preheader: parts.join(", ") || "Nothing new this morning.",
      blocks,
      footer: standardFooter(input.appUrl, input.env, "Template text only; no AI wording."),
    });
  };
  return fitLadder(render, 2, SMALL_MAX_BYTES);
}
