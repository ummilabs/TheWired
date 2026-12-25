//! SQLite-backed event store for the embedded in-process relay (Decentralized
//! Spaces M6). Mirrors the Postgres `event_store` semantics — store with
//! replaceable/addressable handling, filter query, and NIP-50 search — but with
//! no Postgres-specific features:
//!   - `tags` is a JSON TEXT column; p/e tags live in an `event_tags` child
//!     table (indexed) instead of Postgres array columns,
//!   - NIP-50 search uses FTS5 instead of tsvector/GIN,
//!   - `= ANY($n)` becomes `IN (?, …)` via a `QueryBuilder`.
//!
//! Gated behind the `embedded` Cargo feature so the production (Postgres) relay
//! never pulls the SQLite driver.

use sqlx::sqlite::SqlitePoolOptions;
use sqlx::{QueryBuilder, Sqlite, SqliteConnection, SqlitePool};

use crate::nostr::access;
use crate::nostr::event::Event;
use crate::nostr::filter::Filter;
use crate::nostr::report_gate::KIND_REPORT;
use crate::nostr::vanish::{VanishOutcome, KIND_VANISH};
use crate::nostr::wrap_gate::{event_expiration, ReadCtx, KIND_GIFT_WRAP};

/// Hard cap on rows per query (matches the Postgres store / strfry).
const MAX_QUERY_LIMIT: i64 = 500;

