/**
 * Public events: the one place that decides whether a nostr event may be shown
 * to an anonymous reader on the web (share pages, the embed card, oEmbed, the
 * preview image and the public JSON API).
 *
 * Deny by default. An event is public only when ALL of these hold, checked in
 * the SQL that reads it and again in code on the row that comes back:
 *
 *  - its kind is on the allowlist below (profiles, notes, reposts, pictures,
 *    videos, articles, music). Everything else is never rendered: DMs and their
 *    seals and rumors, gift wraps, shared project keys, app data, lists with
 *    encrypted halves, drafts, zaps, wallet and signer traffic, auth;
 *  - it has no `h` tag (space content is member-only) and no `visibility` tag;
 *  - it has not expired (NIP-40, the `expires_at` column and the tag itself);
 *  - it was not deleted by its author (kind 5, the relay's deletion ledger) or
 *    removed by an operator (tombstone);
 *  - its author is not suspended or shadowed;
 *  - its content does not look like ciphertext (a NIP-04 `…?iv=…` payload or a
 *    NIP-44 base64 blob), a backstop for an encrypted blob posted as a note.
 *
 * Callers apply the same gate to everything a page pulls in (quotes, reply
 * parents, a repost's embedded original, mention cards, an album's tracks, and
 * the profiles behind the names and pictures).
 * A denial never says why: missing, private, encrypted, deleted, expired and
 * suspended all come back as `null`. So does a failed read, which is also
 * counted (lib/stopgap.ts) so that no page is cached for it.
 */
import { sql, type SQL } from "drizzle-orm";
import { db } from "../db/connection.js";
import { noteStopgap } from "../lib/stopgap.js";
import { parseProfileContent, type ParsedProfileContent } from "./profileCacheService.js";
import { suspensionService } from "./suspensionService.js";

/** Kinds an anonymous reader may see. Order matches the plan's list. */
export const RENDERABLE_KINDS = [
  0, 1, 6, 16, 20, 21, 22, 30023, 31683, 33123, 30119, 34235, 34236,
] as const;

const RENDERABLE = new Set<number>(RENDERABLE_KINDS);

/** The allowlisted kinds that are addressable (`kind:pubkey:d`). */
export const ADDRESSABLE_KINDS = new Set<number>([30023, 31683, 33123, 30119, 34235, 34236]);

export function isRenderableKind(kind: number): boolean {
  return RENDERABLE.has(kind);
}

export interface PublicEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** NIP-04: base64 ciphertext, `?iv=`, base64 IV. */
const NIP04_RE = /^[A-Za-z0-9+/]+={0,2}\?iv=[A-Za-z0-9+/]+={0,2}$/;
/** One unbroken base64 token. */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
/** The shortest NIP-44 v2 payload (version + nonce + padded 32 bytes + MAC = 99
 *  bytes) is 132 base64 characters. A single token that long is not prose. */
const NIP44_MIN_CHARS = 132;

/** Does `content` look like an encrypted payload rather than text? */
export function isCiphertextShaped(content: string): boolean {
  const s = content.trim();
  if (s.length === 0) return false;
  if (NIP04_RE.test(s)) return true;
  if (s.length >= NIP44_MIN_CHARS && BASE64_RE.test(s)) return true;
  return false;
}

/** Latest `created_at` accepted (2106-02-07, the u32 limit). */
export const MAX_CREATED_AT = 2 ** 32;

/** Unix seconds now. */
export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * The gate, in code, on one event's own fields. The SQL gate
 * (`publicGateSql`) checks the same things plus the ledger lookups (deletions,
 * tombstones, suspensions) that need the database; `getPublicEvent` runs both.
 */
export function passesCodeGate(event: PublicEvent, now = nowSeconds()): boolean {
  if (!event || typeof event !== "object") return false;
  if (!RENDERABLE.has(event.kind)) return false;
  if (typeof event.id !== "string" || !HEX64.test(event.id)) return false;
  if (typeof event.pubkey !== "string" || !HEX64.test(event.pubkey)) return false;
  // A time the pages can print: `new Date(...).toISOString()` throws past
  // about 8.6e12 s, and a signed event can carry any integer.
  if (!Number.isSafeInteger(event.created_at) || event.created_at < 0 || event.created_at > MAX_CREATED_AT) {
    return false;
  }
  if (!Array.isArray(event.tags) || typeof event.content !== "string") return false;
  for (const tag of event.tags) {
    if (!Array.isArray(tag)) return false;
    const name = tag[0];
    if (name === "h" || name === "visibility") return false;
    if (name === "expiration") {
      const at = Number(tag[1]);
      if (!/^\d{1,15}$/.test(String(tag[1] ?? "")) || at <= now) return false;
    }
  }
  if (isCiphertextShaped(event.content)) return false;
  return true;
}

