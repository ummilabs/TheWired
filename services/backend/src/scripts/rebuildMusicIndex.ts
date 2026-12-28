/**
 * Operator CLI: write the music search index, the genre and tag counts, and the
 * ranking fields of every known profile again, from Postgres.
 *
 * The backend rebuilds the music part itself at every start. Run this when the
 * search engine lost its data while the backend kept running, or after a change
 * to what counts as listed. It is safe on a live server: documents are written
 * over, not deleted first (see `musicService.rebuildCounts`).
 *
 * Host only on purpose: maintenance has no HTTP route, so no key can start it.
 *
 * Dev (repo root or services/backend):
 *   pnpm music:rebuild-index
 * Production (inside the backend container):
 *   node dist/scripts/rebuildMusicIndex.js
 */
import { initIndexes } from "../lib/meilisearch.js";
import { musicService } from "../services/musicService.js";
import { computeProfileStats } from "../workers/profileStatsComputer.js";

async function main(): Promise<void> {
  // An engine that lost its data lost its settings too: without them every
  // filtered or sorted query fails, however many documents are written.
  await initIndexes();

  const music = await musicService.rebuildCounts();
  console.log(
    `music: ${music.tracksAndAlbums} releases, ${music.genres} genres, ${music.tags} tags, ` +
      `${music.pruned} stale document(s) removed`,
  );

  // The running backend only pushes profiles whose values moved. This process
  // has pushed nothing yet, so it writes them all.
  const profiles = await computeProfileStats();
  console.log(`profiles: ranking fields written for ${profiles.pushed} of ${profiles.profiles}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[rebuild-music-index] failed:", (err as Error).message);
    process.exit(1);
  });
