import { db } from "../db/connection.js";
import { pinnedMessages, scheduledMessages } from "../db/schema/content.js";
import { nanoid } from "../lib/id.js";
import { inArray } from "drizzle-orm";

export const contentService = {
  async pinMessage(spaceId: string, channelId: string, eventId: string, pinnedBy: string) {
    await db.insert(pinnedMessages).values({
      id: nanoid(),
      spaceId,
      channelId,
      eventId,
      pinnedBy,
    });
  },

  /** Remove every pin of these events, in whichever space (their pins outlive them otherwise). */
  async unpinEvents(eventIds: string[]) {
    if (eventIds.length === 0) return;
    await db.delete(pinnedMessages).where(inArray(pinnedMessages.eventId, eventIds));
  },

  async scheduleMessage(
    spaceId: string,
    channelId: string,
    content: string,
    scheduledAt: number,
    scheduledBy: string,
    kind?: number,
  ) {
    await db.insert(scheduledMessages).values({
      id: nanoid(),
      spaceId,
      channelId,
      content,
      kind: kind ?? 9,
      scheduledBy,
      scheduledAt,
    });
  },
};
