import type { ReportTargetType } from "../db/schema/reports.js";
import { enqueueNotification } from "./notificationEnqueue.js";
import { REASON } from "./reportNotifier.js";
import { spaceReportService, type SpaceReportNews } from "./spaceReportService.js";

/**
 * Tells a space's moderators that something was reported there, once per thing
 * however many report it. One notification per space: more of them fold into it.
 *
 * The push services see it in plaintext, so it says where, what kind of thing
 * and why; never who reported it or whom it is about, nor the note. `recipient`
 * is the account it is for, so a device with several opens the right one.
 */

const KIND_POLL = 1068;
/** Plain, and sealed in an encrypted space. */
const MESSAGE_KINDS = new Set([9, 4290]);

const NOUN: Record<Exclude<ReportTargetType, "event" | "dm">, string> = {
  user: "a member",
  voice: "a voice room",
  track: "a track",
  album: "an album",
};

function noun({ targetType, kind, hasPerson }: SpaceReportNews): string {
  if (targetType === "event" || targetType === "dm") {
    return kind !== null && MESSAGE_KINDS.has(kind) ? "a message" : kind === KIND_POLL ? "a poll" : "a post";
  }
  return targetType === "voice" && hasPerson ? "someone in a voice room" : NOUN[targetType];
}

/** `a message was reported for spam`; no reason for "something else". */
export function spaceReportText(news: SpaceReportNews): string {
  const reason = REASON[news.category];
  return `${noun(news)} was reported${reason ? ` for ${reason}` : ""}`;
}

export async function notifyModerators(news: readonly SpaceReportNews[]): Promise<void> {
  for (const item of news) {
    for (const recipient of await spaceReportService.reviewersToTell(item.spaceId, item.reportId)) {
      await enqueueNotification({
        pubkey: recipient,
        type: "space_report",
        title: item.spaceName,
        body: spaceReportText(item),
        url: `soot://space/${item.spaceId}`,
        collapseKey: `space-reports:${item.spaceId}`,
        data: { spaceId: item.spaceId, recipient },
      });
    }
  }
}
