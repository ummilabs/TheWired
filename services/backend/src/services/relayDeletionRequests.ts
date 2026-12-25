import { sql, type SQL } from "drizzle-orm";
import { db } from "../db/connection.js";
import type { DeletionStatus } from "../db/schema/reports.js";
import { getMeilisearchClient } from "../lib/meilisearch.js";
import { escapeMsFilter } from "../lib/meiliFilter.js";
import { KIND_VANISH, accountDeletionService } from "./accountDeletionService.js";
import { suspensionService } from "./suspensionService.js";

/**
 * Account deletions that start from a request to vanish (NIP-62, kind 62)
 * which our relay took from some client, without a call to DELETE /account.
 *
 * The relay acts on such a request itself and keeps one row per account in
 * `relay.vanished`: up to when it holds, the event, and when it was taken. The
 * worker compares these rows with `app.account_deletions`, so a request that
 * came while the backend was away counts like any other.
 *
 *  - A request counts when its date and the moment the relay took it are both
 *    after the backend's first look (`app.relay_requests_since`). The relay
 *    also records requests it stored before it acted on them, at its start.
 *  - Accounts that have something here get the purge of DELETE /account, up to
 *    the date of the request, and WAIT after the relay took it.
 *  - Most accounts that ask every relay have nothing here but, maybe, what the
 *    ingester keeps of anybody: a profile, their name on a report, documents in
 *    the search index. That goes for many accounts at once, after the purges.
 */

/** DELETE /account may follow, and only there can the account say what happens
 *  to the spaces it created. */
const WAIT = sql.raw("interval '10 minutes'");

/** Accounts without anything here: how many at once, and how long a pass goes on
 *  with them. */
const BATCH = 500;
const BATCHES_MS = 60_000;

/** Where the purge finds something of an account. A table that is added to the
 *  purge belongs here too: test/services/accountDeletionBounds.test.ts tries
 *  each one by itself. */
const HOLDS: ReadonlyArray<readonly [table: string, account: string]> = [
  ["app.push_devices", "pubkey"],
  ["app.push_subscriptions", "pubkey"],
  ["app.notification_queue", "pubkey"],
  ["app.notification_preferences", "pubkey"],
  ["app.watched_by", "author_pubkey"],
  ["app.watched_by", "watcher_pubkey"],
  ["app.nip05_identities", "pubkey"],
  ["app.account_clients", "pubkey"],
  ["app.relay_tunnels", "owner_pubkey"],
  ["app.spaces", "creator_pubkey"],
  ["app.space_members", "pubkey"],
  ["app.member_roles", "pubkey"],
  ["app.member_onboarding_state", "pubkey"],
  ["app.member_engagement", "pubkey"],
  ["app.space_feed_sources", "pubkey"],
  ["app.invites", "created_by"],
  ["app.listing_requests", "requester_pubkey"],
  ["app.space_relays", "registered_by"],
  ["app.pinned_messages", "pinned_by"],
  ["app.scheduled_messages", "scheduled_by"],
  ["relay.group_members", "pubkey"],
  ["relay.group_roles", "pubkey"],
  ["relay.group_member_changes", "pubkey"],
  ["app.music_play_daily", "split_part(addressable_id, ':', 2)"],
  ["app.music_play_listeners", "split_part(addressable_id, ':', 2)"],
  ["app.music_play_listeners", "pubkey"],
  ["app.saved_album_versions", "split_part(addressable_id, ':', 2)"],
  ["app.saved_album_versions", "pubkey"],
  ["app.music_uploads", "pubkey"],
  ["app.music_revisions", "pubkey"],
  ["app.music_proposals", "proposer_pubkey"],
  ["app.music_proposals", "owner_pubkey"],
  ["app.blob_owners", "pubkey"],
];

/** What the ingester keeps of anybody whose events our relay takes. It alone is
 *  no reason for a purge: `clearRows` takes it. */
const OF_ANYBODY: typeof HOLDS = [
  ["app.cached_profiles", "pubkey"],
  ["app.reports", "reporter_pubkey"],
];

/** A newer request takes the place of the deletion on record. One of DELETE
 *  /account keeps its own, and the choice for the spaces that came with it,
 *  until it is through. */
const givesWay = (deletion: SQL) => sql`(${deletion}.status = 'complete' OR ${deletion}.from_relay)`;

/** Requests of the relay's record that no deletion covers. */
const uncovered = (which: SQL) => sql`
  SELECT v.pubkey, v.vanished_upto, v.event_id
  FROM relay.vanished v
  CROSS JOIN app.relay_requests_since s
  LEFT JOIN app.account_deletions d ON d.pubkey = v.pubkey
  WHERE (d.pubkey IS NULL OR (${givesWay(sql`d`)} AND d.vanish_created_at < v.vanished_upto)) AND ${which}`;

const SINCE_THE_FIRST_LOOK = sql`(v.recorded_at >= s.since AND v.vanished_upto >= EXTRACT(EPOCH FROM s.since))`;
const DUE = uncovered(sql`${SINCE_THE_FIRST_LOOK} AND v.recorded_at <= now() - ${WAIT}`);

/** Those requests as `asked`, and as `held` the accounts among them that have
 *  something here, or a purge that is not through. One semi-join per table: a
 *  few accounts are looked up by index, and for thousands each table is read
 *  once and not once per account. */
const lookUp = (requests: SQL, tables = HOLDS) => sql`
  WITH asked AS MATERIALIZED (${requests}), held AS (${sql.join(
    [
      ...tables.map(([table, account]) => `${table} WHERE ${account} = asked.pubkey`),
      "app.account_deletions d WHERE d.pubkey = asked.pubkey AND d.status = 'pending'",
    ].map((rows) => sql.raw(`SELECT asked.pubkey FROM asked WHERE EXISTS (SELECT 1 FROM ${rows})`)),
    sql` UNION `,
  )})`;

