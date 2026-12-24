import { eq } from "drizzle-orm";
import { db } from "../db/connection.js";
import { spaceChannels } from "../db/schema/channels.js";
import { startLockedInterval } from "../lib/workerLock.js";
import { channelService } from "../services/channelService.js";
import { livekitService } from "../services/livekitService.js";
import { notifySpaceChanged } from "../services/spaceSignalService.js";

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
 * the count again: a channel may go late, never early.
 */
export function createTemporaryChannelSweep(): (now?: number) => Promise<number> {
  /** Channel id → the first of an unbroken run of looks without a room. */
  const emptySince = new Map<string, number>();
  let lastLook = 0;

  return async (now = Date.now()) => {
    const channels = await db
      .select({ id: spaceChannels.id, spaceId: spaceChannels.spaceId })
      .from(spaceChannels)
      .where(eq(spaceChannels.temporary, true));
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
      if (live.has(`${spaceId}:${id}`)) continue;
      const since = before.get(id) ?? now;
      emptySince.set(id, since);
      if (now - since < GRACE_MS) continue;
      try {
        await channelService.deleteChannel(spaceId, id);
      } catch (err) {
        // The next look tries again, unless someone deleted it a moment ago.
        console.warn(`[voice] removing temporary channel ${id} failed:`, (err as Error).message);
        continue;
      }
      emptySince.delete(id);
      removed++;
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
