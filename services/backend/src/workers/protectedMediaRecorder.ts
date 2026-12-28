import { sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { startLockedInterval } from "../lib/workerLock.js";
import { recordProtectedMedia } from "../services/protectedMedia.js";

/** The longest a private release can be up without its files being noted. */
const INTERVAL_MS = 60 * 1000;

/** Where the next pass begins, by the database's clock. Unset after a start, so
 *  the first pass reads every release. */
let from: string | undefined;

/**
 * Notes which files the private and space releases name (services/protectedMedia.ts).
 * A pass reads five minutes more than is new: `first_seen` says when the relay
 * began to write an event, not when others could read it.
 */
export async function recordNewReleases(): Promise<void> {
  const [clock] = (await db.execute(
    sql`SELECT (now() - interval '5 minutes')::text AS next`,
  )) as unknown as Array<{ next: string }>;
  await recordProtectedMedia(from);
  from = clock.next;
}

export function startProtectedMediaRecorder(): { stop: () => void } {
  return startLockedInterval({
    name: "protectedMediaRecorder",
    intervalMs: INTERVAL_MS,
    task: recordNewReleases,
  });
}
