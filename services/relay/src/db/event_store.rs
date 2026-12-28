use serde_json::Value;
use sqlx::postgres::{PgArguments, PgConnection};
use sqlx::query::QueryAs;
use sqlx::{PgPool, Postgres};

use crate::db::{community, moderation, pool};
use crate::nostr::access;
use crate::nostr::channel_gate;
use crate::nostr::event::{is_addressable_kind as is_addressable, is_replaceable_kind as is_replaceable, Event};
use crate::nostr::filter::Filter;
use crate::nostr::firehose::{self, FirehosePolicy};
use crate::nostr::report_gate::KIND_REPORT;
use crate::nostr::vanish::{VanishOutcome, KIND_VANISH};
use crate::nostr::wrap_gate::{event_expiration, ReadCtx, KIND_GIFT_WRAP};

/// Upper bound on ids a single NIP-77 reconciliation may cover.
pub const MAX_NEG_IDS: i64 = 20_000;

/// Hard cap on rows returned per query, matching strfry's 500 (RELAY_OPTIMIZATIONS
/// §1). A client cannot tie up a DB connection with `limit: 5000`.
const MAX_QUERY_LIMIT: i64 = 500;

/// Most values of one tag filter that go through the index on `tags`. The
/// index condition compares a row with one value at a time, so a wide filter
/// that matches much of the table costs more than the scan it saves (at
/// 300,000 events: 32 instead of 129 ms with 25 values, 74 instead of 45 ms
/// with 50, 5 s instead of 35 ms with 2,000).
const MAX_INDEXED_TAG_VALUES: usize = 25;

/// Longest a NIP-62 deletion may run: an account's whole history goes in one
/// transaction, which can outlast the per-REQ statement timeout.
const VANISH_STATEMENT_TIMEOUT: &str = "5min";

/// Key of the advisory lock that puts storing an event and taking it down in
/// order. Storing holds it shared, from before it looks for a removal until the
/// event is committed. Whoever takes the event down holds it alone while they
/// record that, and deletes afterwards. So a copy sent at that moment is either
/// stored in time for the delete to find it, or refused.
///
/// The backend takes the same lock when an operator removes an event
/// (`tombstone` in services/backend/src/services/platformModeration.ts).
fn event_lock_key(event_id: &str) -> i64 {
    // The first 16 of the id's 64 hex digits.
    event_id.get(..16).and_then(|head| u64::from_str_radix(head, 16).ok()).unwrap_or_default() as i64
}

/// Store an event in the database.
/// Handles replaceable (kinds 0, 3, 10000-19999) and addressable (kinds 30000-39999)
/// events by replacing older versions for the same pubkey+kind (or pubkey+kind+d_tag).
pub async fn store_event(pool: &PgPool, event: &Event) -> anyhow::Result<bool> {
    store_event_flagged(pool, event, false).await
}

/// Store an event, recording whether it is a self-published gift wrap
/// (docs/DM_WIRE_CONTRACT.md §7.3) and its NIP-40 `expiration`.
pub async fn store_event_flagged(
    pool: &PgPool,
    event: &Event,
    self_published: bool,
) -> anyhow::Result<bool> {
    let d_tag = stored_d_tag(event);

    // Replace + insert run in one transaction so a crash between them cannot
    // lose the only copy of a replaceable event (audit 2026-10).
    let mut tx = pool
        .begin_with(format!("BEGIN; SELECT pg_advisory_xact_lock_shared({})", event_lock_key(&event.id)))
        .await?;

    // For replaceable/addressable events, delete the version this one
    // supersedes first: an older one, or — NIP-01 tie-break — one with the same
    // created_at and a lexically greater id (the lowest id is retained). If
    // the existing event wins, the delete matches nothing and the insert fails
    // on the unique constraint; that is reported as Ok(false) ("superseded").
    if is_replaceable(event.kind) {
        sqlx::query(
            "DELETE FROM relay.events WHERE pubkey = $1 AND kind = $2 \
             AND (created_at < $3 OR (created_at = $3 AND id > $4))",
        )
        .bind(&event.pubkey)
        .bind(event.kind)
        .bind(event.created_at)
        .bind(&event.id)
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            tracing::error!(kind = event.kind, error = %e, "Failed to delete old replaceable event");
            e
        })?;
    } else if is_addressable(event.kind) {
        if let Some(ref d) = d_tag {
            sqlx::query(
                "DELETE FROM relay.events WHERE pubkey = $1 AND kind = $2 AND d_tag = $3 \
                 AND (created_at < $4 OR (created_at = $4 AND id > $5))",
            )
            .bind(&event.pubkey)
            .bind(event.kind)
            .bind(d)
            .bind(event.created_at)
            .bind(&event.id)
            .execute(&mut *tx)
            .await
            .map_err(|e| {
                tracing::error!(kind = event.kind, error = %e, "Failed to delete old addressable event");
                e
            })?;
        }
    }

    let result = insert_event(&mut tx, event, d_tag.as_deref(), self_published).await;

    match result {
        Ok(inserted) => {
            tx.commit().await?;
            Ok(inserted)
        }
        Err(e) => {
            // Nothing to keep: the delete above (if any) must not survive a
            // failed insert.
            let _ = tx.rollback().await;
            // Unique constraint violation for replaceable/addressable means
            // the existing event is newer — not an error, just a no-op.
            if is_replaceable(event.kind) || is_addressable(event.kind) {
                if let sqlx::Error::Database(ref db_err) = e {
                    if db_err.constraint().is_some() {
                        tracing::debug!(
                            event_id = &event.id[..12],
                            kind = event.kind,
                            "Replaceable event superseded by existing newer event"
                        );
                        return Ok(false);
                    }
                }
            }
            tracing::error!(
                event_id = &event.id[..12],
                kind = event.kind,
                error = %e,
                "DB store failed"
            );
            Err(e.into())
        }
    }
}

