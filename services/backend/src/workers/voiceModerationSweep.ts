import { startLockedInterval } from "../lib/workerLock.js";
import { voiceModeration } from "../services/voiceModeration.js";

/** How long someone who comes back on an old token can stay, and how long a
 *  voice stays off after its mute ran out, at worst. A pass that takes longer
 *  than this makes the next one a no-op (lib/workerLock.ts). */
const INTERVAL_MS = 5_000;

/** Keeps voice rooms in line with bans, mutes and suspensions
 *  (services/voiceModeration.ts). Costs one LiveKit call per pass while nobody
 *  is in a room. */
export function startVoiceModerationSweep(): { stop: () => void } {
  let unreachable = false;
  return startLockedInterval({
    name: "voice-moderation-sweep",
    intervalMs: INTERVAL_MS,
    initialDelayMs: INTERVAL_MS,
    task: async () => {
      try {
        const { removed, updated } = await voiceModeration.sweep();
        unreachable = false;
        if (removed + updated > 0) console.log(`[voice] sweep: removed ${removed}, updated ${updated}`);
      } catch (err) {
        // Once per outage: LiveKit is optional in development.
        if (!unreachable) console.warn("[voice] sweep failed:", (err as Error).message);
        unreachable = true;
      }
    },
  });
}
