import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/connection.js";
import { spaceChannels } from "../db/schema/channels.js";
import { startLockedInterval } from "../lib/workerLock.js";
import { channelService } from "../services/channelService.js";
import { livekitService } from "../services/livekitService.js";
import { notifySpaceChanged } from "../services/spaceSignalService.js";
import { voiceModeration } from "../services/voiceModeration.js";

const INTERVAL_MS = 60_000;

/** How long a temporary channel stays with nobody in it. */
const GRACE_MS = 10 * 60_000;

/** A longer gap than this between two looks starts the count again. */
const MAX_GAP_MS = 3 * INTERVAL_MS;

/**
 * Removes temporary voice and video channels nobody is in any more
 * (docs/VOICE_CONTRACT.md, "Temporary channels"). Returns one look at them all.
 *
 * A channel is in use while LiveKit lists a room for it. How many people
 * LiveKit counts in the room doesn't matter: that number lags by seconds, so a
 * room people have just entered says 0. LiveKit closes an empty room itself,
 * 20 seconds after the last person left or five minutes after a token nobody
 * used.
 *
 * A channel is removed once every look for GRACE_MS has found it without a
 * room. The looks have to be unbroken. After an outage, LiveKit's or this
 * process's, nobody knows who came and went, and a LiveKit that has just
 * restarted has no rooms while everyone is still reconnecting. So a gap starts
 * the count again.
 *
 * Right before a channel goes, LiveKit is asked about its room once more, so
 * that somebody who came in since the look began keeps it. What stays open is
 * somebody whose token is being made at that moment: the token route has seen
 * the channel, but has not made the room yet.
 */
export function createTemporaryChannelSweep(): (now?: number) => Promise<number> {
  /** Channel id → the first of an unbroken run of looks without a room. */
  const emptySince = new Map<string, number>();
  let lastLook = 0;

  return async (now = Date.now()) => {
    const channels = await db
      .select({ id: spaceChannels.id, spaceId: spaceChannels.spaceId })
      .from(spaceChannels)
      // Only these have a room to go by. Whatever else has the flag stays.
      .where(and(eq(spaceChannels.temporary, true), inArray(spaceChannels.type, ["voice", "video"])));
    if (channels.length === 0) return 0;
    // Throws when LiveKit can't be asked, so nothing below runs.
    const live = new Set((await livekitService.listRooms()).map((r) => r.name));

    const unbroken = now - lastLook <= MAX_GAP_MS;
    const before = unbroken ? new Map(emptySince) : new Map<string, number>();
    lastLook = now;
    // Rebuilt from the channels there are, so a deleted one leaves nothing behind.
    emptySince.clear();

    let removed = 0;
    for (const { id, spaceId } of channels) {
      const room = `${spaceId}:${id}`;
      if (live.has(room)) continue;
      const since = before.get(id) ?? now;
      emptySince.set(id, since);
      if (now - since < GRACE_MS) continue;
      try {
        if ((await livekitService.listRooms([room])).some((r) => r.name === room)) {
          emptySince.delete(id);
          continue;
        }
        await channelService.deleteChannel(spaceId, id);
      } catch (err) {
        // The next look tries again, unless someone deleted it a moment ago.
        console.warn(`[voice] removing temporary channel ${id} failed:`, (err as Error).message);
        continue;
      }
      emptySince.delete(id);
      removed++;
      // One that was opened in this very moment ends with its channel.
      voiceModeration.channelDeleted(spaceId, id);
      console.log(`[voice] removed temporary channel ${id} of space ${spaceId}`);
      notifySpaceChanged(spaceId, "channels");
    }
    return removed;
  };
}

export function startTemporaryChannelSweep(): { stop: () => void } {
  const sweep = createTemporaryChannelSweep();
  return startLockedInterval({
    name: "temporaryChannelSweep",
    intervalMs: INTERVAL_MS,
    task: async () => {
      await sweep();
    },
  });
}