/// Schema for the embedded relay. Idempotent (`IF NOT EXISTS`).
pub(crate) const SCHEMA: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS events (
    id          TEXT PRIMARY KEY,
    pubkey      TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    kind        INTEGER NOT NULL,
    tags        TEXT NOT NULL DEFAULT '[]',
    content     TEXT NOT NULL DEFAULT '',
    sig         TEXT NOT NULL,
    d_tag       TEXT,
    h_tag       TEXT,
    visibility  TEXT,
    expires_at  INTEGER,
    self_published INTEGER NOT NULL DEFAULT 0,
    first_seen  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_events_kind_created ON events (kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_first_seen   ON events (first_seen);
CREATE INDEX IF NOT EXISTS idx_events_expires_at   ON events (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_pubkey_kind  ON events (pubkey, kind);
CREATE INDEX IF NOT EXISTS idx_events_htag         ON events (h_tag) WHERE h_tag IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_created      ON events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_pubkey_created ON events (pubkey, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_d_tag        ON events (d_tag) WHERE d_tag IS NOT NULL;

-- Replaceable (0,3,10000-19999) and addressable (30000-39999) uniqueness.
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_replaceable ON events (pubkey, kind)
    WHERE (kind = 0 OR kind = 3 OR (kind >= 10000 AND kind < 20000));
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_addressable ON events (pubkey, kind, d_tag)
    WHERE (kind >= 30000 AND kind < 40000) AND d_tag IS NOT NULL;

-- p/e tag filters (Postgres array columns → child table).
CREATE TABLE IF NOT EXISTS event_tags (
    event_id  TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    tag_name  TEXT NOT NULL,
    tag_value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_tags ON event_tags (tag_name, tag_value);
-- Deleting an event cascades here: without this each one scans the table.
CREATE INDEX IF NOT EXISTS idx_event_tags_event ON event_tags (event_id);

-- NIP-50 full-text search (tsvector/GIN → FTS5 external-content table).
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(content, content='events', content_rowid='rowid');
CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
    INSERT INTO events_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
    INSERT INTO events_fts(events_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;

-- NIP-29 group state (relay-authoritative; the embedded relay owns membership).
CREATE TABLE IF NOT EXISTS groups (
    group_id   TEXT PRIMARY KEY,
    name       TEXT NOT NULL DEFAULT '',
    picture    TEXT,
    about      TEXT,
    is_private INTEGER NOT NULL DEFAULT 0,
    is_closed  INTEGER NOT NULL DEFAULT 0,
    edited_at  INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL REFERENCES groups(group_id) ON DELETE CASCADE,
    pubkey   TEXT NOT NULL,
    PRIMARY KEY (group_id, pubkey)
);
CREATE TABLE IF NOT EXISTS group_roles (
    group_id TEXT NOT NULL REFERENCES groups(group_id) ON DELETE CASCADE,
    pubkey   TEXT NOT NULL,
    role     TEXT NOT NULL DEFAULT 'member',
    PRIMARY KEY (group_id, pubkey, role)
);

-- Ids of deleted groups, never given out again, and when each member of a
-- group last changed (mirrors Postgres migration 014).
CREATE TABLE IF NOT EXISTS retired_groups (
    group_id   TEXT PRIMARY KEY,
    retired_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS group_member_changes (
    group_id   TEXT NOT NULL REFERENCES groups(group_id) ON DELETE CASCADE,
    pubkey     TEXT NOT NULL,
    changed_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, pubkey)
);

-- Deletions stick (security audit 2026-10; mirrors Postgres migrations 007 +
-- 010): ids / addresses a NIP-09 or NIP-29 deletion covered are refused on
-- re-insert. One row per (event id, author).
CREATE TABLE IF NOT EXISTS deleted_events (
    event_id   TEXT NOT NULL,
    pubkey     TEXT NOT NULL,
    deleted_by TEXT NOT NULL,
    deleted_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (event_id, pubkey)
);
CREATE TABLE IF NOT EXISTS deleted_addresses (
    kind         INTEGER NOT NULL,
    pubkey       TEXT NOT NULL,
    d_tag        TEXT NOT NULL,
    deleted_upto INTEGER NOT NULL,
    deleted_by   TEXT NOT NULL,
    deleted_at   INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (kind, pubkey, d_tag)
);

-- NIP-62 requests to vanish (mirrors Postgres migration 012).
CREATE TABLE IF NOT EXISTS vanished (
    pubkey        TEXT PRIMARY KEY,
    vanished_upto INTEGER NOT NULL,
    event_id      TEXT NOT NULL,
    recorded_at   INTEGER NOT NULL DEFAULT (unixepoch())
);
"#;

/// Open (and create) a file-backed SQLite database at filesystem `path` and
/// apply the schema. Creates the file (and enables WAL) if missing. Use
/// [`connect_memory`] for an ephemeral in-memory db (tests).
pub async fn connect(path: &str) -> anyhow::Result<SqlitePool> {
    let opts = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal);
    let pool = SqlitePoolOptions::new().connect_with(opts).await?;
    sqlx::raw_sql(SCHEMA).execute(&pool).await?;
    backfill_event_tags(&pool).await?;
    ensure_wire_v1_columns(&pool).await?;
    ensure_first_seen_column(&pool).await?;
    ensure_deleted_events_author_key(&pool).await?;
    ensure_group_history(&pool).await?;
    Ok(pool)
}

/// Databases created before the DM wire contract lack `expires_at` /
/// `self_published` (CREATE TABLE IF NOT EXISTS won't add them). Add them
/// once, gated on `user_version` 2.
async fn ensure_wire_v1_columns(pool: &SqlitePool) -> anyhow::Result<()> {
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(pool)
        .await
        .unwrap_or(0);
    if version >= 2 {
        return Ok(());
    }
    let cols: Vec<(i64, String)> = sqlx::query_as("SELECT cid, name FROM pragma_table_info('events')")
        .fetch_all(pool)
        .await?;
    let has = |n: &str| cols.iter().any(|(_, c)| c == n);
    if !has("expires_at") {
        sqlx::query("ALTER TABLE events ADD COLUMN expires_at INTEGER").execute(pool).await?;
    }
    if !has("self_published") {
        sqlx::query("ALTER TABLE events ADD COLUMN self_published INTEGER NOT NULL DEFAULT 0")
            .execute(pool)
            .await?;
    }
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_events_expires_at ON events (expires_at) WHERE expires_at IS NOT NULL")
        .execute(pool)
        .await?;
    sqlx::query("PRAGMA user_version = 2").execute(pool).await?;
    Ok(())
}

/// Databases created before the lag resync lack `first_seen` (server receipt
/// time, unix seconds). Add it once, gated on `user_version` 3; existing rows
/// keep 0, which no resync window ever reaches.
async fn ensure_first_seen_column(pool: &SqlitePool) -> anyhow::Result<()> {
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(pool)
        .await
        .unwrap_or(0);
    if version >= 3 {
        return Ok(());
    }
    let cols: Vec<(i64, String)> = sqlx::query_as("SELECT cid, name FROM pragma_table_info('events')")
        .fetch_all(pool)
        .await?;
    if !cols.iter().any(|(_, c)| c == "first_seen") {
        sqlx::query("ALTER TABLE events ADD COLUMN first_seen INTEGER NOT NULL DEFAULT 0")
            .execute(pool)
            .await?;
    }
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_events_first_seen ON events (first_seen)")
        .execute(pool)
        .await?;
    sqlx::query("PRAGMA user_version = 3").execute(pool).await?;
    Ok(())
}

/// Databases created before the (event id, author) key on `deleted_events`
/// have `event_id` alone as the primary key, so a row recorded for an id under
/// one pubkey kept a later deletion of that id by its real author from being
/// recorded. Rebuild the table with the composite key once, gated on
/// `user_version` 4 (SQLite cannot change a primary key in place), and record
/// the deletions the old key swallowed: for each stored kind 5 whose `e`
/// target already had a row under a different pubkey, the author of the kind
/// 5 gets a row of their own unless the target is still stored and belongs to
/// someone else (same step as Postgres migration 010).
async fn ensure_deleted_events_author_key(pool: &SqlitePool) -> anyhow::Result<()> {
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(pool)
        .await
        .unwrap_or(0);
    if version >= 4 {
        return Ok(());
    }
    let key: Vec<(String,)> = sqlx::query_as(
        "SELECT name FROM pragma_table_info('deleted_events') WHERE pk > 0 ORDER BY pk",
    )
    .fetch_all(pool)
    .await?;
    if key.len() == 1 {
        // One statement per call: the embedded relay's Tauri commands need
        // this future to be `Send`, which a multi-statement `raw_sql` on a
        // transaction is not.
        let steps = [
            "CREATE TABLE deleted_events_v4 (
                event_id   TEXT NOT NULL,
                pubkey     TEXT NOT NULL,
                deleted_by TEXT NOT NULL,
                deleted_at INTEGER NOT NULL DEFAULT (unixepoch()),
                PRIMARY KEY (event_id, pubkey)
            )",
            "INSERT INTO deleted_events_v4 (event_id, pubkey, deleted_by, deleted_at)
                SELECT event_id, pubkey, deleted_by, deleted_at
                  FROM deleted_events WHERE event_id IS NOT NULL",
            "DROP TABLE deleted_events",
            "ALTER TABLE deleted_events_v4 RENAME TO deleted_events",
            "INSERT OR IGNORE INTO deleted_events (event_id, pubkey, deleted_by)
                SELECT DISTINCT json_extract(t.value, '$[1]'), k.pubkey, k.pubkey
                  FROM events k, json_each(k.tags) t
                 WHERE k.kind = 5
                   AND json_extract(t.value, '$[0]') = 'e'
                   AND COALESCE(json_extract(t.value, '$[1]'), '') <> ''
                   AND EXISTS (SELECT 1 FROM deleted_events d
                                WHERE d.event_id = json_extract(t.value, '$[1]')
                                  AND d.pubkey <> k.pubkey)
                   AND NOT EXISTS (SELECT 1 FROM events e
                                    WHERE e.id = json_extract(t.value, '$[1]')
                                      AND e.pubkey <> k.pubkey)",
            // A copy its own author's recorded deletion should have kept out.
            "DELETE FROM events
              WHERE EXISTS (SELECT 1 FROM deleted_events d
                             WHERE d.event_id = events.id
                               AND d.pubkey = events.pubkey)",
        ];
        let mut tx = pool.begin().await?;
        for step in steps {
            sqlx::query(step).execute(&mut *tx).await?;
        }
        tx.commit().await?;
    }
    sqlx::query("PRAGMA user_version = 4").execute(pool).await?;
    Ok(())
}

/// Databases created before groups kept a history have no `groups.edited_at`
/// (CREATE TABLE IF NOT EXISTS won't add it), and their retired ids and last
/// changes are only in the stored management events. Fill both once, gated on
/// `user_version` 5 (same step as Postgres migration 014).
async fn ensure_group_history(pool: &SqlitePool) -> anyhow::Result<()> {
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(pool)
        .await
        .unwrap_or(0);
    if version >= 5 {
        return Ok(());
    }
    let has_edited_at: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pragma_table_info('groups') WHERE name = 'edited_at')")
            .fetch_one(pool)
            .await?;
    let mut steps = vec![
        "INSERT OR IGNORE INTO retired_groups (group_id)
            SELECT DISTINCT e.h_tag FROM events e
             WHERE e.kind = 9008
               AND e.h_tag IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM groups g WHERE g.group_id = e.h_tag)",
        "INSERT OR IGNORE INTO group_member_changes (group_id, pubkey, changed_at)
            SELECT c.group_id, c.pubkey, MIN(MAX(c.created_at), unixepoch())
              FROM (SELECT h_tag AS group_id, pubkey, created_at
                      FROM events WHERE kind IN (9021, 9022)
                    UNION ALL
                    SELECT e.h_tag, json_extract(t.value, '$[1]'), e.created_at
                      FROM events e, json_each(e.tags) t
                     WHERE e.kind IN (9000, 9001)
                       AND json_extract(t.value, '$[0]') = 'p'
                       AND length(json_extract(t.value, '$[1]')) = 64
                       AND json_extract(t.value, '$[1]') NOT GLOB '*[^0-9a-f]*') c
              JOIN groups g ON g.group_id = c.group_id
             GROUP BY c.group_id, c.pubkey",
        "UPDATE groups
            SET edited_at = (SELECT MIN(MAX(e.created_at), unixepoch())
                               FROM events e WHERE e.kind = 9002 AND e.h_tag = groups.group_id)
          WHERE EXISTS (SELECT 1 FROM events e WHERE e.kind = 9002 AND e.h_tag = groups.group_id)",
    ];
    if !has_edited_at {
        steps.insert(0, "ALTER TABLE groups ADD COLUMN edited_at INTEGER NOT NULL DEFAULT 0");
    }
    // One statement per call, for the reason given above.
    let mut tx = pool.begin().await?;
    for step in steps {
        sqlx::query(step).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    sqlx::query("PRAGMA user_version = 5").execute(pool).await?;
    Ok(())
}

/// One-time backfill: older builds indexed only p/e tags into `event_tags`, so
/// generic `#x` filters would miss historical events. Re-derive the index to
/// cover ALL single-letter tags, gated on `user_version` so it runs once (#69).
async fn backfill_event_tags(pool: &SqlitePool) -> anyhow::Result<()> {
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(pool)
        .await
        .unwrap_or(0);
    if version >= 1 {
        return Ok(());
    }
    sqlx::query("DELETE FROM event_tags").execute(pool).await?;
    sqlx::query(
        "INSERT INTO event_tags (event_id, tag_name, tag_value) \
         SELECT e.id, json_extract(t.value,'$[0]'), json_extract(t.value,'$[1]') \
         FROM events e, json_each(e.tags) t \
         WHERE json_extract(t.value,'$[1]') IS NOT NULL \
           AND length(json_extract(t.value,'$[0]')) = 1 \
           AND json_extract(t.value,'$[0]') GLOB '[A-Za-z]'",
    )
    .execute(pool)
    .await?;
    sqlx::query("PRAGMA user_version = 1").execute(pool).await?;
    Ok(())
}

/// Open a fresh in-memory database with the schema applied. Pinned to a single
/// connection so the db persists across queries (each `:memory:` connection is
/// otherwise an isolated database). For tests and ephemeral use.
pub async fn connect_memory() -> anyhow::Result<SqlitePool> {
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await?;
    sqlx::raw_sql(SCHEMA).execute(&pool).await?;
    backfill_event_tags(&pool).await?;
    ensure_wire_v1_columns(&pool).await?;
    ensure_first_seen_column(&pool).await?;
    ensure_deleted_events_author_key(&pool).await?;
    ensure_group_history(&pool).await?;
    Ok(pool)
}

fn is_replaceable(kind: i32) -> bool {
    kind == 0 || kind == 3 || (10000..20000).contains(&kind)
}
fn is_addressable(kind: i32) -> bool {
    (30000..40000).contains(&kind)
}


/// Store an event, replacing older replaceable/addressable versions. Returns
/// true if a new row was inserted (false on duplicate / superseded).
pub async fn store_event(pool: &SqlitePool, event: &Event) -> anyhow::Result<bool> {
    store_event_flagged(pool, event, false).await
}

/// Store an event, recording the self-published gift-wrap flag and its NIP-40
/// expiration (docs/DM_WIRE_CONTRACT.md §7).
pub async fn store_event_flagged(
    pool: &SqlitePool,
    event: &Event,
    self_published: bool,
) -> anyhow::Result<bool> {
    let d_tag = stored_d_tag(event);
    let mut tx = pool.begin().await?;

    // Supersede an older version, or — NIP-01 tie-break — one with the same
    // created_at and a lexically greater id (the lowest id is retained).
    if is_replaceable(event.kind) {
        sqlx::query(
            "DELETE FROM events WHERE pubkey = ? AND kind = ? \
             AND (created_at < ?3 OR (created_at = ?3 AND id > ?4))",
        )
        .bind(&event.pubkey)
        .bind(event.kind)
        .bind(event.created_at)
        .bind(&event.id)
        .execute(&mut *tx)
        .await?;
    } else if is_addressable(event.kind) {
        if let Some(ref d) = d_tag {
            sqlx::query(
                "DELETE FROM events WHERE pubkey = ? AND kind = ? AND d_tag = ? \
                 AND (created_at < ?4 OR (created_at = ?4 AND id > ?5))",
            )
            .bind(&event.pubkey)
            .bind(event.kind)
            .bind(d)
            .bind(event.created_at)
            .bind(&event.id)
            .execute(&mut *tx)
            .await?;
        }
    }

    let inserted = insert_event(&mut tx, event, d_tag.as_deref(), self_published).await?;
    tx.commit().await?;
    Ok(inserted)
}

/// NIP-01: an addressable event without `d` has the empty-string address (NULL
/// would escape the unique index; audit 2026-10).
fn stored_d_tag(event: &Event) -> Option<String> {
    match event.get_tag_value("d") {
        Some(d) => Some(d),
        None if is_addressable(event.kind) => Some(String::new()),
        None => None,
    }
}

/// Store an event as part of a larger change, which is not made when the event
/// cannot be stored.
pub(super) async fn store_within(tx: &mut SqliteConnection, event: &Event) -> anyhow::Result<()> {
    let stored = insert_event(tx, event, stored_d_tag(event).as_deref(), false).await?;
    anyhow::ensure!(stored, "event {} was not stored", event.id);
    Ok(())
}

/// Insert one row and its tag index, unless its id is stored or a recorded
/// deletion covers it. True when the row went in.
async fn insert_event(
    conn: &mut SqliteConnection,
    event: &Event,
    d_tag: Option<&str>,
    self_published: bool,
) -> anyhow::Result<bool> {
    // First VALUED h tag (same as Postgres `h_tags[1]`): a value-less leading
    // ["h"] must not leave a space-scoped row looking public.
    let h_tag = event.get_tag_values("h").into_iter().next();
    let visibility = event.get_tag_values("visibility").into_iter().next();
    let tags_json = serde_json::to_string(&event.tags)?;
    let expires_at = event_expiration(event);

    // The NOT EXISTS legs refuse an event a prior deletion covers (security
    // audit 2026-10) — same guard as the Postgres store.
    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO events (id, pubkey, created_at, kind, tags, content, sig, d_tag, h_tag, visibility, expires_at, self_published, first_seen) \
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13 \
         WHERE NOT EXISTS (SELECT 1 FROM deleted_events WHERE event_id = ?1 AND pubkey = ?2) \
           AND (?4 = ?14 OR ( \
               NOT EXISTS (SELECT 1 FROM deleted_addresses \
                           WHERE kind = ?4 AND pubkey = ?2 AND d_tag = COALESCE(?8, '') AND deleted_upto >= ?3) \
               AND NOT EXISTS (SELECT 1 FROM vanished WHERE pubkey = ?2 AND vanished_upto >= ?3)))",
    )
    .bind(&event.id)
    .bind(&event.pubkey)
    .bind(event.created_at)
    .bind(event.kind)
    .bind(&tags_json)
    .bind(&event.content)
    .bind(&event.sig)
    .bind(d_tag)
    .bind(&h_tag)
    .bind(&visibility)
    .bind(expires_at)
    .bind(self_published as i64)
    .bind(crate::nostr::wrap_gate::unix_now())
    .bind(KIND_VANISH)
    .execute(&mut *conn)
    .await?
    .rows_affected()
        > 0;

    if inserted {
        // Index every single-letter tag (NIP-01 indexable tags), not just p/e, so
        // generic `#x` filters work (#69).
        for tag in &event.tags {
            if let (Some(name), Some(value)) = (tag.first(), tag.get(1)) {
                if name.len() == 1 && name.as_bytes()[0].is_ascii_alphabetic() {
                    sqlx::query("INSERT INTO event_tags (event_id, tag_name, tag_value) VALUES (?, ?, ?)")
                        .bind(&event.id)
                        .bind(name)
                        .bind(value)
                        .execute(&mut *conn)
                        .await?;
                }
            }
        }
    }
    Ok(inserted)
}

#[derive(sqlx::FromRow)]
struct EventRow {
    id: String,
    pubkey: String,
    created_at: i64,
    kind: i32,
    tags: String,
    content: String,
    sig: String,
}

fn row_to_event(r: EventRow) -> Event {
    Event {
        id: r.id,
        pubkey: r.pubkey,
        created_at: r.created_at,
        kind: r.kind,
        tags: serde_json::from_str(&r.tags).unwrap_or_default(),
        content: r.content,
        sig: r.sig,
    }
}

/// Query events matching a filter. Applies the SAME visibility/membership gating
/// as the Postgres path (#18): without this the embedded relay returned private
/// and group-scoped content to any anonymous caller.
pub async fn query_events(
    pool: &SqlitePool,
    filter: &Filter,
    authed_pubkey: Option<&str>,
) -> anyhow::Result<Vec<Event>> {
    query_events_ctx(pool, filter, &ReadCtx::plain(authed_pubkey)).await
}

/// Query under a full read context (ingest role, gate mode, now).
pub async fn query_events_ctx(
    pool: &SqlitePool,
    filter: &Filter,
    ctx: &ReadCtx<'_>,
) -> anyhow::Result<Vec<Event>> {
    if let Some(ref q) = filter.search {
        return search_events_ctx(pool, filter, q, ctx).await;
    }

    let mut qb: QueryBuilder<Sqlite> =
        QueryBuilder::new("SELECT id, pubkey, created_at, kind, tags, content, sig FROM events WHERE 1 = 1");
    push_filter_conditions(&mut qb, filter, ctx);

    // Clamp to [0, MAX] so a negative limit can't return the whole table (#70).
    let limit = filter.limit.unwrap_or(MAX_QUERY_LIMIT).clamp(0, MAX_QUERY_LIMIT);
    qb.push(" ORDER BY created_at DESC LIMIT ").push_bind(limit);

    let rows: Vec<EventRow> = qb.build_query_as().fetch_all(pool).await?;
    Ok(rows.into_iter().map(row_to_event).collect())
}

/// `(created_at, id)` pairs for NIP-77 reconciliation, oldest first, at most
/// `max + 1` rows (the caller detects overflow). Search filters are not
/// reconcilable.
pub async fn query_event_ids(
    pool: &SqlitePool,
    filter: &Filter,
    ctx: &ReadCtx<'_>,
    max: i64,
) -> anyhow::Result<Vec<(i64, String)>> {
    if filter.search.is_some() {
        return Ok(Vec::new());
    }
    let mut qb: QueryBuilder<Sqlite> =
        QueryBuilder::new("SELECT created_at, id FROM events WHERE 1 = 1");
    push_filter_conditions(&mut qb, filter, ctx);
    qb.push(" ORDER BY created_at ASC, id ASC LIMIT ").push_bind(max.max(0) + 1);
    let rows: Vec<(i64, String)> = qb.build_query_as().fetch_all(pool).await?;
    Ok(rows)
}

/// NIP-40 sweeper.
pub async fn delete_expired(pool: &SqlitePool, now: i64) -> anyhow::Result<u64> {
    let r = sqlx::query("DELETE FROM events WHERE expires_at IS NOT NULL AND expires_at <= ?")
        .bind(now)
        .execute(pool)
        .await?;
    Ok(r.rows_affected())
}

pub async fn is_self_published(pool: &SqlitePool, event_id: &str) -> anyhow::Result<bool> {
    let row: Option<(i64,)> = sqlx::query_as("SELECT self_published FROM events WHERE id = ?")
        .bind(event_id)
        .fetch_optional(pool)
        .await?;
    Ok(row.map(|r| r.0 != 0).unwrap_or(false))
}

/// The filter's own conditions + the visibility / gift-wrap / expiration gate.
fn push_filter_conditions(qb: &mut QueryBuilder<Sqlite>, filter: &Filter, ctx: &ReadCtx<'_>) {
    push_in(qb, "id", &filter.ids);
    push_in(qb, "pubkey", &filter.authors);
    push_in_i32(qb, "kind", &filter.kinds);
    // `#h` matches ANY h tag on the event (multi-space events), via the
    // event_tags child table rather than the first-h-only `h_tag` column.
    push_tag_subquery(qb, "h", &filter.h_tags);
    push_in(qb, "d_tag", &filter.d_tags);
    push_tag_subquery(qb, "p", &filter.p_tags);
    push_tag_subquery(qb, "e", &filter.e_tags);
    for (name, values) in &filter.generic_tags {
        push_tag_subquery(qb, name, values);
    }

    if let Some(since) = filter.since {
        qb.push(" AND created_at >= ").push_bind(since);
    }
    if let Some(until) = filter.until {
        qb.push(" AND created_at <= ").push_bind(until);
    }
    if let Some(first_seen_since) = filter.first_seen_since {
        qb.push(" AND first_seen >= ").push_bind(first_seen_since);
    }

    push_visibility_gate(qb, ctx);
}

/// Append the visibility/membership predicates to a query over the `events`
/// table, plus the gift-wrap recipient gate and the NIP-40 expiration filter
/// (docs/DM_WIRE_CONTRACT.md §7).
fn push_visibility_gate(qb: &mut QueryBuilder<Sqlite>, ctx: &ReadCtx<'_>) {
    qb.push(" AND (expires_at IS NULL OR expires_at > ").push_bind(ctx.now).push(")");
    if !ctx.serve_all_wraps {
        match ctx.authed {
            Some(pk) => {
                qb.push(format!(" AND (kind <> {KIND_GIFT_WRAP} OR id IN (SELECT event_id FROM event_tags WHERE tag_name = 'p' AND tag_value = "))
                    .push_bind(pk.to_string())
                    .push("))");
            }
            None => {
                qb.push(format!(" AND kind <> {KIND_GIFT_WRAP}"));
            }
        }
    }
    if !ctx.serve_all_reports {
        match ctx.authed {
            Some(pk) => {
                qb.push(format!(" AND (kind <> {KIND_REPORT} OR pubkey = "))
                    .push_bind(pk.to_string())
                    .push(")");
            }
            None => {
                qb.push(format!(" AND kind <> {KIND_REPORT}"));
            }
        }
    }
    match ctx.authed {
        Some(pk) => push_authed_gate(qb, pk, "events", "", ctx.serve_all_spaces),
        None => {
            qb.push(" AND visibility IS NULL AND h_tag IS NULL");
        }
    }
}

/// The one authenticated read predicate (nostr::access), spelled in SQLite:
/// author, or an access-granting p tag (role-aware via JSON1 over `tags`,
/// pre-filtered by the indexed `event_tags`), or — for `h`-only events — a
/// relay-native member of ANY listed group, or any reader when `all_spaces`
/// (the ingest role, `ReadCtx::serve_all_spaces`). `table` is the events table
/// name or alias used by the enclosing query; `p` its column prefix (`""` or
/// `"e."`).
fn push_authed_gate(qb: &mut QueryBuilder<Sqlite>, pk: &str, table: &str, p: &str, all_spaces: bool) {
    let roles = access::sql_granting_roles();
    qb.push(format!(" AND ({p}pubkey = "))
        .push_bind(pk.to_string())
        .push(format!(
            " OR ({p}id IN (SELECT event_id FROM event_tags WHERE tag_name = 'p' AND tag_value = "
        ))
        .push_bind(pk.to_string())
        .push(format!(
            ") AND EXISTS (SELECT 1 FROM json_each({p}tags) pt \
               WHERE json_extract(pt.value, '$[0]') = 'p' AND json_extract(pt.value, '$[1]') = "
        ))
        .push_bind(pk.to_string())
        .push(format!(
            " AND COALESCE(json_extract(pt.value, '$[3]'), '') IN ({roles})))"
        ));
    if all_spaces {
        // Rule 6 for every space; the `visibility` leg (rule 5) is unchanged.
        qb.push(format!(" OR {p}visibility IS NULL)"));
        return;
    }
    qb.push(format!(
            " OR ({p}visibility IS NULL AND ({p}h_tag IS NULL OR EXISTS (\
                 SELECT 1 FROM event_tags t JOIN group_members gm ON gm.group_id = t.tag_value \
                 WHERE t.event_id = {table}.id AND t.tag_name = 'h' AND gm.pubkey = "
        ))
        .push_bind(pk.to_string())
        .push("))))");
}

fn push_in(qb: &mut QueryBuilder<Sqlite>, col: &str, values: &[String]) {
    if values.is_empty() {
        return;
    }
    qb.push(format!(" AND {col} IN ("));
    let mut sep = qb.separated(", ");
    for v in values {
        sep.push_bind(v.clone());
    }
    qb.push(")");
}

fn push_in_i32(qb: &mut QueryBuilder<Sqlite>, col: &str, values: &[i32]) {
    if values.is_empty() {
        return;
    }
    qb.push(format!(" AND {col} IN ("));
    let mut sep = qb.separated(", ");
    for v in values {
        sep.push_bind(*v);
    }
    qb.push(")");
}

/// `#h` / `#p` / `#e` (and generic `#x`) → membership in the event_tags child table.
fn push_tag_subquery(qb: &mut QueryBuilder<Sqlite>, name: &str, values: &[String]) {
    if values.is_empty() {
        return;
    }
    qb.push(" AND id IN (SELECT event_id FROM event_tags WHERE tag_name = ")
        .push_bind(name.to_string())
        .push(" AND tag_value IN (");
    let mut sep = qb.separated(", ");
    for v in values {
        sep.push_bind(v.clone());
    }
    qb.push("))");
}

/// NIP-50 full-text search by bare query (FTS5 over `content`), gated like
/// every other read. A REQ carrying `search` goes through `query_events_ctx`,
/// which applies the whole filter.
pub async fn search_events(
    pool: &SqlitePool,
    query: &str,
    limit: i64,
    authed_pubkey: Option<&str>,
) -> anyhow::Result<Vec<Event>> {
    let filter = Filter {
        search: Some(query.to_string()),
        limit: Some(limit),
        ..Filter::default()
    };
    search_events_ctx(pool, &filter, query, &ReadCtx::plain(authed_pubkey)).await
}

/// Search under the FULL filter (`kinds`, `authors`, `#h`, `since`/`until`,
/// tags) plus the read gates `push_filter_conditions` applies to a plain REQ —
/// the Postgres `event_store::search_events_ctx` twin (audit 2026-09-18
/// C-01). Gift wraps and reports are never searchable whatever the role.
/// Unqualified column names resolve to `events`: the FTS table only declares
/// `content`, which no filter condition touches.
pub async fn search_events_ctx(
    pool: &SqlitePool,
    filter: &Filter,
    query: &str,
    ctx: &ReadCtx<'_>,
) -> anyhow::Result<Vec<Event>> {
    let mut qb: QueryBuilder<Sqlite> = QueryBuilder::new(
        "SELECT events.id, events.pubkey, events.created_at, events.kind, events.tags, events.content, events.sig \
         FROM events_fts f JOIN events ON events.rowid = f.rowid WHERE events_fts MATCH ",
    );
    qb.push_bind(query.to_string());
    qb.push(format!(" AND events.kind <> {KIND_GIFT_WRAP} AND events.kind <> {KIND_REPORT}"));
    push_filter_conditions(&mut qb, filter, ctx);
    qb.push(" ORDER BY bm25(events_fts) LIMIT ")
        .push_bind(filter.limit.unwrap_or(100).clamp(0, MAX_QUERY_LIMIT));
    let rows: Vec<EventRow> = qb.build_query_as().fetch_all(pool).await?;
    Ok(rows.into_iter().map(row_to_event).collect())
}

/// Get a single event by id (used for author verification on deletion).
pub async fn get_event_by_id(pool: &SqlitePool, event_id: &str) -> anyhow::Result<Option<Event>> {
    let row: Option<EventRow> = sqlx::query_as(
        "SELECT id, pubkey, created_at, kind, tags, content, sig FROM events WHERE id = ?",
    )
    .bind(event_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(row_to_event))
}

/// Total number of stored events (for host-management stats).
pub async fn count_events(pool: &SqlitePool) -> anyhow::Result<i64> {
    let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM events")
        .fetch_one(pool)
        .await?;
    Ok(n)
}

/// Number of NIP-29 groups hosted (for host-management stats).
pub async fn count_groups(pool: &SqlitePool) -> anyhow::Result<i64> {
    let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM groups")
        .fetch_one(pool)
        .await?;
    Ok(n)
}

/// Remember a deleted event id (for its author) so a re-publish is refused.
pub async fn record_deleted_event(
    pool: &SqlitePool,
    event_id: &str,
    pubkey: &str,
    deleted_by: &str,
) -> anyhow::Result<()> {
    sqlx::query(
        "INSERT INTO deleted_events (event_id, pubkey, deleted_by) VALUES (?, ?, ?) \
         ON CONFLICT (event_id, pubkey) DO NOTHING",
    )
    .bind(event_id)
    .bind(pubkey)
    .bind(deleted_by)
    .execute(pool)
    .await?;
    Ok(())
}

/// Remember a NIP-09 `a`-tag deletion (versions at/before `deleted_upto`).
pub async fn record_deleted_address(
    pool: &SqlitePool,
    kind: i32,
    pubkey: &str,
    d_tag: &str,
    deleted_upto: i64,
    deleted_by: &str,
) -> anyhow::Result<()> {
    sqlx::query(
        "INSERT INTO deleted_addresses (kind, pubkey, d_tag, deleted_upto, deleted_by) VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT (kind, pubkey, d_tag) DO UPDATE SET deleted_upto = MAX(deleted_upto, excluded.deleted_upto)",
    )
    .bind(kind)
    .bind(pubkey)
    .bind(d_tag)
    .bind(deleted_upto)
    .bind(deleted_by)
    .execute(pool)
    .await?;
    Ok(())
}

/// Honour a NIP-62 request to vanish: the Postgres `event_store::vanish` twin.
pub async fn vanish(pool: &SqlitePool, request: &Event) -> anyhow::Result<Option<VanishOutcome>> {
    let mut tx = pool.begin().await?;
    let advanced = sqlx::query(
        "INSERT INTO vanished (pubkey, vanished_upto, event_id) VALUES (?, ?, ?) \
         ON CONFLICT (pubkey) DO UPDATE \
         SET vanished_upto = excluded.vanished_upto, event_id = excluded.event_id, recorded_at = unixepoch() \
         WHERE vanished.vanished_upto < excluded.vanished_upto",
    )
    .bind(&request.pubkey)
    .bind(request.created_at)
    .bind(&request.id)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        > 0;
    if !advanced {
        return Ok(None);
    }
    const WRAPS: &str = "kind = ?1 AND created_at <= ?2 \
         AND id IN (SELECT event_id FROM event_tags WHERE tag_name = 'p' AND tag_value = ?3)";
    sqlx::query(&format!(
        "INSERT OR REPLACE INTO deleted_events (event_id, pubkey, deleted_by) \
         SELECT id, pubkey, ?3 FROM events WHERE {WRAPS}"
    ))
    .bind(KIND_GIFT_WRAP)
    .bind(request.created_at)
    .bind(&request.pubkey)
    .execute(&mut *tx)
    .await?;
    let wraps = sqlx::query(&format!("DELETE FROM events WHERE {WRAPS}"))
        .bind(KIND_GIFT_WRAP)
        .bind(request.created_at)
        .bind(&request.pubkey)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    let authored = sqlx::query("DELETE FROM events WHERE pubkey = ? AND created_at <= ?")
        .bind(&request.pubkey)
        .bind(request.created_at)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    sqlx::query("DELETE FROM deleted_addresses WHERE pubkey = ? AND deleted_upto <= ?")
        .bind(&request.pubkey)
        .bind(request.created_at)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM deleted_events WHERE event_id = ?")
        .bind(&request.id)
        .execute(&mut *tx)
        .await?;
    anyhow::ensure!(insert_event(&mut tx, request, None, false).await?, "the request itself was not stored");
    tx.commit().await?;
    Ok(Some(VanishOutcome { authored, wraps }))
}

/// Stored requests to vanish newer than what `vanished` records.
pub async fn pending_vanish_requests(pool: &SqlitePool) -> anyhow::Result<Vec<Event>> {
    let rows: Vec<EventRow> = sqlx::query_as(
        "SELECT id, pubkey, created_at, kind, tags, content, sig FROM events e WHERE kind = ? \
         AND NOT EXISTS (SELECT 1 FROM vanished v WHERE v.pubkey = e.pubkey AND v.vanished_upto >= e.created_at) \
         ORDER BY created_at",
    )
    .bind(KIND_VANISH)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(row_to_event).collect())
}

/// Delete stored events a request to vanish covers (see the Postgres twin).
pub async fn delete_vanished(pool: &SqlitePool) -> anyhow::Result<u64> {
    let r = sqlx::query(
        "DELETE FROM events WHERE kind <> ? AND pubkey IN (SELECT pubkey FROM vanished) AND EXISTS (SELECT 1 FROM vanished v \
         WHERE v.pubkey = events.pubkey AND events.created_at <= v.vanished_upto)",
    )
    .bind(KIND_VANISH)
    .execute(pool)
    .await?;
    Ok(r.rows_affected())
}

/// Does a recorded deletion cover this event (id for its author, address
/// at/before the deletion, or its author's request to vanish)?
/// Never for such a request itself.
pub async fn is_deleted(pool: &SqlitePool, event: &Event) -> anyhow::Result<bool> {
    if event.kind == KIND_VANISH {
        return Ok(false);
    }
    let d_tag = event.get_tag_value("d").unwrap_or_default();
    let (hit,): (bool,) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM deleted_events WHERE event_id = ?1 AND pubkey = ?2) \
             OR EXISTS (SELECT 1 FROM deleted_addresses WHERE kind = ?3 AND pubkey = ?2 AND d_tag = ?4 AND deleted_upto >= ?5) \
             OR EXISTS (SELECT 1 FROM vanished WHERE pubkey = ?2 AND vanished_upto >= ?5)",
    )
    .bind(&event.id)
    .bind(&event.pubkey)
    .bind(event.kind)
    .bind(&d_tag)
    .bind(event.created_at)
    .fetch_one(pool)
    .await?;
    Ok(hit)
}

