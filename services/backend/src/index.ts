import { createServer } from "./server.js";
import { config } from "./config.js";
import { runMigrations } from "./db/migrate.js";
import { initIndexes } from "./lib/meilisearch.js";
import { assertProductionConfig } from "./configCheck.js";
import { closeDb } from "./db/connection.js";
import { createProcessSafety } from "./lib/processSafety.js";
import { startSingleIngester } from "./workers/ingesterLock.js";
import { startTrendingComputer } from "./workers/trendingComputer.js";
import { startProfileRefresher } from "./workers/profileRefresher.js";
import { startNip05Checker } from "./workers/nip05Checker.js";
import { startProfileStatsComputer } from "./workers/profileStatsComputer.js";
import { startNotificationDispatcher } from "./workers/notificationDispatcher.js";
import { startProtectedMediaRecorder } from "./workers/protectedMediaRecorder.js";
import { startAnalyticsAggregator } from "./workers/analyticsAggregator.js";
import { startDiscoveryScoreComputer } from "./workers/discoveryScoreComputer.js";
import { startSearchIndexSweep } from "./workers/searchIndexSweep.js";
import { startTranscodeWorker } from "./workers/transcodeWorker.js";
import { closeTranscodeQueue } from "./lib/queue.js";
import { musicService } from "./services/musicService.js";
import { startAccountDeletionWorker } from "./workers/accountDeletionWorker.js";
import { startVoiceModerationSweep } from "./workers/voiceModerationSweep.js";
import { startTemporaryChannelSweep } from "./workers/temporaryChannelSweep.js";
import { parseMetricsAddr, startMetricsServer } from "./metricsServer.js";
import { startMetricsSampler } from "./workers/metricsSampler.js";

const safety = createProcessSafety();

async function main() {
  // First, so an error while booting is logged and ends the process too.
  safety.install();
  // What the steps above them still use (a no-op if never opened).
  safety.onShutdown({ name: "transcode queue", last: true, run: closeTranscodeQueue });
  safety.onShutdown({ name: "database pool", last: true, run: () => closeDb() });
  assertProductionConfig();

  // A malformed METRICS_ADDR is a boot error, before anything is started.
  const metricsAddr = parseMetricsAddr(config.metricsAddr);

  // Run database migrations before anything else
  await runMigrations();

  const server = await createServer();
  safety.onShutdown({ name: "http server", run: () => server.close() });

  await server.listen({ port: config.port, host: "0.0.0.0" });
  server.log.info(`Backend listening on port ${config.port}`);

  // Initialize Meilisearch indexes
  await initIndexes().catch((err) => {
    console.warn("[meilisearch] Failed to initialize indexes:", err.message);
  });

  // Reindex music from relay DB → Meilisearch + Redis on startup.
  // This ensures Meilisearch stays in sync even after restarts/crashes.
  musicService.rebuildCounts().then((r) => {
    console.log(`[music] Reindexed: ${r.tracksAndAlbums} tracks+albums, ${r.genres} genres, ${r.tags} tags`);
  }).catch((err) => {
    console.warn("[music] Reindex failed:", err.message);
  });

  // Start background workers
  const run = (name: string, worker: { stop: () => void | Promise<void> }) =>
    safety.onShutdown({ name, run: () => worker.stop() });
  // Holds the relay sockets on one backend at a time.
  run("ingester", startSingleIngester());
  run("trending", startTrendingComputer());
  run("profile refresher", startProfileRefresher());
  run("nip05 checker", startNip05Checker());
  run("profile stats", startProfileStatsComputer());
  run("notification dispatcher", startNotificationDispatcher());
  // Keeps the files of a deleted private release closed.
  run("protected media", startProtectedMediaRecorder());
  run("analytics", startAnalyticsAggregator());
  run("discovery scores", startDiscoveryScoreComputer());
  // Repairs the post search index, and moves documents of an older version over.
  run("search index sweep", startSearchIndexSweep());
  // Finishes account deletions a failed step or a crash left pending.
  run("account deletions", startAccountDeletionWorker());
  // Keeps voice rooms in line with bans, mutes and suspensions.
  run("voice moderation", startVoiceModerationSweep());
  // Removes temporary voice channels nobody is in any more.
  run("temporary channels", startTemporaryChannelSweep());

  // Internal Prometheus listener + the sampler that keeps its pull-style
  // gauges fresh. Off unless METRICS_ADDR is set.
  if (metricsAddr) {
    try {
      run("metrics listener", await startMetricsServer(metricsAddr));
      run("metrics sampler", startMetricsSampler());
    } catch (err) {
      // The API is already serving: losing metrics must not take it down.
      // The scraper's own `up == 0` is what reports this.
      console.error(`[metrics] listener failed to start on ${config.metricsAddr}:`, (err as Error).message);
    }
  }

  // BullMQ transcode worker is opt-in via env so we can scale producers and
  // consumers independently. Flag off by default; flip `TRANSCODE_WORKER=true`
  // to enable.
  if (config.transcodeWorker) {
    // Its stop() waits for the job in progress; one the drain limit cuts off is
    // picked up again by the next worker.
    run("transcoder", startTranscodeWorker());
    console.log(`[transcode] worker started (concurrency=${config.transcodeConcurrency})`);
  }
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  return safety.shutdown("failed to start", 1);
});
