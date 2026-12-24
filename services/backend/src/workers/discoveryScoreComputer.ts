import { discoveryService } from "../services/discoveryService.js";
import { syncSpaceIndex } from "../services/spaceSearch.js";
import { startLockedInterval } from "../lib/workerLock.js";
import { recordJobFailure } from "../lib/metrics/index.js";

const INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

export function startDiscoveryScoreComputer(): { stop: () => void } {
  async function compute() {
    try {
      // The zaps first: the scores are made from them.
      await discoveryService.rollupSpaceZaps();
      await discoveryService.computeDiscoveryScores();
      await discoveryService.autoDelistInactive();
      // Last: the search engine may be away, and nothing above needs it.
      await syncSpaceIndex();
    } catch (err) {
      console.error("[discoveryScoreComputer] Error:", err);
      recordJobFailure("discoveryScoreComputer");
    }
  }

  // Run once at startup, then on interval
  const job = startLockedInterval({
    name: "discoveryScoreComputer",
    intervalMs: INTERVAL_MS,
    task: compute,
  });

  console.log("[discoveryScoreComputer] Started (every 15 min)");

  return {
    stop: () => {
      job.stop();
      console.log("[discoveryScoreComputer] Stopped");
    },
  };
}