/** Put requests of `asked` on record as account deletions. Of the event only
 *  its id and date are kept: the relay has the event. */
const record = (status: DeletionStatus, which: SQL) => sql`
  INSERT INTO app.account_deletions AS a
         (pubkey, vanish_event_id, vanish_created_at, vanish_event, from_relay, status, requested_at, completed_at)
  SELECT pubkey, event_id, vanished_upto, '{}'::jsonb, TRUE, ${status},
         to_timestamp(LEAST(vanished_upto, EXTRACT(EPOCH FROM now()))),
         ${status === "complete" ? sql`now()` : sql`NULL::timestamptz`}
  FROM asked WHERE ${which}
  ON CONFLICT (pubkey) DO UPDATE SET
         vanish_event_id = excluded.vanish_event_id, vanish_created_at = excluded.vanish_created_at,
         vanish_event = excluded.vanish_event, from_relay = TRUE, status = excluded.status,
         requested_at = excluded.requested_at, completed_at = excluded.completed_at, owned_spaces = NULL
   WHERE ${givesWay(sql`a`)} AND a.vanish_created_at < excluded.vanish_created_at
  RETURNING 1`;

const rowsOf = async <T>(query: SQL) => (await db.execute(query)) as unknown as T[];
const list = (keys: string[]) => sql.join(keys.map((k) => sql`${k}`), sql`, `);

/** The first look sets the starting point. False while the relay has no record
 *  of requests at all (one from before its migration 012). */
async function ready(): Promise<boolean> {
  await db.execute(sql`INSERT INTO app.relay_requests_since DEFAULT VALUES ON CONFLICT DO NOTHING`);
  const [row] = await rowsOf<{ there: boolean }>(sql`SELECT to_regclass('relay.vanished') IS NOT NULL AS there`);
  return row.there;
}

export const relayDeletionRequests = {
  /** Put the accounts that have something here on record, for
   *  accountDeletionService.resumePending() to purge. */
  async take(): Promise<number> {
    if (!(await ready())) return 0;
    const taken = await rowsOf(sql`${lookUp(DUE)} ${record("pending", sql`pubkey IN (SELECT pubkey FROM held)`)}`);
    if (taken.length > 0) accountDeletionService.invalidate();
    return taken.length;
  },

  /** Clear what is kept of the accounts that have nothing else here, and put
   *  them on record as done. */
  async clearTheRest(): Promise<number> {
    if (!(await ready())) return 0;
    const start = Date.now();
    let n = 0;
    while (Date.now() - start < BATCHES_MS) {
      const rows = await rowsOf<{ pubkey: string }>(
        sql`${lookUp(sql`${DUE} LIMIT ${BATCH}`)} SELECT pubkey FROM asked WHERE pubkey NOT IN (SELECT pubkey FROM held)`,
      );
      if (rows.length === 0) break;
      const keys = rows.map((r) => r.pubkey);
      await clearRows(keys);
      await clearSearch(keys);
      n += (await rowsOf(sql`WITH asked AS (${DUE}) ${record("complete", sql`pubkey IN (${list(keys)})`)}`)).length;
    }
    return n;
  },

  /** Accounts with something here that asked before the starting point. They
   *  stay as they are until somebody sets an earlier one. */
  async older(): Promise<{ count: number; since: Date } | null> {
    if (!(await ready())) return null;
    const [row] = await rowsOf<{ count: number; since: string }>(
      sql`${lookUp(uncovered(sql`NOT ${SINCE_THE_FIRST_LOOK}`), [...HOLDS, ...OF_ANYBODY])}
          SELECT (SELECT COUNT(*)::int FROM held) AS count, since FROM app.relay_requests_since`,
    );
    return row ? { count: row.count, since: new Date(row.since) } : null;
  },
};

/** `OF_ANYBODY`, as far as it is from before the request. The report stays. */
async function clearRows(keys: string[]): Promise<void> {
  await db.execute(
    sql`DELETE FROM app.cached_profiles p USING relay.vanished v
        WHERE p.pubkey IN (${list(keys)}) AND v.pubkey = p.pubkey AND COALESCE(p.created_at, 0) <= v.vanished_upto`,
  );
  await db.execute(
    sql`UPDATE app.reports r SET reporter_pubkey = NULL FROM relay.vanished v
        WHERE r.reporter_pubkey IN (${list(keys)}) AND v.pubkey = r.reporter_pubkey
          AND r.created_at <= to_timestamp(v.vanished_upto)`,
  );
}

async function clearSearch(keys: string[]): Promise<void> {
  const ms = getMeilisearchClient();
  const filter = `pubkey IN [${keys.map((k) => `"${escapeMsFilter(k)}"`).join(", ")}]`;
  for (const index of ["events", "tracks", "albums", "profiles"]) await ms.index(index).deleteDocuments({ filter });
  // That took all of theirs. What they have published since goes back; the
  // profile among it can be from another relay.
  const active = await rowsOf<{ pubkey: string }>(
    sql`SELECT pubkey FROM relay.events WHERE pubkey IN (${list(keys)}) AND kind <> ${KIND_VANISH}
        UNION SELECT pubkey FROM app.cached_profiles WHERE pubkey IN (${list(keys)})`,
  );
  for (const { pubkey } of active) {
    if (!(await suspensionService.isSuspended(pubkey))) await suspensionService.reindexSearchDocs(pubkey);
  }
}