/// The `d_tag` column of an event. NIP-01: an addressable event with no `d`
/// tag has the empty-string address. Storing NULL there put every such event
/// outside the unique index, so unlimited "versions" of one address
/// accumulated (audit 2026-10).
fn stored_d_tag(event: &Event) -> Option<String> {
    match event.get_tag_value("d") {
        Some(d) => Some(d),
        None if is_addressable(event.kind) => Some(String::new()),
        None => None,
    }
}

/// Insert one row, unless its id is stored or a recorded deletion covers it.
/// True when the row went in.
async fn insert_event(
    conn: &mut PgConnection,
    event: &Event,
    d_tag: Option<&str>,
    self_published: bool,
) -> sqlx::Result<bool> {
    let expires_at = event_expiration(event);
    // Every h tag goes into the indexed `h_tags` array (multi-space events);
    // the scalar `h_tag` column is kept as h_tags[1] so `h_tag IS NULL` still
    // means "public" for the backend queries that read it.
    let h_tags = event.get_tag_values("h");
    let h_tag = h_tags.first().cloned();
    let visibility = event.get_tag_value("visibility");
    // Extract p/e tag values into dedicated array columns for fast filtering
    // (RELAY_OPTIMIZATIONS §2). Mirrors the query-side `p_tags && $N` path.
    let p_tags = event.get_tag_values("p");
    let e_tags = event.get_tag_values("e");

    // The NOT EXISTS legs refuse an event a prior NIP-09 / NIP-29 deletion or
    // a NIP-62 request covers (security audit 2026-10), or one the operator
    // removed. The handler asks for all of it first and says so; this guard
    // makes the store itself safe, also against one that arrived in between. A
    // request to vanish is dated at its own bound, and no deletion of its
    // address has an effect.
    let result = sqlx::query(
        r#"
        INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig, d_tag, h_tag, visibility, p_tags, e_tags, h_tags, expires_at, self_published)
        SELECT $1::text, $2::text, $3::bigint, $4::int, $5::jsonb, $6::text, $7::text, $8::text, $9::text, $10::text, $11::text[], $12::text[], $13::text[], $14::bigint, $15::boolean
        WHERE NOT EXISTS (SELECT 1 FROM relay.deleted_events WHERE event_id = $1 AND pubkey = $2)
          AND NOT EXISTS (SELECT 1 FROM relay.tombstones WHERE event_id = $1 AND restored_at IS NULL)
          AND ($4 = $16 OR (
              NOT EXISTS (SELECT 1 FROM relay.deleted_addresses
                          WHERE kind = $4 AND pubkey = $2 AND d_tag = COALESCE($8, '') AND deleted_upto >= $3)
              AND NOT EXISTS (SELECT 1 FROM relay.vanished WHERE pubkey = $2 AND vanished_upto >= $3)))
        ON CONFLICT (id) DO NOTHING
        "#,
    )
    .bind(&event.id)
    .bind(&event.pubkey)
    .bind(event.created_at)
    .bind(event.kind)
    .bind(sqlx::types::Json(&event.tags))
    .bind(&event.content)
    .bind(&event.sig)
    .bind(d_tag)
    .bind(&h_tag)
    .bind(&visibility)
    .bind(&p_tags)
    .bind(&e_tags)
    .bind(&h_tags)
    .bind(expires_at)
    .bind(self_published)
    .bind(KIND_VANISH)
    .execute(conn)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Store an event as part of a larger change, which is not made when the event
