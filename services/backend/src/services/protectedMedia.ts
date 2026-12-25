/**
 * Which files an owner's private and space releases have named
 * (app.protected_media), so that a file stays closed when its release is gone.
 * docs/MUSIC_VISIBILITY.md §Blob protection.
 *
 * The relay keeps one version per address and removes a deleted release for
 * good, so what a release names has to be noted while it is there. The ingester
 * cannot do that: the relay never sends it an event with a `visibility` tag.
 * workers/protectedMediaRecorder.ts reads them from relay.events instead.
 */
import { sql } from "drizzle-orm";
import { db } from "../db/connection.js";

type Connection = Pick<typeof db, "execute">;

/** As much of a `d` tag as is kept. An index entry has a size limit, and one
 *  release with an endless `d` must not stop the others from being noted. */
const D_TAG_CHARS = 500;

/** The current version at the address noted in `m`, as `e`. The limit makes
 *  Postgres look it up by its author, whatever it expects of the filters. */
const CURRENT_VERSION = sql`LATERAL (
  SELECT content, tags, visibility IS NOT NULL OR h_tag IS NOT NULL AS protected
  FROM relay.events
  WHERE pubkey = m.pubkey AND kind = m.kind AND left(d_tag, ${D_TAG_CHARS}) = m.d_tag
  LIMIT 1
) e`;

/** Content in the shape of a NIP-44 payload (base64, version byte 2): the
 *  desktop's private releases, whose files the backend cannot see. */
const ENCRYPTED = sql`e.content ~ '^A[g-v][A-Za-z0-9+/]{130,}={0,2}$'`;

/** Is the file older than the upload states? The migration that brought them
 *  wrote `public` on every owner row there was, covers included. */
const OLDER_THAN_STATES = sql`EXISTS (
  SELECT 1 FROM app.blobs b JOIN app.schema_migrations s ON s.filename = '0035_media_storage.sql'
  WHERE b.sha256 = o.sha256 AND to_timestamp(b.uploaded) <= s.applied_at)`;

/** Note the files that protected releases name now; with `since`, only of the
 *  releases the relay stored from then on. */
export async function recordProtectedMedia(since?: string): Promise<void> {
  await db.execute(sql`
    WITH releases AS MATERIALIZED (
      SELECT pubkey, kind, left(d_tag, ${D_TAG_CHARS}) AS d_tag, tags
      FROM relay.events
      WHERE kind IN (31683, 33123, 30119)
        AND (visibility IS NOT NULL OR h_tag IS NOT NULL)
        AND d_tag IS NOT NULL
        ${since ? sql`AND first_seen >= ${since}::timestamptz` : sql``}
    )
    INSERT INTO app.protected_media (sha256, pubkey, kind, d_tag)
    SELECT DISTINCT o.sha256, r.pubkey, r.kind, r.d_tag
    FROM releases r
    CROSS JOIN LATERAL jsonb_array_elements(r.tags) AS t(tag)
    CROSS JOIN LATERAL regexp_matches(t.tag::text, '[0-9a-f]{64}', 'g') AS found(sha)
    JOIN app.blob_owners o ON o.sha256 = found.sha[1] AND o.pubkey = r.pubkey
    WHERE t.tag->>0 IN ('imeta', 'x', 'url', 'image', 'thumb')
    ON CONFLICT DO NOTHING`);
}

/** Note a file that stays when its protected release is deleted: the release
 *  may have been up for less time than the recorder needs to come past. */
export async function noteProtectedFile(
  sha256: string,
  release: { kind: number; pubkey: string; slug: string },
  conn: Connection,
): Promise<void> {
  await conn.execute(sql`
    INSERT INTO app.protected_media (sha256, pubkey, kind, d_tag)
    SELECT sha256, pubkey, ${release.kind}::int, left(${release.slug}, ${D_TAG_CHARS}) FROM app.blob_owners
    WHERE sha256 = ${sha256} AND pubkey = ${release.pubkey}
    ON CONFLICT DO NOTHING`);
}

/**
 * The owners a file is closed to once no release names it: those one of whose
 * protected releases did. Nobody when the file is still somebody's to share by
 * its plain URL:
 *  - an owner put it up for everyone, and not as a track. A file from before
 *    the upload states says so of every owner, so there it does not count for
 *    one whose own protected release named it;
 *  - a release that is still up may need it without saying so: an encrypted one
 *    that took the place of the protected release (from an owner who never
 *    published the file, any encrypted one), or a `moved` stub, whose file
 *    belongs to a release under another key.
 */
export async function ownersOfClosedFile(sha256: string): Promise<string[]> {
  const rows = (await db.execute(sql`
    WITH m AS (SELECT pubkey, kind, d_tag FROM app.protected_media WHERE sha256 = ${sha256})
    SELECT o.pubkey,
           EXISTS (SELECT 1 FROM m WHERE m.pubkey = o.pubkey) AS closed,
           (o.upload_state = 'public'
              AND NOT EXISTS (
                SELECT 1 FROM app.music_uploads u WHERE u.sha256 = o.sha256 AND u.pubkey = o.pubkey)
              AND NOT (${OLDER_THAN_STATES} AND EXISTS (SELECT 1 FROM m WHERE m.pubkey = o.pubkey)))
           OR EXISTS (
              SELECT 1 FROM m CROSS JOIN ${CURRENT_VERSION}
              WHERE m.pubkey = o.pubkey AND (${ENCRYPTED} OR e.tags @> '[["moved"]]'::jsonb))
           OR (NOT EXISTS (SELECT 1 FROM m WHERE m.pubkey = o.pubkey) AND EXISTS (
              SELECT 1 FROM relay.events e
              WHERE e.pubkey = o.pubkey AND e.kind IN (31683, 33123) AND ${ENCRYPTED})) AS shared
    FROM app.blob_owners o
    WHERE o.sha256 = ${sha256} AND EXISTS (SELECT 1 FROM m)`)) as unknown as Array<{
    pubkey: string;
    closed: boolean;
    shared: boolean;
  }>;
  if (rows.some((r) => r.shared)) return [];
  return rows.filter((r) => r.closed).map((r) => r.pubkey);
}

/** The owner uploads the file again, so it starts over: forget the releases
 *  that no longer name it. */
export async function forgetGoneReleases(sha256: string, pubkey: string, conn: Connection = db): Promise<void> {
  await conn.execute(sql`
    DELETE FROM app.protected_media m
    WHERE m.sha256 = ${sha256} AND m.pubkey = ${pubkey}
      AND NOT EXISTS (
        SELECT 1 FROM ${CURRENT_VERSION}
        WHERE e.protected AND strpos(e.tags::text, m.sha256) > 0)`);
}
