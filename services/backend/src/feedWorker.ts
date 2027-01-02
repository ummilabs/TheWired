/**
 * Entry of the nostr feed worker (docs/NOSTR_FEED.md): the backend's image, a
 * container of its own, one of it. Needs the database and nothing else.
 */
import { closeSync, openSync, utimesSync } from "node:fs";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { config } from "./config.js";
import { closeDb, db } from "./db/connection.js";
import { createProcessSafety } from "./lib/processSafety.js";
import { failureReason } from "./lib/failureReason.js";
import { SCHEDULE } from "./lib/nostrFeed/params.js";
import { Labeler } from "./services/nostrFeed/labels.js";
import { prune } from "./services/nostrFeed/store.js";
import { readFeedSettings } from "./workers/nostrFeed/settings.js";
import { FeedWorker } from "./workers/nostrFeed/worker.js";

const settings = readFeedSettings();
/** Any number, the same for every worker on one database. */
const LOCK = 7_303_001;
const RETRY_MS = 10_000;

const safety = createProcessSafety();
let ending = false;

/** The container's health check looks at how old this file is. */
function markAlive(): void {
  try {
    closeSync(openSync(settings.aliveFile, "a"));
    const now = new Date();
    utimesSync(settings.aliveFile, now, now);
  } catch (err) {
    console.warn("[nostr-feed] cannot write the health file:", failureReason(err));
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The backend creates the tables when it starts, maybe after us. */
async function waitForTables(): Promise<void> {
  let told = false;
  while (!ending) {
    try {
      const [row] = (await db.execute(sql`SELECT to_regclass('app.nostr_feed_status') IS NOT NULL AS ready`)) as unknown as
        { ready: boolean }[];
      if (row?.ready) return;
      if (!told) console.log("[nostr-feed] waiting for the backend to create the tables");
    } catch (err) {
      if (!told) console.warn("[nostr-feed] waiting for the database:", failureReason(err));
    }
    told = true;
    markAlive();
    await wait(RETRY_MS);
  }
}

/** One worker per database: a lock that lasts as long as its connection. */
async function becomeTheOne(): Promise<void> {
  const held = postgres(config.databaseUrl, {
    max: 1, idle_timeout: 0, max_lifetime: null, connect_timeout: 10, onnotice: () => {},
    connection: { application_name: "thewired-nostr-feed-lock" },
    onclose: () => {
      // Without the connection the lock is gone, and another may have it.
      if (mine && !ending) void safety.shutdown("the lock's connection was closed", 1);
    },
  });
  let mine = false;
  safety.onShutdown({ name: "lock", last: true, run: () => held.end({ timeout: 1 }) });
  let told = false;
  while (!ending) {
    try {
      const [row] = await held<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(${LOCK}) AS ok`;
      if (row.ok) {
        mine = true;
        return;
      }
      if (!told) console.log("[nostr-feed] another worker is at it; standing by");
    } catch (err) {
      if (!told) console.warn("[nostr-feed] cannot get the lock:", failureReason(err));
    }
    told = true;
    markAlive();
    await wait(RETRY_MS);
  }
}

async function main(): Promise<void> {
  safety.install();
  safety.onShutdown({ name: "database pool", last: true, run: () => closeDb() });
  safety.onShutdown({ name: "waiting", run: () => void (ending = true) });
  markAlive();
  if (config.nostrFeed === "off") {
    console.log("[nostr-feed] NOSTR_FEED is off: only what was collected before is cleaned out");
    setInterval(markAlive, 30_000);
    await waitForTables();
    const clean = () => prune(Math.floor(Date.now() / 1000), { off: true })
      .catch((err) => console.warn("[nostr-feed] cleaning failed:", failureReason(err)));
    setInterval(clean, SCHEDULE.pruneSec * 1000);
    await clean();
    return;
  }
  await waitForTables();
  if (ending) return;
  await becomeTheOne();
  if (ending) return;

  const own = { url: config.relayUrl, notes: true, own: true };
  const notes = settings.noteRelays.filter((url) => url !== own.url);
  const acts = settings.actRelays.filter((url) => url !== own.url && !notes.includes(url));
  const worker = new FeedWorker({
    relays: [
      ...notes.map((url) => ({ url, notes: true })),
      ...acts.map((url) => ({ url, notes: false })),
      own,
    ],
    graphRelays: settings.graphRelays,
    seeds: settings.seeds,
    labeler: settings.modelKey && settings.modelDailyUsd > 0
      ? new Labeler({ apiKey: settings.modelKey, dailyUsd: settings.modelDailyUsd })
      : null,
    onAlive: markAlive,
    onFatal: (why) => {
      console.error(`[nostr-feed] giving up: ${why}`);
      void safety.shutdown(why, 1);
    },
  });
  safety.onShutdown({ name: "feed worker", run: () => worker.stop() });
  worker.start();
  console.log(`[nostr-feed] started (${config.nostrFeed}), reading ${notes.length + acts.length} relays and our own`);
}

main().catch((err) => {
  console.error("[nostr-feed] failed to start:", failureReason(err));
  return safety.shutdown("failed to start", 1);
});
