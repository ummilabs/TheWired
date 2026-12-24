/**
 * What people did lately, as the rankings count it. Everything is read again
 * for each pass, so an event that arrives twice, or is deleted, needs no
 * bookkeeping.
 *
 * A person is counted when the relay has known them for a while and they are in
 * good standing (`ESTABLISHED_AFTER_HOURS`), once per post and kind of action,
 * and never for their own post.
 */
import { setImmediate } from "node:timers/promises";
import { sql, type SQL } from "drizzle-orm";
import { db } from "../db/connection.js";
import { verifyEvent } from "../lib/nostr/eventVerifier.js";
import { ESTABLISHED_AFTER_HOURS, TRENDING } from "../lib/ranking/params.js";
import type { EngagedPost, NewPost } from "../lib/ranking/trending.js";
import { parseZapClaim, type ZapClaim } from "../lib/ranking/zapClaim.js";
import { suspensionService } from "./suspensionService.js";

export interface Window {
  /** Unix seconds, both ends included. */
  since: number;
  now: number;
}

const textList = (values: string[]) => sql`jsonb_array_elements_text(${JSON.stringify(values)}::jsonb)`;

/** SQL: `pubkey` is not suspended or shadowed. */
export async function notSuspended(pubkey: SQL): Promise<SQL> {
  const suspended = await suspensionService.suspendedSet();
  return sql`${pubkey} NOT IN (SELECT ${textList([...suspended])})`;
}

/** SQL: `pubkey` is not banned from the space. A ban that has run out is none. */
export function notBanned(spaceId: SQL, pubkey: SQL): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM app.bans ban
    WHERE ban.space_id = ${spaceId} AND ban.pubkey = ${pubkey}
      AND (ban.expires_at IS NULL OR ban.expires_at > EXTRACT(EPOCH FROM NOW())))`;
}

/**
 * SQL: has the relay known `pubkey` for a while? By the time it stored
 * something of theirs, which is the one date nobody else can set. The oldest
 * event is looked at first, so for most accounts this is one index step.
 */
function isEstablished(pubkey: SQL): SQL {
  return sql`COALESCE((
    SELECT true FROM relay.events seen
    WHERE seen.pubkey = ${pubkey}
      AND seen.first_seen < NOW() - ${ESTABLISHED_AFTER_HOURS} * INTERVAL '1 hour'
    ORDER BY seen.created_at LIMIT 1), false)`;
}

/** Those of `pubkeys` that count. */
async function countedAmong(pubkeys: string[]): Promise<Set<string>> {
  if (pubkeys.length === 0) return new Set();
  const pubkey = sql`p.pubkey`;
  const rows = (await db.execute(
    sql`SELECT ${pubkey} FROM ${textList(pubkeys)} AS p(pubkey)
        WHERE ${isEstablished(pubkey)} AND ${await notSuspended(pubkey)}`,
  )) as unknown as { pubkey: string }[];
  return new Set(rows.map((r) => r.pubkey));
}

/** One paid zap by somebody who counts. */
export interface Zap {
  payer: string;
  /** An event id, or an address. */
  ref: string;
  sats: number;
}

/** Most receipts read per pass, the newest first. Each may cost a signature. */
const MAX_RECEIPTS = 5_000;
/** Signatures checked before other work gets a turn. */
const CHECKS_PER_TURN = 5;

/**
 * The zaps of the window. The payer has to have signed the request inside the
 * receipt, in the window: a receipt that repeats somebody's request, today's or
 * last year's, adds nothing. Zaps without a name (their request is signed with
 * a throwaway key) are never from somebody the relay knows, and do not count.
 *
 * The receipt itself is taken as it is. Whether the wallet service of the
 * person who was zapped signed it can only be asked there.
 */
export async function readZaps({ since, now }: Window): Promise<Zap[]> {
  const receipts = (await db.execute(
    sql`SELECT tags FROM relay.events
        WHERE kind = 9735 AND created_at BETWEEN ${since} AND ${now}
        ORDER BY created_at DESC
        LIMIT ${MAX_RECEIPTS}`,
  )) as unknown as { tags: string[][] }[];
  const claims = receipts
    .map((r) => parseZapClaim(r.tags))
    .filter((c): c is ZapClaim => c !== null && c.request.created_at >= since);
  const counted = await countedAmong([...new Set(claims.map((c) => c.request.pubkey))]);

  const zaps = new Map<string, Zap>();
  let checked = 0;
  for (const { request, ref, sats } of claims) {
    if (zaps.has(request.id) || !counted.has(request.pubkey)) continue;
    if (++checked % CHECKS_PER_TURN === 0) await setImmediate();
    if (verifyEvent(request)) zaps.set(request.id, { payer: request.pubkey, ref, sats });
  }
  return [...zaps.values()];
}

/** What each payer paid for each post, up to the limit per person. */
function paidPerPerson(zaps: Zap[]): Zap[] {
  const paid = new Map<string, Zap>();
  for (const zap of zaps) {
    const key = `${zap.payer} ${zap.ref}`;
    const sats = (paid.get(key)?.sats ?? 0) + zap.sats;
    paid.set(key, { ...zap, sats: Math.min(sats, TRENDING.sats.perPerson) });
  }
  return [...paid.values()];
}

/**
 * SQL: the posts an event `e` is about, as event ids and addresses.
 *
 *  - A reply credits the note it answers and the one the thread started with.
 *    NIP-10 marks them; without marks they are the last `e` tag and the first.
 *    A tag marked "mention" is neither, and nor is one of an event that has
 *    only those.
 *  - A comment (NIP-22) credits what the discussion is about, its root (`E`,
 *    `A`), however deep it hangs.
 *  - A reaction or a repost names its one target last.
 *
 * An event that names many posts lifts two of them at most.
 */
const REFS = sql.raw(`
  CASE
    WHEN e.kind = 1 AND e.tags @? 'strict $[*] ? (@[0] == "e" && (@[3] == "reply" || @[3] == "root" || @[3] == "mention"))'
      THEN ARRAY[
        jsonb_path_query_first(e.tags, 'strict $[*] ? (@[0] == "e" && @[3] == "reply")') ->> 1,
        jsonb_path_query_first(e.tags, 'strict $[*] ? (@[0] == "e" && @[3] == "root")') ->> 1]
    WHEN e.kind = 1
      THEN ARRAY[e.e_tags[1], e.e_tags[cardinality(e.e_tags)]]
    WHEN e.kind = 1111
      THEN ARRAY[
        COALESCE(jsonb_path_query_first(e.tags, 'strict $[*] ? (@[0] == "E")') ->> 1, e.e_tags[1]),
        COALESCE(jsonb_path_query_first(e.tags, 'strict $[*] ? (@[0] == "A")') ->> 1,
                 jsonb_path_query_first(e.tags, 'strict $[*] ? (@[0] == "a")') ->> 1)]
    ELSE ARRAY[
        e.e_tags[cardinality(e.e_tags)],
        jsonb_path_query_first(e.tags, 'strict $[*] ? (@[0] == "a")') ->> 1]
  END`);

/** Run a query without compiling it first. These have long plans over few rows:
 *  for one this size Postgres would spend as long compiling as running. */
async function readPlain<Row>(query: SQL): Promise<Row[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL jit = off`);
    return (await tx.execute(query)) as unknown as Row[];
  });
}