/// cannot be stored.
pub(super) async fn store_within(tx: &mut PgConnection, event: &Event) -> anyhow::Result<()> {
    let stored = insert_event(tx, event, stored_d_tag(event).as_deref(), false).await?;
    anyhow::ensure!(stored, "event {} was not stored", event.id);
    Ok(())
}

/// Dynamic bind values for the hand-built WHERE clause. sqlx doesn't support
/// heterogeneous dynamic binding, so we build `$N` placeholders and bind in
/// order.
enum BindValue {
    StringVec(Vec<String>),
    IntVec(Vec<i32>),
    Int64(i64),
    Str(String),
}

/// What a query over `relay.events` for one reader is made of: the CTEs its
/// conditions look things up in (a `WITH` clause, or nothing), the conditions,
/// and their values in order.
struct ReadQuery {
    with: String,
    conditions: Vec<String>,
    binds: Vec<BindValue>,
}

/// Build the CTEs, WHERE conditions + ordered binds for `filter` under `ctx`.
/// Shared by the REQ query, the NIP-77 id listing and (in spirit) the search
/// path so the visibility, gift-wrap and expiration rules can't drift.
fn build_conditions(filter: &Filter, ctx: &ReadCtx<'_>) -> ReadQuery {
    let mut with = String::new();
    let mut conditions: Vec<String> = Vec::new();
    let mut param_counter: usize = 0;
    let mut binds: Vec<BindValue> = Vec::new();

    // ids: WHERE id = ANY($N)
    if !filter.ids.is_empty() {
        param_counter += 1;
        conditions.push(format!("id = ANY(${param_counter})"));
        binds.push(BindValue::StringVec(filter.ids.clone()));
    }

    // authors: WHERE pubkey = ANY($N)
    if !filter.authors.is_empty() {
        param_counter += 1;
        conditions.push(format!("pubkey = ANY(${param_counter})"));
        binds.push(BindValue::StringVec(filter.authors.clone()));
    }

    // kinds: WHERE kind = ANY($N)
    if !filter.kinds.is_empty() {
        param_counter += 1;
        conditions.push(format!("kind = ANY(${param_counter})"));
        binds.push(BindValue::IntVec(filter.kinds.clone()));
    }

    // since: WHERE created_at >= $N
    if let Some(since) = filter.since {
        param_counter += 1;
        conditions.push(format!("created_at >= ${param_counter}"));
        binds.push(BindValue::Int64(since));
    }

    // until: WHERE created_at <= $N
    if let Some(until) = filter.until {
        param_counter += 1;
        conditions.push(format!("created_at <= ${param_counter}"));
        binds.push(BindValue::Int64(until));
    }

    // first_seen_since (relay-internal, lag resync): rows stored at or after
    // this server time, whatever their `created_at`.
    if let Some(first_seen_since) = filter.first_seen_since {
        param_counter += 1;
        conditions.push(format!("first_seen >= to_timestamp(${param_counter})"));
        binds.push(BindValue::Int64(first_seen_since));
    }

    // h_tags: array overlap against the indexed `h_tags` column, so a `#h`
    // filter matches an event whose SECOND (or later) h tag is the filtered id.
    if !filter.h_tags.is_empty() {
        param_counter += 1;
        conditions.push(format!("h_tags && ${param_counter}"));
        binds.push(BindValue::StringVec(filter.h_tags.clone()));
    }

    // d_tags: WHERE d_tag = ANY($N)
    if !filter.d_tags.is_empty() {
        param_counter += 1;
        conditions.push(format!("d_tag = ANY(${param_counter})"));
        binds.push(BindValue::StringVec(filter.d_tags.clone()));
    }

    // p_tags / e_tags: array overlap against the indexed columns (GIN-backed,
    // RELAY_OPTIMIZATIONS §2). `p_tags && $N` is true when the event shares any
    // p-tag value with the filter — same OR semantics as the old jsonb scan.
    if !filter.p_tags.is_empty() {
        param_counter += 1;
        conditions.push(format!("p_tags && ${param_counter}"));
        binds.push(BindValue::StringVec(filter.p_tags.clone()));
    }

    if !filter.e_tags.is_empty() {
        param_counter += 1;
        conditions.push(format!("e_tags && ${param_counter}"));
        binds.push(BindValue::StringVec(filter.e_tags.clone()));
    }

    // Generic single-letter `#x` tag filters (#69), through the GIN index on
    // `tags` (migration 001). One condition that is both exact and indexable
    // lets the planner estimate it: it takes the index for a rare value and
    // walks the newest events for a common one.
    for (name, values) in &filter.generic_tags {
        param_counter += 1;
        if values.len() <= MAX_INDEXED_TAG_VALUES {
            conditions.push(format!("tags @? ${param_counter}::jsonpath"));
            binds.push(BindValue::Str(tag_path(name, values)));
        } else {
            let values_param = param_counter + 1;
            conditions.push(format!(
                "EXISTS (SELECT 1 FROM jsonb_array_elements(tags) t WHERE t->>0 = ${param_counter} AND t->>1 = ANY(${values_param}))"
            ));
            param_counter = values_param;
            binds.push(BindValue::Str(name.clone()));
            binds.push(BindValue::StringVec(values.clone()));
        }
    }

    // NIP-40: never serve an expired event, even if it is still stored.
    {
        param_counter += 1;
        conditions.push(format!("(expires_at IS NULL OR expires_at > ${param_counter})"));
        binds.push(BindValue::Int64(ctx.now));
    }

    // Visibility access control: filter protected events based on authenticated pubkey.
    // - Private/unlisted events: only visible to author or p-tagged collaborators
    // - Space-scoped events (h_tag): only visible to author or space members
    // - Public events (no visibility, no h_tag): visible to everyone
    // - Gift wraps (kind 1059): only to the authenticated p-tagged recipient
    //   (docs/DM_WIRE_CONTRACT.md §7.1) unless the connection holds the
    //   ingest role / the gate is not enforced.
    // - Reports (kind 1984): only to their authenticated author, unless the
    //   connection holds the ingest role (nostr::report_gate).
    match ctx.authed {
        Some(pk) => {
            param_counter += 1;
            let auth_param = param_counter;
            binds.push(BindValue::StringVec(vec![pk.to_string()]));

            // One predicate for every protected shape (nostr::access): the
            // author, an access-granting p tag (role-aware), or — for `h`-only
            // events — a member of ANY listed space in EITHER the backend world
            // (app.space_members) OR the relay-native one (relay.group_members);
            // the ingest role (`serve_all_spaces`) is a member of every space.
            // `h_tags && ARRAY(...)` is the any-of leg for multi-space events.
            // The indexed `p_tags` text[] pre-filters the jsonb role check so
            // the per-row scan only runs for rows that name the reader (#114).
            let pk = format!("${auth_param}[1]");
            let members_any = access::pg_members_any(&pk, ctx.serve_all_spaces);
            conditions.push(access::pg_visible_predicate(&pk, &members_any, ""));
            // Platform-space channels the reader may not view, or not read
            // back in (nostr::channel_gate). The ingest role reads every space.
            if !ctx.serve_all_spaces {
                with = format!("WITH {} ", channel_gate::pg_channel_limits_cte(&pk));
                conditions.push(channel_gate::pg_channel_visible_predicate());
            }

            if !ctx.serve_all_wraps {
                conditions.push(format!(
                    "(kind <> {KIND_GIFT_WRAP} OR ${auth_param}[1] = ANY(p_tags))"
                ));
            }
            if !ctx.serve_all_reports {
                conditions.push(format!("(kind <> {KIND_REPORT} OR pubkey = ${auth_param}[1])"));
            }
            // Shadowed authors (migration 008) are served only to themselves.
            conditions.push(moderation::pg_not_shadowed_predicate(Some(&pk)));
        }
        None => {
            // Unauthenticated: only public events (no visibility tag, no h_tag)
            conditions.push(access::pg_anonymous_predicate(""));
            if !ctx.serve_all_wraps {
                conditions.push(format!("kind <> {KIND_GIFT_WRAP}"));
            }
            if !ctx.serve_all_reports {
                conditions.push(format!("kind <> {KIND_REPORT}"));
            }
            conditions.push(moderation::pg_not_shadowed_predicate(None));
        }
    }

    // Firehose policy (`nostr::firehose`): an untargeted timeline request
    // under `community` returns community authors and the reader's own notes.
    // Targeted filters never reach this branch, so threads, mentions,
    // profiles and ids are served exactly as above.
    if ctx.firehose_policy == FirehosePolicy::Community && firehose::is_firehose(filter) {
        param_counter += 1;
        conditions.push(community::pg_community_firehose_predicate(&format!("${param_counter}")));
        binds.push(BindValue::StringVec(ctx.authed.map(|pk| vec![pk.to_string()]).unwrap_or_default()));
    }

    ReadQuery { with, conditions, binds }
}