/// Delete an event by id. A NIP-62 request to vanish stays: a kind 5 against
/// one has no effect (see the Postgres twin).
pub async fn delete_event(pool: &SqlitePool, event_id: &str) -> anyhow::Result<bool> {
    Ok(delete_events(&mut *pool.acquire().await?, &[event_id]).await? > 0)
}

async fn delete_events(conn: &mut SqliteConnection, ids: &[&str]) -> sqlx::Result<u64> {
    let mut deleted = 0;
    for id in ids {
        deleted += sqlx::query("DELETE FROM events WHERE id = ? AND (kind <> ? OR h_tag IS NOT NULL)")
            .bind(id)
            .bind(KIND_VANISH)
            .execute(&mut *conn)
            .await?
            .rows_affected();
    }
    Ok(deleted)
}

/// Carry out a deletion (kind 5 or 9005) and store it, all of it or nothing
/// (same contract as the Postgres store).
pub async fn delete_and_store(
    pool: &SqlitePool,
    deletion: &Event,
    ids: &[&str],
    addresses: &[(i32, &str)],
) -> anyhow::Result<u64> {
    let mut tx = pool.begin().await?;
    let mut removed = delete_events(&mut tx, ids).await?;
    for (kind, d_tag) in addresses {
        removed += delete_addressable_upto(&mut tx, *kind, &deletion.pubkey, d_tag, deletion.created_at).await?;
    }
    store_within(&mut tx, deletion).await?;
    tx.commit().await?;
    Ok(removed)
}

