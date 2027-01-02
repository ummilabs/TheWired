/**
 * Who is trusted, kept in the database: follow lists come in, people come out.
 * The rules are in lib/nostrFeed/trust.ts.
 */
import { setImmediate } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { db } from "../../db/connection.js";
import { verifyEvent } from "../../lib/nostr/eventVerifier.js";
import { isHexId, readEvent } from "../../lib/nostrFeed/event.js";
import { LIMITS, TRUST } from "../../lib/nostrFeed/params.js";
import { circleOf, FollowGraph, isPlausible, packKeys, secondRing, unpackKeys } from "../../lib/nostrFeed/trust.js";

const CONTACTS = 3;
/** Lists asked for at a time, from each relay. */
const AUTHORS_PER_REQUEST = 50;
const GROUPS_AT_ONCE = 3;

/** Asks relays for events, each event once per relay. Never throws. */
export type Ask = (filters: Record<string, unknown>[], onEvent: (event: unknown) => void) => Promise<{ complete: boolean }>;

export async function loadPeople(): Promise<Map<string, number>> {
  const found = (await db.execute(sql`SELECT pubkey, weight FROM app.nostr_feed_people`)) as unknown as
    { pubkey: string; weight: number }[];
  return new Map(found.map((r) => [r.pubkey, Number(r.weight)]));
}

/** Seconds since the people in use were worked out, or null without any, or
 *  when they come from other start accounts or older rules. */
export async function peopleAge(seeds: readonly string[]): Promise<number | null> {
  const [row] = (await db.execute(
    sql`SELECT EXTRACT(EPOCH FROM NOW() - MIN(ranked_at))::float8 AS age, MIN(circle) AS circle FROM app.nostr_feed_people`,
  )) as unknown as { age: number | null; circle: string | null }[];
  return row?.age == null || row.circle !== circleOf(seeds) ? null : row.age;
}

/** Read the lists of these accounts that are newer than the ones we have, a few
 *  accounts at a time. */
async function updateLists(asks: readonly Ask[], authors: readonly string[], now: number, signal?: AbortSignal): Promise<void> {
  const groups = Array.from({ length: Math.ceil(authors.length / AUTHORS_PER_REQUEST) }, (_, i) =>
    authors.slice(i * AUTHORS_PER_REQUEST, (i + 1) * AUTHORS_PER_REQUEST)).values();
  const worker = async () => {
    for (const group of groups) {
      // Before a group is noted as read, which it would not be.
      signal?.throwIfAborted();
      await updateGroup(asks, group, now, signal);
    }
  };
  await Promise.all(Array.from({ length: GROUPS_AT_ONCE }, worker));
}

async function updateGroup(asks: readonly Ask[], group: readonly string[], now: number, signal?: AbortSignal): Promise<void> {
  const ids = JSON.stringify(group);
  // What is not asked for: lists we have, and lists of people who left.
  const after = new Map(
    ((await db.execute(sql`
      SELECT pubkey, MAX(at) AS at FROM (
        SELECT pubkey, created_at AS at FROM app.nostr_feed_follows
        UNION ALL SELECT pubkey, until FROM app.nostr_feed_vanished
      ) x WHERE pubkey IN (SELECT jsonb_array_elements_text(${ids}::jsonb)) GROUP BY pubkey`)) as unknown as
      { pubkey: string; at: string }[]).map((r) => [r.pubkey, Number(r.at)]),
  );
  const newest = new Map<string, { at: number; follows: string }>();
  await Promise.all(asks.map(async (ask) => {
    // One relay has one list of each. More checks than that are not its due.
    let checks = group.length * 2;
    await ask([{ kinds: [CONTACTS], authors: group }], (raw) => {
      const e = readEvent(raw, LIMITS.listFrame);
      if (!e || e.kind !== CONTACTS || !group.includes(e.pubkey) || e.created_at > now + 600) return;
      if (e.created_at <= Math.max(after.get(e.pubkey) ?? 0, newest.get(e.pubkey)?.at ?? 0)) return;
      // Checked and packed right here. Held as they came, the lists of a relay
      // that wants to would fill the memory.
      if (checks-- <= 0 || !verifyEvent(e)) return;
      const follows = new Set<string>();
      for (const t of e.tags) if (t[0] === "p" && isHexId(t[1])) follows.add(t[1]);
      // Kept as empty when it is too long: it is this person's list, and it
      // says nothing.
      newest.set(e.pubkey, { at: e.created_at, follows: follows.size > TRUST.maxFollows ? "" : packKeys([...follows]).toString("hex") });
    });
  }));
  signal?.throwIfAborted();
  for (const [pubkey, { at, follows }] of newest) {
    await db.execute(sql`
      INSERT INTO app.nostr_feed_follows (pubkey, created_at, follows)
      VALUES (${pubkey}, ${at}, decode(${follows}, 'hex'))
      ON CONFLICT (pubkey) DO UPDATE SET created_at = EXCLUDED.created_at, follows = EXCLUDED.follows
        WHERE EXCLUDED.created_at > app.nostr_feed_follows.created_at`);
  }
  await db.execute(sql`
    UPDATE app.nostr_feed_follows SET checked_at = NOW()
    WHERE pubkey IN (SELECT jsonb_array_elements_text(${ids}::jsonb))`);
}

async function storedLists(pubkeys: readonly string[]): Promise<Map<string, string[]>> {
  const found = (await db.execute(sql`
    SELECT pubkey, follows FROM app.nostr_feed_follows
    WHERE pubkey IN (SELECT jsonb_array_elements_text(${JSON.stringify(pubkeys)}::jsonb))`)) as unknown as
    { pubkey: string; follows: Uint8Array }[];
  return new Map(found.map((r) => [r.pubkey, unpackKeys(r.follows)]));
}

export interface RefreshResult {
  lists: number;
  people: number;
  /** False: the result looked like a failed read, and the old one stays. */
  used: boolean;
}

/** Read the follow lists again and work out who counts. */
export async function refreshPeople(seeds: readonly string[], asks: readonly Ask[], now = Math.floor(Date.now() / 1000), signal?: AbortSignal): Promise<RefreshResult> {
  await updateLists(asks, seeds, now, signal);
  const ring = secondRing(seeds, await storedLists(seeds));
  await updateLists(asks, ring, now, signal);

  const graph = new FollowGraph();
  const readers = [...seeds, ...ring];
  for (let i = 0; i < readers.length; i += 200) {
    for (const [pubkey, follows] of await storedLists(readers.slice(i, i + 200))) graph.add(pubkey, follows);
    await setImmediate();
  }
  const people = graph.people(seeds);
  const circle = circleOf(seeds);
  const [inUse] = (await db.execute(sql`
    SELECT COUNT(*)::int AS n, MIN(circle) AS circle FROM app.nostr_feed_people`)) as unknown as { n: number; circle: string | null }[];
  if (!isPlausible(people.length, inUse.n, inUse.circle === circle)) return { lists: graph.listCount, people: people.length, used: false };

  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM app.nostr_feed_people`);
    for (let i = 0; i < people.length; i += 5_000) {
      await tx.execute(sql`
        INSERT INTO app.nostr_feed_people (pubkey, weight, followers, circle)
        SELECT pubkey, weight, followers, ${circle}
        FROM jsonb_to_recordset(${JSON.stringify(people.slice(i, i + 5_000))}::jsonb) AS x(pubkey text, weight real, followers integer)`);
    }
  });
  return { lists: graph.listCount, people: people.length, used: true };
}
