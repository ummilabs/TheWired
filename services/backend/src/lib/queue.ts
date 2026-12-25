import { Queue } from "bullmq";
import type { ConnectionOptions } from "bullmq";
import { config } from "../config.js";

export const TRANSCODE_QUEUE = "transcode";

export interface TranscodeJobData {
  sha256: string;
  mimeType: string;
  /** Absolute path to the raw audio blob on disk. */
  storagePath: string;
}

/**
 * BullMQ requires its own Redis connection settings — don't share the
 * `getRedis()` client (BullMQ needs `maxRetriesPerRequest: null`).
 *
 * Typed with BullMQ's own `ConnectionOptions`: BullMQ pins its ioredis, so
 * the shape has to follow that copy, not the backend's.
 */
export function getRedisConnectionOptions(): ConnectionOptions {
  const u = new URL(config.redisUrl);
  return {
    host: u.hostname,
    port: u.port ? parseInt(u.port, 10) : 6379,
    password: u.password || undefined,
    username: u.username || undefined,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };
}

let queue: Queue<TranscodeJobData> | null = null;

export function getTranscodeQueue(): Queue<TranscodeJobData> {
  if (!queue) {
    queue = new Queue<TranscodeJobData>(TRANSCODE_QUEUE, {
      connection: getRedisConnectionOptions(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 5000 },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
      },
    });
  }
  return queue;
}

/**
 * Queue the transcode of an audio file. Its sha is the job's id, so uploads of
 * the same bytes share one job. BullMQ also ignores an id it remembers from a
 * finished job; that would leave a file that was deleted and uploaded again
 * without a ladder, so that memory goes first. A job that is running cannot be
 * removed, and serves this upload too.
 */
export async function enqueueTranscode(data: TranscodeJobData): Promise<void> {
  const transcodes = getTranscodeQueue();
  await transcodes.remove(data.sha256);
  await transcodes.add("transcode", data, { jobId: data.sha256 });
}

export async function closeTranscodeQueue(): Promise<void> {
  if (queue) {
    await queue.close();
    queue = null;
  }
}