/// The jsonpath that finds a tag called `name` whose first value is one of
/// `values`. Its string literals take JSON's escapes, so a value cannot end
/// its literal. `strict`: in the default mode `[1]` of a string is an array of
/// that string.
fn tag_path(name: &str, values: &[String]) -> String {
    let literal = |s: &str| serde_json::Value::from(s).to_string();
    let any: Vec<String> = values.iter().map(|v| format!("@[1] == {}", literal(v))).collect();
    format!("strict $[*] ? (@[0] == {} && ({}))", literal(name), any.join(" || "))
}

/// Run a read for `ctx`'s connection: under the shorter anonymous statement
/// timeout when it has not authenticated.
async fn fetch_rows<T>(
    pool: &PgPool,
    ctx: &ReadCtx<'_>,
    query: QueryAs<'_, Postgres, T, PgArguments>,
) -> sqlx::Result<Vec<T>>
where
    T: for<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow> + Send + Unpin,
{
    if ctx.authed.is_some() {
        return query.fetch_all(pool).await;
    }
    // Dropped, not committed: it wrote nothing, and the pool ends it while the
    // rows are already on their way.
    let mut tx = pool::begin_anonymous_read(pool).await?;
    query.fetch_all(&mut *tx).await
}

fn where_clause(conditions: &[String]) -> String {
    if conditions.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conditions.join(" AND "))
    }
}