/**
 * SQL: does the event `k` take the event `e` back? An author's kind 5 does, by
 * naming its id, or its address in a deletion no older than this version.
 */
const TAKES_BACK = sql.raw(`
      k.kind = 5 AND k.pubkey = e.pubkey
      AND (
        k.e_tags @> ARRAY[e.id]::text[]
        OR k.tags @> jsonb_build_array(jsonb_build_array('e', e.id))
        OR (e.d_tag IS NOT NULL AND k.created_at >= e.created_at
            AND k.tags @> jsonb_build_array(jsonb_build_array('a', e.kind::text || ':' || e.pubkey || ':' || e.d_tag)))
      )`);

/**
 * The gate as a SQL predicate over a `relay.events` row aliased `e`. Every
 * clause narrows; none widens. The tag-level checks look at the JSON as well
 * as the relay's columns, so an empty-valued `h` / `visibility` tag (which the
 * relay leaves out of its columns) still denies.
 *
 * `takenBack` is a query with a row when `e` was taken back. By default it goes
 * through the author's kind 5 events, for each `e` again; `publicRowsSql` has
 * done that for all of its rows by then.
 */
export function publicGateSql(
  now: number,
  takenBack: SQL = sql`SELECT 1 FROM relay.events k WHERE ${TAKES_BACK}`,
): SQL {
  const kinds = sql.join(RENDERABLE_KINDS.map((k) => sql`${k}`), sql`, `);
  return sql`(
    e.kind IN (${kinds})
    AND e.h_tag IS NULL
    AND COALESCE(cardinality(e.h_tags), 0) = 0
    AND e.visibility IS NULL
    AND (e.expires_at IS NULL OR e.expires_at > ${now})
    AND jsonb_typeof(e.tags) = 'array'
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(e.tags) AS t(tag)
      WHERE jsonb_typeof(t.tag) <> 'array'
         OR t.tag->>0 IN ('h', 'visibility')
         OR (t.tag->>0 = 'expiration' AND CASE
               WHEN t.tag->>1 ~ '^[0-9]{1,15}$' THEN (t.tag->>1)::bigint <= ${now}
               ELSE true
             END)
    )
    AND NOT EXISTS (
      SELECT 1 FROM relay.deleted_events d
      WHERE d.event_id = e.id AND d.pubkey = e.pubkey
    )
    AND NOT EXISTS (
      SELECT 1 FROM relay.deleted_addresses da
      WHERE e.d_tag IS NOT NULL AND da.kind = e.kind AND da.pubkey = e.pubkey
        AND da.d_tag = e.d_tag AND da.deleted_upto >= e.created_at
    )
    AND NOT EXISTS (${takenBack})
    AND NOT EXISTS (
      SELECT 1 FROM relay.tombstones tb
      WHERE tb.event_id = e.id AND tb.restored_at IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM relay.suspended_pubkeys s
      WHERE s.pubkey = e.pubkey AND s.lifted_at IS NULL
    )
  )`;
}

/**
 * The gate for a list: the public ones among the rows `candidates` selects,
 * which are whole rows of `relay.events`. It answers as if each had been asked
 * about alone, but goes through an author's kind 5 events once, however many of
 * the rows are theirs, and holds one against a row only when it has the row's id
 * or address in it somewhere: without that, the rule above cannot hold either.
 *
 * The rows are looked up by name in a JSON object and not by a join: which join
 * Postgres takes depends on its statistics, and some of them compare every name
 * with every row, or keep a copy of the whole kind 5 event for each name in it.
 * (`OFFSET 0`: each author's kind 5 events by index, for the same reason.)
 */
