import { failureReason } from "../lib/failureReason.js";
import { recordJobFailure } from "../lib/metrics/index.js";
import { startLockedInterval } from "../lib/workerLock.js";
import { accountDeletionService } from "../services/accountDeletionService.js";
import { relayDeletionRequests } from "../services/relayDeletionRequests.js";

const JOB = "accountDeletionWorker";
/** How soon a deletion left pending (a failed step, a crash) is retried, and
 *  how often the relay's record of requests is read. */
const INTERVAL_MS = 5 * 60 * 1000;

/** One part of a pass. The next ones do not depend on it. */
async function part<T>(what: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (err) {
    recordJobFailure(JOB);
    console.error(`[account-deletion] ${what} failed:`, failureReason(err));
    return null;
  }
}

/** The accounts that have nothing here come last: nobody's deletion waits for
 *  them. */
export async function runAccountDeletions(): Promise<void> {
  await part("reading the relay's requests", () => relayDeletionRequests.take());
  const n = await part("the pending deletions", () => accountDeletionService.resumePending());
  if (n) console.warn(`[account-deletion] ran ${n} pending deletion(s)`);
  await part("clearing the others", () => relayDeletionRequests.clearTheRest());
}

/** Say once how many accounts asked our relay before the backend looked. */
export async function reportOlderRequests(): Promise<void> {
  const older = await part("counting older requests", () => relayDeletionRequests.older());
  if (!older?.count) return;
  console.warn(
    `[account-deletion] ${older.count} account(s) with data here asked our relay to vanish before ` +
      `${older.since.toISOString()}. They are not deleted unasked: an earlier "since" in ` +
      `app.relay_requests_since takes them in.`,
  );
}

/**
 * Finishes account deletions left `pending` — at boot and every five minutes —
 * so the purge completes on its own. soot treats a 202 from DELETE /account as
 * accepted and wipes the device right after, so nobody will call again. The
 * same pass takes up the requests to vanish that came through our relay.
 */
export function startAccountDeletionWorker(): { stop: () => void } {
  void reportOlderRequests();
  const job = startLockedInterval({ name: JOB, intervalMs: INTERVAL_MS, task: runAccountDeletions });
  return { stop: () => job.stop() };
}