/// Store an addressable event in place of any other at its address, whatever
/// their dates (what the relay signs itself; see the Postgres twin).
pub async fn replace_addressable(pool: &SqlitePool, event: &Event) -> anyhow::Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM events WHERE kind = ? AND pubkey = ? AND d_tag = ?")
        .bind(event.kind)
        .bind(&event.pubkey)
        .bind(stored_d_tag(event))
        .execute(&mut *tx)
        .await?;
    store_within(&mut tx, event).await?;
    tx.commit().await?;
    Ok(())
}

/// NIP-09 `a`-tag deletion: delete the addressable event for `(kind, pubkey,
/// d_tag)` only if created at or before `created_at`. Returns rows removed.
async fn delete_addressable_upto(
    conn: &mut SqliteConnection,
    kind: i32,
    pubkey: &str,
    d_tag: &str,
    created_at: i64,
) -> sqlx::Result<u64> {
    let r = sqlx::query(
        "DELETE FROM events WHERE kind = ? AND pubkey = ? AND d_tag = ? AND created_at <= ?",
    )
    .bind(kind)
    .bind(pubkey)
    .bind(d_tag)
    .bind(created_at)
    .execute(conn)
    .await?;
    Ok(r.rows_affected())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    // A single-connection in-memory pool (so the db persists across queries).
    async fn pool() -> SqlitePool {
        let p = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(SCHEMA).execute(&p).await.unwrap();
        p
    }

    fn ev(id: &str, pubkey: &str, kind: i32, created_at: i64, tags: Vec<Vec<&str>>, content: &str) -> Event {
        Event {
            id: id.into(),
            pubkey: pubkey.into(),
            created_at,
            kind,
            tags: tags.into_iter().map(|t| t.into_iter().map(String::from).collect()).collect(),
            content: content.into(),
            sig: "sig".into(),
        }
    }

    fn filter(json: serde_json::Value) -> Filter {
        serde_json::from_value(json).unwrap()
    }

    #[tokio::test]
    async fn store_and_query_by_id_author_kind() {
        let p = pool().await;
        assert!(store_event(&p, &ev("a", "alice", 1, 100, vec![], "hi")).await.unwrap());
        assert!(store_event(&p, &ev("b", "bob", 1, 101, vec![], "yo")).await.unwrap());

        let by_id = query_events(&p, &filter(serde_json::json!({"ids": ["a"]})), None).await.unwrap();
        assert_eq!(by_id.len(), 1);
        assert_eq!(by_id[0].id, "a");

        let by_author = query_events(&p, &filter(serde_json::json!({"authors": ["bob"]})), None).await.unwrap();
        assert_eq!(by_author.len(), 1);
        assert_eq!(by_author[0].pubkey, "bob");

        // Ordered newest-first.
        let by_kind = query_events(&p, &filter(serde_json::json!({"kinds": [1]})), None).await.unwrap();
        assert_eq!(by_kind.iter().map(|e| e.id.clone()).collect::<Vec<_>>(), vec!["b", "a"]);
    }

    async fn ledger_key(p: &SqlitePool) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT name FROM pragma_table_info('deleted_events') WHERE pk > 0 ORDER BY pk",
        )
        .fetch_all(p)
        .await
        .unwrap()
    }

    /// A database opened before the (event id, author) key is rebuilt once
    /// (`user_version` 4): its rows are kept, and the author deletions the old
    /// key swallowed are recorded. A new database starts on the new key.
    #[tokio::test]
    async fn deleted_events_key_is_rebuilt_once() {
        let fresh = connect_memory().await.unwrap();
        assert_eq!(ledger_key(&fresh).await, vec!["event_id", "pubkey"]);

        let p = pool().await;
        sqlx::raw_sql(
            "DROP TABLE deleted_events;
             CREATE TABLE deleted_events (
                 event_id TEXT PRIMARY KEY, pubkey TEXT NOT NULL, deleted_by TEXT NOT NULL,
                 deleted_at INTEGER NOT NULL DEFAULT (unixepoch()));
             PRAGMA user_version = 3;",
        )
        .execute(&p)
        .await
        .unwrap();
        // mallory's row claimed alice's id first; alice's stored kind 5 for it
        // recorded nothing.
        sqlx::query("INSERT INTO deleted_events (event_id, pubkey, deleted_by) VALUES ('n1', 'mallory', 'mallory')")
            .execute(&p)
            .await
            .unwrap();
        store_event(&p, &ev("d1", "alice", 5, 100, vec![vec!["e", "n1"]], ""))
            .await
            .unwrap();
        // bob's stored note, a row under alice, and mallory's kind 5 for it.
        store_event(&p, &ev("k1", "bob", 1, 100, vec![], "kept"))
            .await
            .unwrap();
        sqlx::query("INSERT INTO deleted_events (event_id, pubkey, deleted_by) VALUES ('k1', 'alice', 'alice')")
            .execute(&p)
            .await
            .unwrap();
        store_event(&p, &ev("d2", "mallory", 5, 101, vec![vec!["e", "k1"]], ""))
            .await
            .unwrap();

        ensure_deleted_events_author_key(&p).await.unwrap();

        assert_eq!(ledger_key(&p).await, vec!["event_id", "pubkey"]);
        let as_author = |id: &str, pubkey: &str| ev(id, pubkey, 1, 1, vec![], "");
        assert!(
            is_deleted(&p, &as_author("n1", "mallory")).await.unwrap(),
            "old rows are kept"
        );
        assert!(
            is_deleted(&p, &as_author("n1", "alice")).await.unwrap(),
            "the swallowed deletion is recorded"
        );
        assert!(
            !is_deleted(&p, &as_author("k1", "mallory")).await.unwrap(),
            "a foreign stored target is not"
        );
        // Two authors' rows for one id now coexist; a repeat is a no-op.
        record_deleted_event(&p, "n2", "alice", "alice")
            .await
            .unwrap();
        record_deleted_event(&p, "n2", "bob", "bob").await.unwrap();
        record_deleted_event(&p, "n2", "bob", "bob").await.unwrap();
        let rows: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM deleted_events WHERE event_id = 'n2'")
                .fetch_one(&p)
                .await
                .unwrap();
        assert_eq!(rows, 2);
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&p)
            .await
            .unwrap();
        assert_eq!(version, 4);
    }

    /// A database from before the group history (`user_version` 4) gets it from
    /// its stored events, once.
    #[tokio::test]
    async fn group_history_is_read_from_the_stored_events_once() {
        let p = pool().await;
        sqlx::raw_sql(
            "ALTER TABLE groups DROP COLUMN edited_at;
             DROP TABLE retired_groups;
             DROP TABLE group_member_changes;
             PRAGMA user_version = 4;",
        )
        .execute(&p)
        .await
        .unwrap();
        // What the next start does first.
        sqlx::raw_sql(SCHEMA).execute(&p).await.unwrap();
        sqlx::raw_sql("INSERT INTO groups (group_id) VALUES ('g'), ('made-again')").execute(&p).await.unwrap();
        let ahead = chrono::Utc::now().timestamp() + 100_000;
        let [admin, bob, carol, dave, erin, frank] = ["a", "b", "c", "d", "e", "f"].map(|digit| digit.repeat(64));
        let [admin, bob, carol, dave, erin, frank] = [&admin, &bob, &carol, &dave, &erin, &frank].map(String::as_str);
        let (long, capitals) = (bob.repeat(200), bob.to_uppercase());
        for (i, (pubkey, kind, at, tags)) in [
            (admin, 9008, 50, vec![vec!["h", "gone"]]),
            (admin, 9008, 50, vec![vec!["h", "made-again"]]),
            (admin, 9000, 100, vec![vec!["h", "g"], vec!["p", bob], vec!["p", carol, "admin"], vec!["p"], vec!["e", "x"]]),
            (admin, 9001, 120, vec![vec!["h", "g"], vec!["p", bob]]),
            // No keys: nobody's change.
            (admin, 9001, 130, vec![vec!["h", "g"], vec!["p", &long], vec!["p", "bob"], vec!["p", &capitals]]),
            (dave, 9022, 95, vec![vec!["h", "g"]]),
            (dave, 9021, 90, vec![vec!["h", "g"]]),
            (erin, 9021, ahead, vec![vec!["h", "g"]]),
            (frank, 9021, 10, vec![vec!["h", "gone"]]),
            (frank, 9, 10, vec![vec!["h", "g"], vec!["p", frank]]),
            (admin, 9002, 110, vec![vec!["h", "g"], vec!["name", "G"]]),
            (admin, 9002, 105, vec![vec!["h", "g"], vec!["name", "F"]]),
        ]
        .into_iter()
        .enumerate()
        {
            assert!(store_event(&p, &ev(&format!("event-{i}"), pubkey, kind, at, tags, "")).await.unwrap());
        }

        ensure_group_history(&p).await.unwrap();

        let retired: Vec<String> = sqlx::query_scalar("SELECT group_id FROM retired_groups").fetch_all(&p).await.unwrap();
        assert_eq!(retired, ["gone"], "a group that exists is not retired");
        let changes: Vec<(String, String, i64)> =
            sqlx::query_as("SELECT group_id, pubkey, changed_at FROM group_member_changes ORDER BY pubkey").fetch_all(&p).await.unwrap();
        let changes: Vec<(&str, &str, i64)> = changes.iter().map(|(g, m, at)| (g.as_str(), m.as_str(), *at)).collect();
        assert_eq!(changes[..3], [("g", bob, 120), ("g", carol, 100), ("g", dave, 95)]);
        assert!(matches!(changes[3..], [("g", who, at)] if who == erin && at < ahead), "a time ahead counts as now: {changes:?}");
        let edited: Vec<(String, i64)> =
            sqlx::query_as("SELECT group_id, edited_at FROM groups ORDER BY group_id").fetch_all(&p).await.unwrap();
        assert_eq!(edited, [("g".to_string(), 110), ("made-again".to_string(), 0)]);
        let version: i64 = sqlx::query_scalar("PRAGMA user_version").fetch_one(&p).await.unwrap();
        assert_eq!(version, 5);

        // The next start reads nothing again.
        sqlx::raw_sql("DELETE FROM retired_groups; DELETE FROM group_member_changes;").execute(&p).await.unwrap();
        ensure_group_history(&p).await.unwrap();
        let left: i64 = sqlx::query_scalar("SELECT (SELECT COUNT(*) FROM retired_groups) + (SELECT COUNT(*) FROM group_member_changes)")
            .fetch_one(&p)
            .await
            .unwrap();
        assert_eq!(left, 0);
    }

    #[tokio::test]
    async fn duplicate_id_is_ignored() {
        let p = pool().await;
        assert!(store_event(&p, &ev("a", "alice", 1, 100, vec![], "hi")).await.unwrap());
        assert!(!store_event(&p, &ev("a", "alice", 1, 100, vec![], "hi")).await.unwrap());
        let rows = query_events(&p, &filter(serde_json::json!({"ids": ["a"]})), None).await.unwrap();
        assert_eq!(rows.len(), 1);
    }

    #[tokio::test]
    async fn replaceable_keeps_newest() {
        let p = pool().await;
        // kind:0 is replaceable (one per pubkey+kind).
        store_event(&p, &ev("v1", "alice", 0, 100, vec![], "old")).await.unwrap();
        store_event(&p, &ev("v2", "alice", 0, 200, vec![], "new")).await.unwrap();
        // An older one must be rejected (unique index conflict after no-op delete).
        assert!(!store_event(&p, &ev("v3", "alice", 0, 50, vec![], "older")).await.unwrap());

        let rows = query_events(&p, &filter(serde_json::json!({"kinds": [0]})), None).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].content, "new");
    }

    /// NIP-01 (audit 2026-10): on equal created_at the LOWEST id is retained,
    /// whichever arrives first; an addressable event without `d` has address ""
    /// and is replaced like any other.
    #[tokio::test]
    async fn replaceable_tie_keeps_lowest_id_and_missing_d_is_empty_address() {
        let p = pool().await;
        // Higher id first, then lower id at the same timestamp → lower replaces.
        assert!(store_event(&p, &ev("bbbb", "alice", 0, 100, vec![], "hi-id")).await.unwrap());
        assert!(store_event(&p, &ev("aaaa", "alice", 0, 100, vec![], "lo-id")).await.unwrap());
        let rows = query_events(&p, &filter(serde_json::json!({"kinds": [0]})), None).await.unwrap();
        assert_eq!(rows.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["aaaa"]);
        // Lower id already stored, higher id at the same timestamp → refused.
        assert!(!store_event(&p, &ev("cccc", "alice", 0, 100, vec![], "hi-id-2")).await.unwrap());
        assert_eq!(query_events(&p, &filter(serde_json::json!({"kinds": [0]})), None).await.unwrap()[0].id, "aaaa");

        // Addressable with no d tag: two versions collapse to one (address "").
        assert!(store_event(&p, &ev("n1", "alice", 30023, 100, vec![], "no d v1")).await.unwrap());
        assert!(store_event(&p, &ev("n2", "alice", 30023, 200, vec![], "no d v2")).await.unwrap());
        let rows = query_events(&p, &filter(serde_json::json!({"kinds": [30023]})), None).await.unwrap();
        assert_eq!(rows.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["n2"]);
        let col: (Option<String>,) = sqlx::query_as("SELECT d_tag FROM events WHERE id = 'n2'").fetch_one(&p).await.unwrap();
        assert_eq!(col.0.as_deref(), Some(""));
        // Same-timestamp tie for addressable, lowest id wins too.
        assert!(store_event(&p, &ev("m2", "alice", 30023, 300, vec![vec!["d", "x"]], "")).await.unwrap());
        assert!(store_event(&p, &ev("m1", "alice", 30023, 300, vec![vec!["d", "x"]], "")).await.unwrap());
        let rows = query_events(&p, &filter(serde_json::json!({"kinds": [30023], "#d": ["x"]})), None).await.unwrap();
        assert_eq!(rows.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["m1"]);
    }

    #[tokio::test]
    async fn addressable_replaces_by_dtag() {
        let p = pool().await;
        store_event(&p, &ev("a1", "alice", 30023, 100, vec![vec!["d", "post"]], "draft")).await.unwrap();
        store_event(&p, &ev("a2", "alice", 30023, 200, vec![vec!["d", "post"]], "final")).await.unwrap();
        // Different d-tag coexists.
        store_event(&p, &ev("a3", "alice", 30023, 150, vec![vec!["d", "other"]], "second")).await.unwrap();

        let rows = query_events(&p, &filter(serde_json::json!({"kinds": [30023], "#d": ["post"]})), None).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].content, "final");
        let all = query_events(&p, &filter(serde_json::json!({"kinds": [30023]})), None).await.unwrap();
        assert_eq!(all.len(), 2);
    }

    #[tokio::test]
    async fn h_tag_and_pe_tag_filters() {
        let p = pool().await;
        store_event(&p, &ev("c1", "alice", 9, 100, vec![vec!["h", "groupA"], vec!["p", "bob"]], "in A")).await.unwrap();
        store_event(&p, &ev("c2", "alice", 9, 101, vec![vec!["h", "groupB"], vec!["e", "evt1"]], "in B")).await.unwrap();

        // Read as the author (alice) so the group-scoped events are visible —
        // the tag filters, not visibility, are under test here.
        let h = query_events(&p, &filter(serde_json::json!({"#h": ["groupA"]})), Some("alice")).await.unwrap();
        assert_eq!(h.iter().map(|e| e.id.clone()).collect::<Vec<_>>(), vec!["c1"]);

        let p_tag = query_events(&p, &filter(serde_json::json!({"#p": ["bob"]})), Some("alice")).await.unwrap();
        assert_eq!(p_tag.iter().map(|e| e.id.clone()).collect::<Vec<_>>(), vec!["c1"]);

        let e_tag = query_events(&p, &filter(serde_json::json!({"#e": ["evt1"]})), Some("alice")).await.unwrap();
        assert_eq!(e_tag.iter().map(|e| e.id.clone()).collect::<Vec<_>>(), vec!["c2"]);
    }

    #[tokio::test]
    async fn since_until_and_limit() {
        let p = pool().await;
        for i in 0..10 {
            store_event(&p, &ev(&format!("e{i}"), "alice", 1, 100 + i, vec![], "x")).await.unwrap();
        }
        let windowed = query_events(&p, &filter(serde_json::json!({"since": 103, "until": 105})), None).await.unwrap();
        assert_eq!(windowed.len(), 3); // 103, 104, 105
        let limited = query_events(&p, &filter(serde_json::json!({"kinds": [1], "limit": 2})), None).await.unwrap();
        assert_eq!(limited.len(), 2);
    }

    #[tokio::test]
    async fn visibility_gating_h_tagged_events() {
        // #18 — group-scoped (h-tagged) content must be hidden from anonymous and
        // non-member readers, visible to the author and to group members.
        let p = pool().await;
        sqlx::query("INSERT INTO groups (group_id, name) VALUES ('g', 'G')").execute(&p).await.unwrap();
        sqlx::query("INSERT INTO group_members (group_id, pubkey) VALUES ('g', 'bob')").execute(&p).await.unwrap();
        store_event(&p, &ev("m1", "alice", 9, 100, vec![vec!["h", "g"]], "secret")).await.unwrap();

        let f = || filter(serde_json::json!({"kinds": [9]}));
        assert_eq!(query_events(&p, &f(), None).await.unwrap().len(), 0, "anon must not read group content");
        assert_eq!(query_events(&p, &f(), Some("carol")).await.unwrap().len(), 0, "stranger must not read");
        assert_eq!(query_events(&p, &f(), Some("bob")).await.unwrap().len(), 1, "member reads");
        assert_eq!(query_events(&p, &f(), Some("alice")).await.unwrap().len(), 1, "author reads");
    }

    #[tokio::test]
    async fn multi_h_visibility_any_of() {
        // A multi-space event ([h g1],[h g2]) is readable by a member of ANY
        // listed group: bob is only in g2 and must still see it.
        let p = pool().await;
        sqlx::query("INSERT INTO groups (group_id, name) VALUES ('g1', 'G1'), ('g2', 'G2')").execute(&p).await.unwrap();
        sqlx::query("INSERT INTO group_members (group_id, pubkey) VALUES ('g2', 'bob')").execute(&p).await.unwrap();
        store_event(&p, &ev("mh", "alice", 31683, 100, vec![vec!["h", "g1"], vec!["h", "g2"], vec!["title", "t"], vec!["d", "s"]], "multi")).await.unwrap();

        let f = || filter(serde_json::json!({"kinds": [31683]}));
        assert_eq!(query_events(&p, &f(), None).await.unwrap().len(), 0, "anon hidden");
        assert_eq!(query_events(&p, &f(), Some("carol")).await.unwrap().len(), 0, "member of neither hidden");
        assert_eq!(query_events(&p, &f(), Some("bob")).await.unwrap().len(), 1, "member of the second space reads");
        assert_eq!(query_events(&p, &f(), Some("alice")).await.unwrap().len(), 1, "author reads");
    }

    #[tokio::test]
    async fn h_filter_matches_second_h() {
        // `#h` must hit an event whose SECOND h tag is the filtered id — the
        // scalar h_tag column only holds the first.
        let p = pool().await;
        store_event(&p, &ev("mh", "alice", 9, 100, vec![vec!["h", "g1"], vec!["h", "g2"]], "multi")).await.unwrap();
        store_event(&p, &ev("s1", "alice", 9, 101, vec![vec!["h", "g1"]], "single")).await.unwrap();

        let by_g2 = query_events(&p, &filter(serde_json::json!({"#h": ["g2"]})), Some("alice")).await.unwrap();
        assert_eq!(by_g2.iter().map(|e| e.id.clone()).collect::<Vec<_>>(), vec!["mh"]);
        let by_g1 = query_events(&p, &filter(serde_json::json!({"#h": ["g1"]})), Some("alice")).await.unwrap();
        assert_eq!(by_g1.iter().map(|e| e.id.clone()).collect::<Vec<_>>(), vec!["s1", "mh"]);
    }

    #[tokio::test]
    async fn multi_h_search_any_of() {
        // NIP-50 search applies the same any-of membership gate.
        let p = pool().await;
        sqlx::query("INSERT INTO groups (group_id, name) VALUES ('g1', 'G1'), ('g2', 'G2')").execute(&p).await.unwrap();
        sqlx::query("INSERT INTO group_members (group_id, pubkey) VALUES ('g2', 'bob')").execute(&p).await.unwrap();
        store_event(&p, &ev("mh", "alice", 9, 100, vec![vec!["h", "g1"], vec!["h", "g2"]], "quick brown fox")).await.unwrap();

        assert_eq!(search_events(&p, "fox", 50, None).await.unwrap().len(), 0, "anon search hides multi-h");
        assert_eq!(search_events(&p, "fox", 50, Some("carol")).await.unwrap().len(), 0, "non-member search hides");
        assert_eq!(search_events(&p, "fox", 50, Some("bob")).await.unwrap().len(), 1, "member of second space finds");
    }

    #[tokio::test]
    async fn visibility_gating_private_events() {
        // #18 — visibility-tagged (private/unlisted) content is visible to author
        // and p-tagged collaborators only.
        let p = pool().await;
        store_event(&p, &ev("pv", "alice", 1, 100, vec![vec!["visibility", "private"], vec!["p", "bob"]], "dm")).await.unwrap();
        let f = || filter(serde_json::json!({"kinds": [1]}));
        assert_eq!(query_events(&p, &f(), None).await.unwrap().len(), 0, "anon hidden");
        assert_eq!(query_events(&p, &f(), Some("carol")).await.unwrap().len(), 0, "stranger hidden");
        assert_eq!(query_events(&p, &f(), Some("bob")).await.unwrap().len(), 1, "collaborator reads");
        assert_eq!(query_events(&p, &f(), Some("alice")).await.unwrap().len(), 1, "author reads");
    }

    #[tokio::test]
    async fn p_tag_roles_decide_private_reads() {
        // Role-aware grants (nostr::access): featured/unknown roles are credits.
        let p = pool().await;
        store_event(&p, &ev("pr", "alice", 31683, 100, vec![
            vec!["d", "s"], vec!["title", "t"], vec!["visibility", "private"],
            vec!["p", "fay", "", "featured"],
            vec!["p", "col", "", "collaborator"],
            vec!["p", "con", "", "contributor"],
            vec!["p", "ed", "", "editor"],
            vec!["p", "art", "", "artist"],
            vec!["p", "prod", "", "producer"],
            vec!["p", "old"],
        ], "")).await.unwrap();
        let f = || filter(serde_json::json!({"kinds": [31683]}));
        for (who, n) in [("fay", 0), ("prod", 0), ("carol", 0), ("col", 1), ("con", 1), ("ed", 1), ("art", 1), ("old", 1), ("alice", 1)] {
            assert_eq!(query_events(&p, &f(), Some(who)).await.unwrap().len(), n, "{who}");
        }
        assert_eq!(query_events(&p, &f(), None).await.unwrap().len(), 0, "anon");
    }

    #[tokio::test]
    async fn private_in_space_is_not_widened_and_grant_admits_non_member() {
        let p = pool().await;
        sqlx::query("INSERT INTO groups (group_id, name) VALUES ('g', 'G')").execute(&p).await.unwrap();
        sqlx::query("INSERT INTO group_members (group_id, pubkey) VALUES ('g', 'bob')").execute(&p).await.unwrap();
        // h + private: member bob is NOT admitted; grantee col is.
        store_event(&p, &ev("hp", "alice", 31683, 100, vec![
            vec!["d", "a"], vec!["title", "t"], vec!["h", "g"], vec!["visibility", "private"],
            vec!["p", "col", "", "collaborator"],
        ], "")).await.unwrap();
        // h only: member bob reads; grantee col (non-member) reads; featured fay and stranger don't.
        store_event(&p, &ev("ho", "alice", 31683, 101, vec![
            vec!["d", "b"], vec!["title", "t"], vec!["h", "g"],
            vec!["p", "col", "", "collaborator"], vec!["p", "fay", "", "featured"],
        ], "")).await.unwrap();
        async fn ids(p: &SqlitePool, who: Option<&str>) -> Vec<String> {
            let mut v: Vec<String> = query_events(p, &filter(serde_json::json!({"kinds": [31683]})), who)
                .await.unwrap().into_iter().map(|e| e.id).collect();
            v.sort();
            v
        }
        assert_eq!(ids(&p, Some("bob")).await, vec!["ho"]);
        assert_eq!(ids(&p, Some("col")).await, vec!["ho", "hp"]);
        assert_eq!(ids(&p, Some("fay")).await, Vec::<String>::new());
        assert_eq!(ids(&p, Some("carol")).await, Vec::<String>::new());
        assert_eq!(ids(&p, None).await, Vec::<String>::new());
        assert_eq!(ids(&p, Some("alice")).await, vec!["ho", "hp"]);
    }

    #[tokio::test]
    async fn malformed_first_h_tag_still_protects() {
        // [["h"],["h","g"]]: the h_tag column must mirror the first VALUED h tag,
        // or the row would read as public to anonymous clients.
        let p = pool().await;
        store_event(&p, &ev("mf", "alice", 9, 100, vec![vec!["h"], vec!["h", "g"]], "x")).await.unwrap();
        let col: (Option<String>,) = sqlx::query_as("SELECT h_tag FROM events WHERE id = 'mf'").fetch_one(&p).await.unwrap();
        assert_eq!(col.0.as_deref(), Some("g"));
        assert_eq!(query_events(&p, &filter(serde_json::json!({"kinds": [9]})), None).await.unwrap().len(), 0);
        assert_eq!(query_events(&p, &filter(serde_json::json!({"kinds": [9]})), Some("alice")).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn negative_limit_is_clamped() {
        // #70 — a negative limit must NOT return the whole table (SQLite LIMIT -1).
        let p = pool().await;
        for i in 0..5 {
            store_event(&p, &ev(&format!("n{i}"), "alice", 1, 100 + i, vec![], "x")).await.unwrap();
        }
        let rows = query_events(&p, &filter(serde_json::json!({"kinds": [1], "limit": -1})), None).await.unwrap();
        assert!(rows.len() <= MAX_QUERY_LIMIT as usize, "negative limit bypassed the cap");
        assert_eq!(rows.len(), 0, "negative limit clamps to 0");
    }

    #[tokio::test]
    async fn anon_search_hides_group_content() {
        // #18 — NIP-50 search must also gate visibility.
        let p = pool().await;
        sqlx::query("INSERT INTO groups (group_id, name) VALUES ('g', 'G')").execute(&p).await.unwrap();
        store_event(&p, &ev("sg", "alice", 9, 100, vec![vec!["h", "g"]], "quick brown fox")).await.unwrap();
        let anon = search_events(&p, "fox", 50, None).await.unwrap();
        assert_eq!(anon.len(), 0, "anon search must not surface group content");
        let author = search_events(&p, "fox", 50, Some("alice")).await.unwrap();
        assert_eq!(author.len(), 1, "author search finds it");
    }

    #[tokio::test]
    async fn generic_tag_filter_query() {
        // #69 — `#a` / `#t` (any single-letter) filters work, not just #p/#e.
        let p = pool().await;
        store_event(&p, &ev("g1", "alice", 1, 100, vec![vec!["a", "31683:pk:album"], vec!["t", "nostr"]], "x")).await.unwrap();
        store_event(&p, &ev("g2", "alice", 1, 101, vec![vec!["t", "other"]], "y")).await.unwrap();

        let by_a = query_events(&p, &filter(serde_json::json!({"#a": ["31683:pk:album"]})), None).await.unwrap();
        assert_eq!(by_a.iter().map(|e| e.id.clone()).collect::<Vec<_>>(), vec!["g1"]);

        let by_t = query_events(&p, &filter(serde_json::json!({"#t": ["nostr"]})), None).await.unwrap();
        assert_eq!(by_t.iter().map(|e| e.id.clone()).collect::<Vec<_>>(), vec!["g1"]);

        // displacement guard: a tagged event isn't lost behind a low limit of
        // untagged rows.
        for i in 0..20 {
            store_event(&p, &ev(&format!("u{i}"), "alice", 1, 200 + i, vec![], "z")).await.unwrap();
        }
        let tagged = query_events(&p, &filter(serde_json::json!({"#t": ["nostr"], "limit": 100})), None).await.unwrap();
        assert!(tagged.iter().any(|e| e.id == "g1"));
    }

    #[tokio::test]
    async fn fts_search() {
        let p = pool().await;
        store_event(&p, &ev("s1", "alice", 1, 100, vec![], "the quick brown fox")).await.unwrap();
        store_event(&p, &ev("s2", "alice", 1, 101, vec![], "lazy dog sleeps")).await.unwrap();

        let hits = query_events(&p, &filter(serde_json::json!({"search": "fox"})), None).await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "s1");

        // FTS index stays consistent after a delete.
        delete_event(&p, "s1").await.unwrap();
        let after = query_events(&p, &filter(serde_json::json!({"search": "fox"})), None).await.unwrap();
        assert_eq!(after.len(), 0);
    }
}