macro_rules! bind_all {
    ($query:expr, $binds:expr) => {{
        let mut q = $query;
        for bind in $binds.iter() {
            q = match bind {
                BindValue::StringVec(v) => q.bind(v),
                BindValue::IntVec(v) => q.bind(v),
                BindValue::Int64(v) => q.bind(v),
                BindValue::Str(v) => q.bind(v),
            };
        }
        q
    }};
}

/// Query events matching a filter with dynamic WHERE clauses (pre-contract
/// signature: no ingest role, gate enforced, wall-clock now).
pub async fn query_events(pool: &PgPool, filter: &Filter, authed_pubkey: Option<&str>) -> anyhow::Result<Vec<Event>> {
    query_events_ctx(pool, filter, &ReadCtx::plain(authed_pubkey)).await
}

/// Query events matching a filter under a full read context.
pub async fn query_events_ctx(pool: &PgPool, filter: &Filter, ctx: &ReadCtx<'_>) -> anyhow::Result<Vec<Event>> {
    if let Some(ref search_query) = filter.search {
        return search_events_ctx(pool, filter, search_query, ctx).await;
    }

    let start = std::time::Instant::now();
    let ReadQuery { with, conditions, binds } = build_conditions(filter, ctx);
    let where_clause = where_clause(&conditions);

    // Clamp to [0, MAX] so a negative limit can't bypass the cap (#70).
    let limit = filter.limit.unwrap_or(MAX_QUERY_LIMIT).clamp(0, MAX_QUERY_LIMIT);
    let sql = format!(
        "{with}SELECT id, pubkey, created_at, kind, tags, content, sig FROM relay.events {where_clause} ORDER BY created_at DESC LIMIT {limit}"
    );

    let query = bind_all!(sqlx::query_as::<Postgres, EventRow>(&sql), binds);
    let events: Vec<EventRow> = fetch_rows(pool, ctx, query).await?;

    let elapsed = start.elapsed();
    if elapsed.as_millis() > 50 {
        tracing::warn!(
            elapsed_ms = elapsed.as_millis() as u64,
            results = events.len(),
            kinds = ?filter.kinds,
            "Slow query"
        );
    }

    Ok(events
        .into_iter()
        .map(row_to_event)
        .collect())
}

