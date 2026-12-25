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
import { SQL_NOT_MOVED, SQL_NOT_UNLISTED } from "../lib/musicListing.js";
import { ESTABLISHED_AFTER_HOURS, TRENDING } from "../lib/ranking/params.js";
import type { EngagedPost, NewPost } from "../lib/ranking/trending.js";
import { parseZapClaim } from "../lib/ranking/zapClaim.js";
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

/** Run a query without compiling it first. These have long plans over few rows:
 *  for one this size Postgres would spend as long compiling as running. */
async function readPlain<Row>(query: SQL): Promise<Row[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL jit = off`);
    return (await tx.execute(query)) as unknown as Row[];
  });
}

/** One zap by somebody who counts. */
export interface Zap {
  payer: string;
  /** An event id, or an address. */
  ref: string;
  sats: number;
}

/** Receipts looked into per pass, and of those the most with one payer's name.
 *  Each may cost a signature check. */
const MAX_RECEIPTS = 5_000;
const MAX_RECEIPTS_PER_PAYER = 200;
/** How many are held in memory at a time. */
const RECEIPTS_PER_PAGE = 200;
/** Signatures checked before other work gets a turn. */
const CHECKS_PER_TURN = 5;
/** Characters. A request is about a thousand long, an invoice a few hundred. A
 *  receipt with more than this is passed over. */
const MAX_REQUEST_LENGTH = 16_384;
const MAX_INVOICE_LENGTH = 4_096;
/** Bytes as stored, for all tags of a receipt together. */
const MAX_RECEIPT_SIZE = 32_768;

/** SQL: the value of the receipt `e`'s first tag by this name. */
const receiptTag = (name: string) =>
  sql.raw(`jsonb_path_query_first(e.tags, 'strict $[*] ? (@[0] == "${name}")') ->> 1`);

/**
 * The receipts of the window worth looking into: those whose request names a
 * payer who counts. Everybody's newest comes first, then everybody's second,
 * and so on, so where the limit cuts, it cuts those with the most.
 *
 * The name is picked out of the request's text. Parsing it here would fail the
 * whole query on one bad receipt; `readZaps` parses those that are left.
 */
async function receiptsOfPeople({ since, now }: Window): Promise<{ id: string; payer: string }[]> {
  const person = sql`p.pubkey`;
  return readPlain(sql`
    WITH receipts AS MATERIALIZED (
      SELECT e.id, e.created_at,
             substr(ltrim(split_part(r.request, '"pubkey"', -1), E' :\\t\\r\\n'), 2, 64) AS payer
      FROM relay.events e
      CROSS JOIN LATERAL (
        SELECT ${receiptTag("description")} AS request, ${receiptTag("bolt11")} AS invoice OFFSET 0
      ) r
      WHERE e.kind = 9735 AND e.created_at BETWEEN ${since} AND ${now}
        AND pg_column_size(e.tags) <= ${MAX_RECEIPT_SIZE}
        AND length(r.request) <= ${MAX_REQUEST_LENGTH} AND length(r.invoice) <= ${MAX_INVOICE_LENGTH}
    ),
    people AS MATERIALIZED (
      SELECT p.pubkey FROM (SELECT DISTINCT payer AS pubkey FROM receipts) p
      WHERE ${isEstablished(person)} AND ${await notSuspended(person)}
    )
    SELECT id, payer FROM (
      SELECT receipts.*, ROW_NUMBER() OVER (PARTITION BY payer ORDER BY created_at DESC, id) AS nth
      FROM receipts JOIN people ON people.pubkey = receipts.payer
    ) r
    WHERE nth <= ${MAX_RECEIPTS_PER_PAYER}
    ORDER BY nth, created_at DESC
    LIMIT ${MAX_RECEIPTS}`);
}

/**
 * The zaps of the window. The payer has to have signed the request inside the
 * receipt, in the window: a receipt that repeats somebody's request, today's or
 * last year's, adds nothing. Zaps without a name (their request is signed with
 * a throwaway key) are never from somebody the relay knows, and do not count.
 */
export async function readZaps(window: Window): Promise<Zap[]> {
  const receipts = await receiptsOfPeople(window);
  const zaps = new Map<string, Zap>();
  let checked = 0;
  for (let at = 0; at < receipts.length; at += RECEIPTS_PER_PAGE) {
    const payerOf = new Map(receipts.slice(at, at + RECEIPTS_PER_PAGE).map((r) => [r.id, r.payer]));
    const page = (await db.execute(
      sql`SELECT e.id, ${receiptTag("description")} AS request, ${receiptTag("bolt11")} AS invoice
          FROM relay.events e WHERE e.id IN (SELECT ${textList([...payerOf.keys()])})`,
    )) as unknown as { id: string; request: string; invoice: string }[];
    for (const receipt of page) {
      const claim = parseZapClaim([["description", receipt.request], ["bolt11", receipt.invoice]]);
      if (!claim || zaps.has(claim.request.id)) continue;
      const { request, ref, sats } = claim;
      if (request.pubkey !== payerOf.get(receipt.id) || request.created_at < window.since) continue;
      if (++checked % CHECKS_PER_TURN === 0) await setImmediate();
      if (verifyEvent(request)) zaps.set(request.id, { payer: request.pubkey, ref, sats });
    }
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
           post.tags, post.h_tag, post.h_tags, post.visibility, post.expires_at FROM ${acts}`;
  return sql.raw(`
    ${select} CROSS JOIN LATERAL (SELECT * FROM relay.events WHERE id = ${acts}.ref LIMIT 1) post
    UNION ALL
    ${select} JOIN relay.events post ON post.kind || ':' || post.pubkey || ':' || post.d_tag = ${acts}.ref
    WHERE post.kind BETWEEN 30000 AND 39999`);
}

