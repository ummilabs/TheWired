/**
 * Invent some engagement for a local dev stack, so that trending and the order
 * of spaces have something to rank.
 *
 * A fresh dev database has posts and nobody who reacts to them: trending then
 * shows the newest, which works but says nothing about the ranking. This adds a
 * few test people the relay "has known" for a month, and what they did today
 * with the newest posts: likes, comments and zaps as signed events in
 * relay.events, plays in app.music_play_listeners. It also bumps the play,
 * genre and hashtag counters in Redis.
 *
 * DEV ONLY. Refuses to run against NODE_ENV=production.
 *
 * The people are the same on every run and do the same things, so running it
 * again only moves the dates to today, and `--clean` takes out exactly what
 * they did and nothing else.
 *
 *   pnpm --filter @thewired/backend exec tsx --env-file=.env src/scripts/seedDevEngagement.ts
 *   pnpm --filter @thewired/backend exec tsx --env-file=.env src/scripts/seedDevEngagement.ts --clean
 */
import { pathToFileURL } from "node:url";
import { sha256 } from "@noble/hashes/sha256";
import { sql } from "drizzle-orm";
import { finalizeEvent, getPublicKey, type Event as NostrEvent } from "nostr-tools";
import { db } from "../db/connection.js";
import { getRedis } from "../lib/redis.js";
import { discoveryService } from "../services/discoveryService.js";
import { computeTrending } from "../workers/trendingComputer.js";
import { computeProfileStats } from "../workers/profileStatsComputer.js";

/** Events whose Redis counters this script has already bumped. */
const SEED_APPLIED_KEY = "seed:engagement_applied";

/** Which of `ids` are already members of `key`. */
async function memberSet(
  redis: ReturnType<typeof getRedis>,
  key: string,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const pipeline = redis.pipeline();
  for (const id of ids) pipeline.sismember(key, id);
  const results = await pipeline.exec();
  return new Set(ids.filter((_, i) => results?.[i]?.[1]));
}

export interface EventRow {
  id: string;
  pubkey: string;
  kind: number;
  tags: string[][];
  h_tag: string | null;
}