export function publicRowsSql(candidates: SQL, now: number): SQL {
  const rowsByName = sql`(SELECT rows_by_name FROM named)`;
  return sql`
    WITH found AS MATERIALIZED (${candidates}),
    named AS MATERIALIZED (
      SELECT jsonb_object_agg(name, rows) AS rows_by_name
      FROM (
        SELECT part.name, jsonb_agg(jsonb_build_object(
                 'id', e.id, 'pubkey', e.pubkey, 'kind', e.kind, 'd_tag', e.d_tag, 'created_at', e.created_at)) AS rows
        FROM found e
        CROSS JOIN LATERAL (VALUES (e.id), (e.kind::text || ':' || e.pubkey || ':' || e.d_tag)) AS part(name)
        WHERE part.name IS NOT NULL
        GROUP BY part.name
      ) by_name
    ),
    taken_back AS MATERIALIZED (
      SELECT DISTINCT e.id
      FROM (SELECT DISTINCT pubkey FROM found) author
      CROSS JOIN LATERAL (SELECT * FROM relay.events WHERE kind = 5 AND pubkey = author.pubkey OFFSET 0) k
      CROSS JOIN LATERAL jsonb_array_elements_text(
        jsonb_path_query_array(k.tags, '$[*][*]') || COALESCE(to_jsonb(k.e_tags), '[]')
      ) AS part(name)
      CROSS JOIN LATERAL jsonb_to_recordset(${rowsByName} -> part.name)
        AS e(id text, pubkey text, kind int, d_tag text, created_at bigint)
      WHERE ${rowsByName} ? part.name AND ${TAKES_BACK}
    )
    SELECT e.id, e.pubkey, e.created_at, e.kind, e.tags, e.content, e.sig
    FROM found e
    WHERE ${publicGateSql(now, sql`SELECT 1 FROM taken_back t WHERE t.id = e.id`)}`;
}

let warned = false;

/** Run a gated read; any database error is a denial (logged once). */
async function gatedRows(query: SQL): Promise<PublicEvent[]> {
  try {
    const rows = (await db.execute(query)) as unknown as PublicEvent[];
    warned = false;
    return rows.map((r) => ({ ...r, created_at: Number(r.created_at) }));
  } catch (err) {
    if (!warned) {
      console.warn("[publicEvents] gated read failed, denying:", (err as Error).message);
      warned = true;
    }
    noteStopgap();
    return [];
  }
}

/** The code half of the gate plus the (cached) suspension check. */
async function finalCheck(event: PublicEvent | undefined, now: number): Promise<PublicEvent | null> {
  if (!event || !passesCodeGate(event, now)) return null;
  if (await suspensionService.isSuspended(event.pubkey)) return null;
  return event;
}

/** A public event by id, or null. */
export async function getPublicEvent(id: string): Promise<PublicEvent | null> {
  if (typeof id !== "string" || !HEX64.test(id)) return null;
  const now = nowSeconds();
  const [row] = await gatedRows(
    sql`SELECT e.id, e.pubkey, e.created_at, e.kind, e.tags, e.content, e.sig
        FROM relay.events e
        WHERE e.id = ${id} AND ${publicGateSql(now)}
        LIMIT 1`,
  );
  return finalCheck(row, now);
}

/**
 * The newest version of an addressable event, if that version is public. An
 * older public version never stands in for a newer private one.
 */
export async function getPublicAddress(
  kind: number,
  pubkey: string,
  d: string,
): Promise<PublicEvent | null> {
  if (!ADDRESSABLE_KINDS.has(kind) || !HEX64.test(pubkey) || typeof d !== "string") return null;
  const now = nowSeconds();
  const [row] = await gatedRows(
    sql`SELECT e.id, e.pubkey, e.created_at, e.kind, e.tags, e.content, e.sig
        FROM (
          SELECT * FROM relay.events
          WHERE kind = ${kind} AND pubkey = ${pubkey} AND d_tag = ${d}
          ORDER BY created_at DESC, id ASC
          LIMIT 1
        ) e
        WHERE ${publicGateSql(now)}`,
  );
  return finalCheck(row, now);
}

export interface AddressRef {
  kind: number;
  pubkey: string;
  d: string;
}

/** Parse `kind:pubkey:d` (d may contain colons). */
export function parseAddress(coord: string): AddressRef | null {
  if (typeof coord !== "string") return null;
  const [kindStr, pubkey, ...rest] = coord.split(":");
  const kind = Number(kindStr);
  if (!Number.isInteger(kind) || !pubkey || !HEX64.test(pubkey) || rest.length === 0) return null;
  return { kind, pubkey, d: rest.join(":") };
}

/**
 * Batch form for an album's or playlist's tracks: the public newest version of
 * each address, in the order asked. Denied and missing ones are left out.
 */