/**
 * SQL: may the post be in a list for everybody, going by its own row? The public
 * gate has the last word (workers/trendingComputer.ts), but only on the posts
 * that were chosen: what it would turn away must not take one of its author's
 * few places first.
 */
const listable = (now: number) => sql`
  h_tag IS NULL AND visibility IS NULL AND (expires_at IS NULL OR expires_at > ${now})
  AND ${sql.raw(SQL_NOT_UNLISTED)} AND ${sql.raw(SQL_NOT_MOVED)}`;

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
    WHERE pubkey <> author AND kind IN (${kindList(kinds)}) AND ${listable(now)}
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
  /** All of their zaps together. The score has a limit of its own
   *  (lib/ranking/spaces.ts). */
  sats: number;
}

/**
 * The window's zaps on what was posted into spaces, per space; a post in
 * several counts for each. Nobody who is suspended, or banned from the space,
 * lifts it, by paying or by being paid.
 */
export async function readSpaceZaps(window: Window): Promise<SpaceZaps[]> {
  const zaps = JSON.stringify(await readZaps(window));
  const rows = await readPlain<{ spaceId: string; people: number; sats: string }>(sql`
    WITH paid AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${zaps}::jsonb) AS z(payer text, ref text, sats bigint)
    )
    SELECT space.id AS "spaceId", COUNT(DISTINCT zap.payer)::int AS people, SUM(zap.sats) AS sats
    FROM (${withPosts("paid")}) zap CROSS JOIN LATERAL (SELECT DISTINCT unnest(zap.h_tags) AS id) space
    WHERE zap.payer <> zap.author
      AND ${notBanned(sql`space.id`, sql`zap.payer`)} AND ${notBanned(sql`space.id`, sql`zap.author`)}
      AND ${await notSuspended(sql`zap.author`)}
    GROUP BY space.id`);
  return rows.map((r) => ({ ...r, sats: Math.min(Number(r.sats), Number.MAX_SAFE_INTEGER) }));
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
          AND ${listable(now)}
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