/** Deterministic pseudo-random in [0,1) from a string — same seed, same stack. */
function hashUnit(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

interface TestPerson {
  name: string;
  sk: Uint8Array;
  pubkey: string;
}

function testPerson(name: string): TestPerson {
  const sk = sha256(new TextEncoder().encode(`the wired dev seed: ${name}`));
  return { name, sk, pubkey: getPublicKey(sk) };
}

const PEOPLE = Array.from({ length: 12 }, (_, i) => testPerson(`Test fan ${i + 1}`));
/** Signs the zap receipts, as a wallet service does. */
const WALLET = testPerson("Test wallet");
const EVERYBODY = [...PEOPLE, WALLET];

const pubkeyList = () => sql.join(EVERYBODY.map((p) => sql`${p.pubkey}`), sql`, `);

/** What one person did with one post today. Nothing, for most of them. */
function actsOn(person: TestPerson, post: EventRow, nowSec: number): NostrEvent[] {
  const roll = (what: string) => hashUnit(`${what}:${person.name}:${post.id}`);
  // Some posts are liked by nearly everybody, most by hardly anyone.
  const popularity = hashUnit(post.id) ** 2;
  const at = nowSec - Math.floor(roll("when") * 6 * 3600);
  const d = post.tags.find((t) => t[0] === "d")?.[1];
  const target = [["e", post.id], ["p", post.pubkey], ...(d === undefined ? [] : [["a", `${post.kind}:${post.pubkey}:${d}`]])];
  const sign = (by: TestPerson, kind: number, tags: string[][], content = "") =>
    finalizeEvent({ kind, created_at: at, tags, content }, by.sk);

  const acts: NostrEvent[] = [];
  if (roll("zap") < popularity / 2) {
    const sats = 21 + Math.floor(roll("sats") ** 3 * 5000);
    const request = sign(person, 9734, [...target, ["amount", String(sats * 1000)]]);
    // The invoice states the same amount (n = 100 millisats) or it is no payment.
    const invoice = `lnbc${sats * 10}n1qqdevseed`;
    acts.push(sign(WALLET, 9735, [...target, ["bolt11", invoice], ["description", JSON.stringify(request)]]));
  }
  // What is said in a space stays there: only the zaps count for one.
  if (post.h_tag) return acts;
  if (roll("like") < popularity) acts.push(sign(person, 7, target, "+"));
  if (roll("comment") < popularity / 3) {
    acts.push(sign(person, 1111, [["E", post.id], ["K", String(post.kind)], ...target], "Nice one"));
  }
  return acts;
}

/** Take out everything the test people did. */
export async function removeSeeded(): Promise<void> {
  // The rows of earlier versions of this script start with "deadseed".
  await db.execute(sql`DELETE FROM relay.events WHERE pubkey IN (${pubkeyList()}) OR id LIKE 'deadseed%'`);
  await db.execute(sql`DELETE FROM app.music_play_listeners WHERE pubkey IN (${pubkeyList()})`);
}

/** Replace whatever the test people did before. Returns how many acts and
 *  plays there are now. */
export async function seedEngagement(posts: EventRow[], nowSec: number): Promise<{ acts: number; plays: number }> {
  await removeSeeded();

  const month = 30 * 24 * 3600;
  const hello = EVERYBODY.map((p) =>
    finalizeEvent({ kind: 0, created_at: nowSec - month, tags: [], content: JSON.stringify({ name: p.name }) }, p.sk),
  );
  const acts = posts.flatMap((post) => PEOPLE.flatMap((person) => actsOn(person, post, nowSec)));
  const values = (event: NostrEvent, name: string) => event.tags.filter((t) => t[0] === name).map((t) => t[1]);
  const rows = [...hello, ...acts].map((e) => ({ ...e, e_tags: values(e, "e"), p_tags: values(e, "p") }));
  await db.execute(sql`
    INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig, e_tags, p_tags, first_seen)
    SELECT id, pubkey, created_at, kind, tags, content, sig, e_tags, p_tags, to_timestamp(created_at)
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      AS r(id text, pubkey text, created_at bigint, kind int, tags jsonb, content text, sig text, e_tags text[], p_tags text[])
  `);

  const plays = posts
    .filter((post) => post.kind === 31683)
    .flatMap((post) =>
      PEOPLE.filter((p) => hashUnit(`play:${p.name}:${post.id}`) < hashUnit(post.id)).map((p) => ({
        address: `31683:${post.pubkey}:${post.tags.find((t) => t[0] === "d")?.[1] ?? ""}`,
        pubkey: p.pubkey,
      })),
    );
  await db.execute(sql`
    INSERT INTO app.music_play_listeners (addressable_id, pubkey)
    SELECT address, pubkey FROM jsonb_to_recordset(${JSON.stringify(plays)}::jsonb) AS r(address text, pubkey text)
    ON CONFLICT DO NOTHING
  `);
  return { acts: acts.length, plays: plays.length };
}

async function main() {
  if (process.env.NODE_ENV === "production") {
    console.error("[seed] Refusing to run with NODE_ENV=production");
    process.exit(1);
  }

  const redis = getRedis();

  if (process.argv.includes("--clean")) {
    await removeSeeded();
    await redis.del(SEED_APPLIED_KEY);
    await computeTrending(redis);
    await discoveryService.rollupSpaceZaps();
    await discoveryService.computeDiscoveryScores();
    console.log("[seed] Removed the test people and everything they did");
    return;
  }

  const events = (await db.execute(sql`
    SELECT id, pubkey, kind, tags, h_tag
    FROM relay.events
    WHERE kind IN (1, 9, 22, 30023, 34236, 31683, 33123)
    ORDER BY created_at DESC
    LIMIT 500
  `)) as unknown as EventRow[];

  if (events.length === 0) {
    console.log("[seed] relay.events has no rankable content — publish something first.");
    return;
  }

  // Every counter this script touches is an INCR, so re-running it would
  // otherwise double the numbers. Two dedup sets keep the script idempotent:
  // SEED_APPLIED_KEY for the play counters it invents, and the ingest path's
  // own music:counted_events for the genre/tag zsets it shares with ingest.
  const alreadySeeded = await memberSet(redis, SEED_APPLIED_KEY, events.map((e) => e.id));
  const musicIds = events.filter((e) => e.kind === 31683 || e.kind === 33123).map((e) => e.id);
  const alreadyCounted = await memberSet(redis, "music:counted_events", musicIds);

  const pipeline = redis.pipeline();
  let played = 0;
  let hashtagged = 0;

  for (const event of events) {
    if (alreadySeeded.has(event.id)) continue;
    pipeline.sadd(SEED_APPLIED_KEY, event.id);

    // Music gets plays, keyed by addressable id (stable across edits) exactly
    // like musicService.recordPlay writes them.
    if (event.kind === 31683 || event.kind === 33123) {
      const dTag = event.tags?.find((t) => t[0] === "d")?.[1];
      const key = dTag ? `play_count:${event.kind}:${event.pubkey}:${dTag}` : `play_count:${event.id}`;
      pipeline.incrby(key, 5 + Math.floor(hashUnit(event.id) * 400));
      played++;

      // Genre/tag zsets back /music/genres and /music/tags/popular.
      if (!alreadyCounted.has(event.id)) {
        pipeline.sadd("music:counted_events", event.id);
        const genre = event.tags?.find((t) => t[0] === "genre")?.[1];
        if (genre) pipeline.zincrby("music:genre_counts", 1, genre);
        const hashtags = event.tags?.filter((t) => t[0] === "t" && t[1]) ?? [];
        for (const t of hashtags) pipeline.zincrby("music:tag_counts", 1, t[1]);
        if (hashtags.length > 0) hashtagged++;
      }
    }
  }

  await pipeline.exec();
  console.log(`[seed] play counters: ${played} music items (${alreadySeeded.size} events were already counted)`);

  if (played > 0 && hashtagged === 0) {
    // /music/tags/popular ranks `t` tags, which uploads simply may not carry —
    // an empty response there is missing input, not a broken ranking.
    console.log(
      "[seed] No music event carries a `t` hashtag, so /music/tags/popular stays empty. " +
        "/music/genres is populated from `genre` tags instead.",
    );
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const { acts, plays } = await seedEngagement(events, nowSec);
  console.log(`[seed] ${PEOPLE.length} test people: ${acts} likes, comments and zaps, ${plays} plays`);

  // Recompute the derived layers so the effect is visible immediately rather
  // than up to 30 minutes later.
  const trending = await computeTrending(redis);
  console.log(`[seed] trending: ${trending.stored} posts listed, ${trending.engaged} of all posts were engaged with`);

  const rollup = await discoveryService.rollupSpaceZaps();
  await discoveryService.computeDiscoveryScores();
  console.log(`[seed] ${rollup.spaces} spaces have zaps`);

  const stats = await computeProfileStats();
  console.log(`[seed] profile note_count: ${stats.profiles} profiles`);

  if (stats.profiles > 0) {
    // note_count backs /search/people ordering and is a 30-day window over
    // public kind:1 notes: seeded engagement can't put anything in a window no
    // content falls into.
    const noteWindowStart = nowSec - 30 * 24 * 3600;
    const [newestNote] = (await db.execute(sql`
      SELECT MAX(created_at)::bigint AS created_at
      FROM relay.events
      WHERE kind = 1 AND h_tag IS NULL AND visibility IS NULL
    `)) as unknown as Array<{ created_at: string | null }>;

    if (!newestNote?.created_at) {
      console.log(
        "[seed] No public kind:1 notes exist, so every profile reads note_count 0 — " +
          "publish a note to see /search/people ranking work.",
      );
    } else if (Number(newestNote.created_at) < noteWindowStart) {
      const ageDays = Math.floor((nowSec - Number(newestNote.created_at)) / 86400);
      console.log(
        `[seed] note_count's 30-day window is empty: the newest public note is ${ageDays} day(s) ` +
          `old, so every profile reads note_count 0 and /search/people ordering is flat. ` +
          `That is an empty window, not a broken ranking — publish something recent to see it rank.`,
      );
    }
  }
}

// Guard so tests can import from here without running the script.
const isMain =
  process.argv[1] != null && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("[seed] Failed:", err);
      process.exit(1);
    });
}