export async function getPublicAddresses(refs: AddressRef[], limit = 100): Promise<PublicEvent[]> {
  const wanted = refs
    .filter((r) => ADDRESSABLE_KINDS.has(r.kind) && HEX64.test(r.pubkey) && typeof r.d === "string")
    .slice(0, limit);
  if (wanted.length === 0) return [];
  const now = nowSeconds();
  const tuples = sql.join(
    wanted.map((r) => sql`(${r.kind}::int, ${r.pubkey}::text, ${r.d}::text)`),
    sql`, `,
  );
  const newest = sql`
    SELECT DISTINCT ON (kind, pubkey, d_tag) *
    FROM relay.events
    WHERE (kind, pubkey, d_tag) IN (${tuples})
    ORDER BY kind, pubkey, d_tag, created_at DESC, id ASC`;
  const rows = await gatedRows(publicRowsSql(newest, now));
  const suspended = await suspensionService.suspendedSet();
  const byAddr = new Map<string, PublicEvent>();
  for (const row of rows) {
    if (!passesCodeGate(row, now) || suspended.has(row.pubkey)) continue;
    const d = row.tags.find((t) => t[0] === "d")?.[1] ?? "";
    byAddr.set(`${row.kind}:${row.pubkey}:${d}`, row);
  }
  const out: PublicEvent[] = [];
  const seen = new Set<string>();
  for (const r of wanted) {
    const key = `${r.kind}:${r.pubkey}:${r.d}`;
    const ev = byAddr.get(key);
    if (ev && !seen.has(key)) {
      out.push(ev);
      seen.add(key);
    }
  }
  return out;
}

/**
 * Does this server hold a trace of the event that a copy from elsewhere must
 * never override: the row itself (public or not) or an operator removal; and,
 * once the author is known, a deletion by that author (the relay's ledger or
 * a stored kind 5).
 *
 * The ledger is checked only against the author: the relay records a
 * stranger's kind 5 naming any id (keyed to the stranger), so counting every
 * ledger row would let anyone hide someone else's note from the share pages.
 * Errors count as a trace (deny).
 */
export async function hasLocalTrace(id: string, author?: string): Promise<boolean> {
  if (!HEX64.test(id)) return true;
  const byAuthor = author && HEX64.test(author)
    ? sql`OR EXISTS (SELECT 1 FROM relay.deleted_events WHERE event_id = ${id} AND pubkey = ${author})
          OR EXISTS (SELECT 1 FROM relay.events k
                     WHERE k.kind = 5 AND k.pubkey = ${author}
                       AND (k.e_tags @> ARRAY[${id}]::text[]
                            OR k.tags @> jsonb_build_array(jsonb_build_array('e', ${id}::text))))`
    : sql``;
  try {
    const [row] = (await db.execute(
      sql`SELECT (
            EXISTS (SELECT 1 FROM relay.events WHERE id = ${id})
            OR EXISTS (SELECT 1 FROM relay.tombstones WHERE event_id = ${id})
            ${byAuthor}
          ) AS present`,
    )) as unknown as Array<{ present: boolean }>;
    return row?.present !== false;
  } catch {
    noteStopgap();
    return true;
  }
}

/**
 * For a copy found elsewhere (a repost's embedded original, a relay fetch):
 * whether anything here says it must not be shown. By id, as `hasLocalTrace`
 * with its author. By author: suspended or shadowed now; or a request to vanish
 * the relay honoured, or an account deleted through this server, at or after
 * this version (neither leaves a record of each event it deleted). By address,
 * when it is addressable: a recorded address deletion or a stored kind 5 from
 * the author naming the address, made at or after this version; or an operator
 * removal of any version (the removal keeps the event, so its `d` is known).
 * Errors count as a trace (deny).
 */
export async function hasLocalTraceOf(ev: PublicEvent): Promise<boolean> {
  if (await hasLocalTrace(ev.id, ev.pubkey)) return true;
  const createdAt = Number(ev.created_at);
  let byAddress = sql``;
  if (ev.kind >= 30000 && ev.kind < 40000) {
    const d = ev.tags.find((t) => t[0] === "d")?.[1] ?? "";
    const coord = `${ev.kind}:${ev.pubkey}:${d}`;
    byAddress = sql`
      OR EXISTS (SELECT 1 FROM relay.deleted_addresses
                  WHERE kind = ${ev.kind} AND pubkey = ${ev.pubkey} AND d_tag = ${d}
                    AND deleted_upto >= ${createdAt})
      OR EXISTS (SELECT 1 FROM relay.events k
                  WHERE k.kind = 5 AND k.pubkey = ${ev.pubkey} AND k.created_at >= ${createdAt}
                    AND k.tags @> jsonb_build_array(jsonb_build_array('a', ${coord}::text)))
      OR EXISTS (SELECT 1 FROM relay.tombstones tb
                  WHERE tb.kind = ${ev.kind} AND tb.pubkey = ${ev.pubkey} AND tb.restored_at IS NULL
                    AND tb.event -> 'tags' @> jsonb_build_array(jsonb_build_array('d', ${d}::text)))`;
  }
  try {
    const [row] = (await db.execute(
      sql`SELECT (
            EXISTS (SELECT 1 FROM relay.suspended_pubkeys WHERE pubkey = ${ev.pubkey} AND lifted_at IS NULL)
            OR EXISTS (SELECT 1 FROM relay.vanished WHERE pubkey = ${ev.pubkey} AND vanished_upto >= ${createdAt})
            OR EXISTS (SELECT 1 FROM app.account_deletions
                        WHERE pubkey = ${ev.pubkey} AND vanish_created_at >= ${createdAt})
            ${byAddress}
          ) AS present`,
    )) as unknown as Array<{ present: boolean }>;
    return row?.present !== false;
  } catch {
    noteStopgap();
    return true;
  }
}