/// NIP-50 full-text search under the FULL filter — `kinds`, `authors`, `#h`,
/// `since`/`until`, tag filters — and the same read gates as a plain REQ.
/// Before, only the query and the limit reached the search, so a search
/// scoped to one space or one author answered from the whole relay (audit
/// 2026-09-18 C-01). Gift wraps and reports are never searchable whatever
/// the role: their content is ciphertext / the reporter's note. The limit is
/// clamped like every REQ so a search can't tie up a connection (strfry caps
/// at 500; RELAY_OPTIMIZATIONS §1).
pub async fn search_events_ctx(
    pool: &PgPool,
    filter: &Filter,
    query: &str,
    ctx: &ReadCtx<'_>,
) -> anyhow::Result<Vec<Event>> {
    let ReadQuery { with, mut conditions, mut binds } = build_conditions(filter, ctx);
    binds.push(BindValue::Str(query.to_string()));
    let q_param = binds.len();
    conditions.push(format!("search_tsv @@ plainto_tsquery('english', ${q_param})"));
    conditions.push(format!("kind <> {KIND_GIFT_WRAP}"));
    conditions.push(format!("kind <> {KIND_REPORT}"));
    let where_clause = where_clause(&conditions);
    let limit = filter.limit.unwrap_or(100).clamp(0, MAX_QUERY_LIMIT);
    let sql = format!(
        "{with}SELECT id, pubkey, created_at, kind, tags, content, sig FROM relay.events {where_clause} \
         ORDER BY ts_rank(search_tsv, plainto_tsquery('english', ${q_param})) DESC LIMIT {limit}"
    );
    let query = bind_all!(sqlx::query_as::<Postgres, EventRow>(&sql), binds);
    let rows: Vec<EventRow> = fetch_rows(pool, ctx, query).await?;
    Ok(rows
        .into_iter()
        .map(row_to_event)
        .collect())
}

/// `(created_at, id)` of every event matching `filter` under `ctx`, oldest
/// first — the input to a NIP-77 negentropy storage vector. Returns at most
/// `max + 1` rows so the caller can detect "too many" and answer
/// `NEG-ERR blocked`. Search filters are not reconcilable.
pub async fn query_event_ids(
    pool: &PgPool,
    filter: &Filter,
    ctx: &ReadCtx<'_>,
    max: i64,
) -> anyhow::Result<Vec<(i64, String)>> {
    if filter.search.is_some() {
        return Ok(Vec::new());
    }
    let ReadQuery { with, conditions, binds } = build_conditions(filter, ctx);
    let where_clause = where_clause(&conditions);
    let limit = max.max(0) + 1;
    let sql = format!(
        "{with}SELECT created_at, id FROM relay.events {where_clause} ORDER BY created_at ASC, id ASC LIMIT {limit}"
    );
    let query = bind_all!(sqlx::query_as::<Postgres, (i64, String)>(&sql), binds);
    Ok(fetch_rows(pool, ctx, query).await?)
}

/// NIP-40 sweeper: delete every event whose `expiration` has passed.
pub async fn delete_expired(pool: &PgPool, now: i64) -> anyhow::Result<u64> {
    let r = sqlx::query("DELETE FROM relay.events WHERE expires_at IS NOT NULL AND expires_at <= $1")
        .bind(now)
        .execute(pool)
        .await?;
    Ok(r.rows_affected())
}

/// Server-side gift-wrap retention: delete kind-1059 rows first seen more
/// than `days` days ago (`RELAY_WRAP_RETENTION_DAYS`).
pub async fn delete_wraps_older_than_days(pool: &PgPool, days: u32) -> anyhow::Result<u64> {
    if days == 0 {
        return Ok(0);
    }
    let r = sqlx::query(
        "DELETE FROM relay.events WHERE kind = $1 AND first_seen < NOW() - make_interval(days => $2)",
    )
    .bind(KIND_GIFT_WRAP)
    .bind(days as i32)
    .execute(pool)
    .await?;
    Ok(r.rows_affected())
}

/// Was this stored event a self-published gift wrap? (The backend reads the
/// column by SQL too; this is for tests and the embedded relay.)
pub async fn is_self_published(pool: &PgPool, event_id: &str) -> anyhow::Result<bool> {
    let row: Option<(bool,)> = sqlx::query_as("SELECT self_published FROM relay.events WHERE id = $1")
        .bind(event_id)
        .fetch_optional(pool)
        .await?;
    Ok(row.map(|r| r.0).unwrap_or(false))
}

/// Get an event by ID (for author verification in deletion)
pub async fn get_event_by_id(pool: &PgPool, event_id: &str) -> anyhow::Result<Option<Event>> {
    let row: Option<EventRow> = sqlx::query_as(
        "SELECT id, pubkey, created_at, kind, tags, content, sig FROM relay.events WHERE id = $1",
    )
    .bind(event_id)
    .fetch_optional(pool)
    .await?;

    Ok(row.map(row_to_event))
}