const kindList = (kinds: readonly number[]) => sql.raw(kinds.join(", "));

/**
 * SQL: the rows of the relation `acts`, each with the post its `ref` names, by
 * event id or by address (`kind:pubkey:d`). A ref that is neither names none.
 *
 * Ids are looked up one by one. Addresses are matched in one pass over all
 * addressable events: a lookup may go through the index on `d` alone, and one
 * account can store thousands of events with the same `d`, then name them all.
 */
function withPosts(acts: string): SQL {
  const select = `SELECT ${acts}.*, post.id, post.pubkey AS author, post.kind, post.created_at,
           post.h_tag, post.h_tags, post.visibility FROM ${acts}`;
  return sql.raw(`
    ${select} CROSS JOIN LATERAL (SELECT * FROM relay.events WHERE id = ${acts}.ref LIMIT 1) post
    UNION ALL
    ${select} JOIN relay.events post ON post.kind || ':' || post.pubkey || ':' || post.d_tag = ${acts}.ref
    WHERE post.kind BETWEEN 30000 AND 39999`);
}

interface EngagementRow {
  id: string;
  author: string;
  kind: number;
  created_at: string;
  zappers: number;
  sats: string;
  commenters: number;
  reposters: number;
  reactors: number;
  listeners: number;
}

/**
 * The posts of `kinds` that somebody engaged with in the window, however old
 * the post is, with what they did. Reads the window's events once.
 */
