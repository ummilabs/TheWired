import { Worker, type Job } from "bullmq";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../db/connection.js";
import { musicUploads } from "../db/schema/music.js";
import { transcodeAudio } from "../lib/transcode.js";
import { config } from "../config.js";
import {
  TRANSCODE_QUEUE,
  getRedisConnectionOptions,
  type TranscodeJobData,
} from "../lib/queue.js";
import { transcodeJobDuration, transcodeJobs, transcodeJobsActive } from "../lib/metrics/index.js";

/** Run one job's work, recording that it is active, how it ended and how
 *  long it took. Exported for tests. */
export async function instrumentTranscode<T>(work: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  const finish = (result: "completed" | "failed") => {
    transcodeJobsActive.dec();
    transcodeJobs.inc({ result });
    transcodeJobDuration.observe({ result }, (performance.now() - startedAt) / 1000);
  };
  transcodeJobsActive.inc();
  try {
    const value = await work();
    finish("completed");
    return value;
  } catch (err) {
    finish("failed");
    throw err;
  }
}

/** Transcode one audio file and record the outcome on every upload of it.
 *  Exported for tests. */
export async function runTranscodeJob({ sha256, storagePath, mimeType }: TranscodeJobData): Promise<void> {
  const blobDir = resolve(process.cwd(), config.blobDir);

  await db
    .update(musicUploads)
    .set({ transcodeStatus: "processing", transcodeError: null })
    .where(eq(musicUploads.sha256, sha256));

  try {
    const result = await transcodeAudio({ inputPath: storagePath, sha256, blobDir, mimeType });
    const uploads = await db
      .update(musicUploads)
      .set({
        transcodeStatus: "ready",
        hlsMasterPath: result.hlsRelPath,
        loudnessI: result.loudnessI,
        loudnessTp: result.loudnessTp,
        transcodedAt: new Date(),
        transcodeError: null,
        // ffprobe ground truth beats the client-claimed duration; keep the
        // existing value only when probing failed.
        ...(result.durationSec != null ? { duration: Math.round(result.durationSec) } : {}),
      })
      .where(eq(musicUploads.sha256, sha256))
      .returning({ id: musicUploads.id });
    // Deleted while it was being transcoded. The deletion found no ladder to
    // remove yet, so this one would stay behind for good.
    if (uploads.length === 0) await rm(join(blobDir, "hls", sha256), { recursive: true, force: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db
      .update(musicUploads)
      .set({
        transcodeStatus: "failed",
        transcodeError: msg.slice(0, 1000),
      })
      .where(eq(musicUploads.sha256, sha256));
    throw err;
  }
}

export function startTranscodeWorker(): { stop: () => Promise<void> } {
  const worker = new Worker<TranscodeJobData>(
    TRANSCODE_QUEUE,
    (job: Job<TranscodeJobData>) => instrumentTranscode(() => runTranscodeJob(job.data)),
    {
      connection: getRedisConnectionOptions(),
      concurrency: config.transcodeConcurrency,
    },
  );

  worker.on("failed", (job, err) => {
    console.error(`[transcode] job ${job?.id} failed:`, err.message);
  });
  worker.on("completed", (job) => {
    console.log(`[transcode] job ${job.id} completed in ${job.processedOn ? Date.now() - job.processedOn : "?"}ms`);
  });

  return {
    async stop() {
      await worker.close();
    },
  };
}