/// Remember that `event_id` (authored by `pubkey`) was deleted by `deleted_by`,
/// so a re-publish is refused (`relay.deleted_events`, migrations 007 + 010).
/// One row per (id, author): a row recorded for the same id under another
/// pubkey does not stand in for this one. Record first and delete afterwards:
/// this waits for a copy that is being stored ([`event_lock_key`]), so the
/// delete finds it.
pub async fn record_deleted_event(
    pool: &PgPool,
    event_id: &str,
    pubkey: &str,
    deleted_by: &str,
) -> anyhow::Result<()> {
    sqlx::query(
        "INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by) \
         SELECT $1, $2, $3 FROM (SELECT pg_advisory_xact_lock($4)) AS alone \
         ON CONFLICT (event_id, pubkey) DO NOTHING",
    )
    .bind(event_id)
    .bind(pubkey)
    .bind(deleted_by)
    .bind(event_lock_key(event_id))
    .execute(pool)
    .await?;
    Ok(())
}

/// Remember a NIP-09 `a`-tag deletion: every version of `(kind, pubkey, d_tag)`
/// created at or before `deleted_upto` is refused from now on. A later
/// deletion only ever moves the bound forward.
pub async fn record_deleted_address(
    pool: &PgPool,
    kind: i32,
    pubkey: &str,
    d_tag: &str,
    deleted_upto: i64,
    deleted_by: &str,
) -> anyhow::Result<()> {
    sqlx::query(
        "INSERT INTO relay.deleted_addresses (kind, pubkey, d_tag, deleted_upto, deleted_by) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (kind, pubkey, d_tag) DO UPDATE \
         SET deleted_upto = GREATEST(relay.deleted_addresses.deleted_upto, EXCLUDED.deleted_upto)",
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

/// Honour a NIP-62 request to vanish, all or nothing: remember the bound,
/// delete everything the account signed up to it and the gift wraps addressed
/// to it, and keep the request. `None` when the bound was already there: the
/// request was honoured before, and what arrived since is not its business.
///
/// A gift wrap is signed by a one-time key, so the account's bound cannot keep
/// it out; each deleted wrap is recorded by id instead. Wraps are dated up to
/// two days back, which is why the bound is not applied to later ones.
pub async fn vanish(pool: &PgPool, request: &Event) -> anyhow::Result<Option<VanishOutcome>> {
    let mut tx = pool
        .begin_with(format!("BEGIN; SET LOCAL statement_timeout = '{VANISH_STATEMENT_TIMEOUT}'"))
        .await?;
    let advanced = sqlx::query(
        "INSERT INTO relay.vanished (pubkey, vanished_upto, event_id) VALUES ($1, $2, $3) \
         ON CONFLICT (pubkey) DO UPDATE \
         SET vanished_upto = EXCLUDED.vanished_upto, event_id = EXCLUDED.event_id, recorded_at = NOW() \
         WHERE relay.vanished.vanished_upto < EXCLUDED.vanished_upto",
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
    let wraps = sqlx::query(
        "WITH gone AS (DELETE FROM relay.events \
                       WHERE kind = $3 AND p_tags @> ARRAY[$1] AND created_at <= $2 RETURNING id, pubkey) \
         INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by) SELECT id, pubkey, $1 FROM gone \
         ON CONFLICT (event_id, pubkey) DO UPDATE SET deleted_by = EXCLUDED.deleted_by",
    )
    .bind(&request.pubkey)
    .bind(request.created_at)
    .bind(KIND_GIFT_WRAP)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    let authored = sqlx::query("DELETE FROM relay.events WHERE pubkey = $1 AND created_at <= $2")
        .bind(&request.pubkey)
        .bind(request.created_at)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    // Address deletions the account's bound now covers say nothing more.
    sqlx::query("DELETE FROM relay.deleted_addresses WHERE pubkey = $1 AND deleted_upto <= $2")
        .bind(&request.pubkey)
        .bind(request.created_at)
        .execute(&mut *tx)
        .await?;
    // A kind 5 against a request to vanish has no effect, sent before it too.
    sqlx::query("DELETE FROM relay.deleted_events WHERE event_id = $1")
        .bind(&request.id)
        .execute(&mut *tx)
        .await?;
    anyhow::ensure!(insert_event(&mut tx, request, None, false).await?, "the request itself was not stored");
    tx.commit().await?;
    Ok(Some(VanishOutcome { authored, wraps }))
}

/// Stored requests to vanish newer than what `relay.vanished` records.
pub async fn pending_vanish_requests(pool: &PgPool) -> anyhow::Result<Vec<Event>> {
    let rows: Vec<EventRow> = sqlx::query_as(
        "SELECT id, pubkey, created_at, kind, tags, content, sig FROM relay.events e WHERE kind = $1 \
         AND NOT EXISTS (SELECT 1 FROM relay.vanished v WHERE v.pubkey = e.pubkey AND v.vanished_upto >= e.created_at) \
         ORDER BY created_at",
    )
    .bind(KIND_VANISH)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(row_to_event).collect())
}

/// Delete stored events a request to vanish covers. [`vanish`] leaves none; an
/// insert that was in flight while it ran could.
pub async fn delete_vanished(pool: &PgPool) -> anyhow::Result<u64> {
    let r = sqlx::query(
        "DELETE FROM relay.events e USING relay.vanished v \
         WHERE e.pubkey = v.pubkey AND e.created_at <= v.vanished_upto AND e.kind <> $1",
    )
    .bind(KIND_VANISH)
    .execute(pool)
    .await?;
    Ok(r.rows_affected())
}

/// Does a recorded deletion cover this event — its id (for its author), its
/// address at or before the deletion, or its author's request to vanish?
/// Never for such a request itself: no deletion has an effect on it.
pub async fn is_deleted(pool: &PgPool, event: &Event) -> anyhow::Result<bool> {
    if event.kind == KIND_VANISH {
        return Ok(false);
    }
    let d_tag = event.get_tag_value("d").unwrap_or_default();
    let (hit,): (bool,) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM relay.deleted_events WHERE event_id = $1 AND pubkey = $2) \
             OR EXISTS (SELECT 1 FROM relay.deleted_addresses \
                        WHERE kind = $3 AND pubkey = $2 AND d_tag = $4 AND deleted_upto >= $5) \
             OR EXISTS (SELECT 1 FROM relay.vanished WHERE pubkey = $2 AND vanished_upto >= $5)",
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

/// Delete an event by ID. A NIP-62 request to vanish stays: a kind 5 against
/// one has no effect. (One in a space, stored before those were refused, is a
/// post like any other: its moderators can remove it.)
pub async fn delete_event(pool: &PgPool, event_id: &str) -> anyhow::Result<bool> {
    Ok(delete_events(&mut *pool.acquire().await?, &[event_id]).await? > 0)
}

async fn delete_events(conn: &mut PgConnection, ids: &[&str]) -> sqlx::Result<u64> {
    let result = sqlx::query("DELETE FROM relay.events WHERE id = ANY($1) AND (kind <> $2 OR h_tag IS NOT NULL)")
        .bind(ids)
        .bind(KIND_VANISH)
        .execute(conn)
        .await?;
    Ok(result.rows_affected())
}

/// Carry out a deletion (kind 5 or 9005) and store it: remove the events with
/// these ids, and the author's own at these addresses up to the deletion's
/// date. All of it or nothing, so that one that failed can be sent again. How
/// many events went.
pub async fn delete_and_store(
    pool: &PgPool,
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
/// their dates. For what the relay signs itself (group state, 39000-39002): the
/// `created_at <` of [`store_event`] would drop a second one of the same second.
pub async fn replace_addressable(pool: &PgPool, event: &Event) -> anyhow::Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM relay.events WHERE kind = $1 AND pubkey = $2 AND d_tag = $3")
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
/// d_tag)` only if it was created at or before `created_at` (newer versions
/// supersede the deletion). Returns the number of rows removed.
async fn delete_addressable_upto(
    conn: &mut PgConnection,
    kind: i32,
    pubkey: &str,
    d_tag: &str,
    created_at: i64,
) -> sqlx::Result<u64> {
    let result = sqlx::query(
        "DELETE FROM relay.events WHERE kind = $1 AND pubkey = $2 AND d_tag = $3 AND created_at <= $4",
    )
    .bind(kind)
    .bind(pubkey)
    .bind(d_tag)
    .bind(created_at)
    .execute(conn)
    .await?;
    Ok(result.rows_affected())
}

#[derive(sqlx::FromRow)]
struct EventRow {
    id: String,
    pubkey: String,
    created_at: i64,
    kind: i32,
    tags: Value,
    content: String,
    sig: String,
}

fn row_to_event(r: EventRow) -> Event {
    Event {
        id: r.id,
        pubkey: r.pubkey,
        created_at: r.created_at,
        kind: r.kind,
        tags: serde_json::from_value(r.tags).unwrap_or_default(),
        content: r.content,
        sig: r.sig,
    }
}