export async function readEngagement(kinds: readonly number[], window: Window): Promise<EngagedPost[]> {
  const { since, now } = window;
  const zaps = JSON.stringify(paidPerPerson(await readZaps(window)));
  const person = sql`p.pubkey`;
  const rows = await readPlain<EngagementRow>(sql`
    WITH acts AS MATERIALIZED (
      SELECT DISTINCT e.pubkey, r.ref, 0 AS sats,
             CASE WHEN e.kind = 7 THEN 'reaction' WHEN e.kind IN (6, 16) THEN 'repost' ELSE 'comment' END AS act
      FROM relay.events e CROSS JOIN LATERAL unnest(${REFS}) AS r(ref)
      WHERE e.kind IN (1, 6, 7, 16, 1111)
        AND e.created_at BETWEEN ${since} AND ${now}
        AND NOT (e.kind = 7 AND e.content = '-')
        AND r.ref IS NOT NULL
      UNION ALL
      SELECT pubkey, addressable_id, 0, 'play' FROM app.music_play_listeners
      WHERE last_played_at >= to_timestamp(${since})
      UNION ALL
      SELECT z.payer, z.ref, z.sats, 'zap'
      FROM jsonb_to_recordset(${zaps}::jsonb) AS z(payer text, ref text, sats int)
    ),
    people AS MATERIALIZED (
      SELECT p.pubkey FROM (SELECT DISTINCT pubkey FROM acts) p
      WHERE ${isEstablished(person)} AND ${await notSuspended(person)}
    ),
    counted AS MATERIALIZED (SELECT acts.* FROM acts JOIN people USING (pubkey)),
    hits AS (${withPosts("counted")})
    SELECT id, author, kind, created_at,
           COUNT(DISTINCT pubkey) FILTER (WHERE act = 'zap')::int AS zappers,
           SUM(sats) AS sats,
           COUNT(DISTINCT pubkey) FILTER (WHERE act = 'comment')::int AS commenters,
           COUNT(DISTINCT pubkey) FILTER (WHERE act = 'repost')::int AS reposters,
           COUNT(DISTINCT pubkey) FILTER (WHERE act = 'reaction')::int AS reactors,
           COUNT(DISTINCT pubkey) FILTER (WHERE act = 'play')::int AS listeners
    FROM hits
    WHERE pubkey <> author AND kind IN (${kindList(kinds)}) AND h_tag IS NULL AND visibility IS NULL
    GROUP BY id, author, kind, created_at`);

  return rows.map((r) => ({
    eventId: r.id,
    author: r.author,
    kind: r.kind,
    createdAt: Number(r.created_at),
    engagement: {
      zappers: r.zappers,
      sats: Number(r.sats),
      commenters: r.commenters,
      reposters: r.reposters,
      reactors: r.reactors,
      listeners: r.listeners,
    },
  }));
}

export interface SpaceZaps {
  spaceId: string;
  /** How many people zapped something in the space. */
  people: number;
  sats: number;
}

/**
 * The window's zaps on what was posted into spaces, per space; a post in
 * several counts for each. Nobody who is suspended, or banned from the space,
 * lifts it, by paying or by being paid.
 */
export async function readSpaceZaps(window: Window): Promise<SpaceZaps[]> {
  const zaps = JSON.stringify(paidPerPerson(await readZaps(window)));
  return readPlain<SpaceZaps>(sql`
    WITH paid AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${zaps}::jsonb) AS z(payer text, ref text, sats int)
    )
    SELECT "spaceId", COUNT(*)::int AS people, SUM(sats)::int AS sats
    FROM (
      SELECT space.id AS "spaceId", LEAST(SUM(zap.sats), ${TRENDING.sats.perPerson}) AS sats
      FROM (${withPosts("paid")}) zap CROSS JOIN LATERAL unnest(zap.h_tags) AS space(id)
      WHERE zap.payer <> zap.author
        AND ${notBanned(sql`space.id`, sql`zap.payer`)} AND ${notBanned(sql`space.id`, sql`zap.author`)}
        AND ${await notSuspended(sql`zap.author`)}
      GROUP BY space.id, zap.payer
    ) per_person
    GROUP BY "spaceId"`);
}

/** The newest posts of each of `kinds` in the window, for a list with room:
 *  those of established authors first, and no more by one author than a list
 *  takes. A reply is not one of them: it means little without its thread. */
export async function readNewest(kinds: readonly number[], { since, now }: Window): Promise<NewPost[]> {
  const rows = (await db.execute(sql`
    WITH own AS MATERIALIZED (
      SELECT * FROM (
        SELECT id, pubkey, kind, created_at,
               ROW_NUMBER() OVER (PARTITION BY kind, pubkey ORDER BY created_at DESC) AS nth
        FROM relay.events
        WHERE kind IN (${kindList(kinds)}) AND created_at BETWEEN ${since} AND ${now}
          AND h_tag IS NULL AND visibility IS NULL
          AND NOT (kind = 1 AND COALESCE(cardinality(e_tags), 0) > 0)
      ) e
      WHERE nth <= ${TRENDING.author.maxPosts}
    ),
    authors AS MATERIALIZED (
      SELECT p.pubkey, ${isEstablished(sql`p.pubkey`)} AS established
      FROM (SELECT DISTINCT pubkey FROM own) p
      WHERE ${await notSuspended(sql`p.pubkey`)}
    )
    SELECT * FROM (
      SELECT own.id, own.pubkey, own.kind, own.created_at, authors.established,
             ROW_NUMBER() OVER (PARTITION BY own.kind ORDER BY authors.established DESC, own.created_at DESC) AS place
      FROM own JOIN authors USING (pubkey)
    ) e
    WHERE place <= ${2 * TRENDING.listSize}`)) as unknown as {
    id: string;
    pubkey: string;
    kind: number;
    created_at: string;
    established: boolean;
  }[];
  return rows.map((r) => ({
    eventId: r.id,
    author: r.pubkey,
    kind: r.kind,
    createdAt: Number(r.created_at),
    established: r.established,
  }));
}