/** Same as `hasLocalTrace` for an address. */
export async function hasLocalAddressTrace(kind: number, pubkey: string, d: string): Promise<boolean> {
  try {
    const [row] = (await db.execute(
      sql`SELECT (
            EXISTS (SELECT 1 FROM relay.events WHERE kind = ${kind} AND pubkey = ${pubkey} AND d_tag = ${d})
            OR EXISTS (SELECT 1 FROM relay.deleted_addresses
                       WHERE kind = ${kind} AND pubkey = ${pubkey} AND d_tag = ${d})
          ) AS present`,
    )) as unknown as Array<{ present: boolean }>;
    return row?.present !== false;
  } catch {
    noteStopgap();
    return true;
  }
}

/**
 * Is this account suspended or shadowed? Asked of the database: the list
 * `suspensionService` keeps is taken as empty when it can't be read, which
 * suits search but not a page about the account itself. Here an error counts
 * as yes (deny).
 */
export async function isAccountHidden(pubkey: string): Promise<boolean> {
  try {
    const rows = (await db.execute(
      sql`SELECT 1 FROM relay.suspended_pubkeys WHERE pubkey = ${pubkey} AND lifted_at IS NULL`,
    )) as unknown as unknown[];
    return rows.length > 0;
  } catch {
    noteStopgap();
    return true;
  }
}

/** What an account's profile says, as far as an anonymous reader may see it. */
export interface PublicProfile extends ParsedProfileContent {
  pubkey: string;
}

/**
 * The public profiles among `pubkeys` (the first `limit`): each account's
 * current kind 0, through the same gate as any other event. Never from
 * `app.cached_profiles`, which isn't told when a profile is deleted, blanked
 * or taken back with a request to vanish.
 */
export async function getPublicProfiles(pubkeys: string[], limit = 100): Promise<PublicProfile[]> {
  const wanted = pubkeys.filter((pk) => HEX64.test(pk)).slice(0, limit);
  if (wanted.length === 0) return [];
  const now = nowSeconds();
  const rows = await gatedRows(
    sql`SELECT e.id, e.pubkey, e.created_at, e.kind, e.tags, e.content, e.sig
        FROM (
          SELECT DISTINCT ON (pubkey) *
          FROM relay.events
          WHERE kind = 0 AND pubkey IN (${sql.join(wanted.map((pk) => sql`${pk}`), sql`, `)})
          ORDER BY pubkey, created_at DESC, id ASC
        ) e
        WHERE ${publicGateSql(now)}`,
  );
  const out: PublicProfile[] = [];
  for (const row of rows) {
    const profile = passesCodeGate(row, now) ? parseProfileContent(row.content) : null;
    if (profile) out.push({ pubkey: row.pubkey, ...profile });
  }
  return out;
}

/** How many public kind-1 replies point at `id` (capped). */
export async function countPublicReplies(id: string, cap = 999): Promise<number> {
  if (!HEX64.test(id)) return 0;
  const now = nowSeconds();
  try {
    const [row] = (await db.execute(
      sql`SELECT count(*)::int AS n FROM (
            SELECT 1 FROM relay.events e
            WHERE e.kind = 1 AND e.e_tags @> ARRAY[${id}]::text[]
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(e.tags) AS r(tag)
                WHERE r.tag->>0 = 'e' AND r.tag->>1 = ${id}
                  AND COALESCE(r.tag->>3, '') IN ('', 'reply', 'root')
              )
              AND ${publicGateSql(now)}
            LIMIT ${cap + 1}
          ) x`,
    )) as unknown as Array<{ n: number }>;
    return Math.min(Number(row?.n ?? 0), cap + 1);
  } catch {
    noteStopgap();
    return 0;
  }
}
