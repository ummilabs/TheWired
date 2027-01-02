//! Write-path moderation lookup (Postgres only): is this event tombstoned, is
//! its author (or the account the connection is signed in as) suspended or
//! shadowed? One round trip per EVENT. The tables are
//! written by the backend's admin actions (migrations 006 + 008); see
//! `nostr::moderation_gate`.

use sqlx::PgPool;
use std::collections::HashSet;

use crate::nostr::moderation_gate::{KEPT_WHILE_SUSPENDED, KIND_MOD_DELETE, MOD_ACTIONS};

/// What the operator has said about an event / its author.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ModerationState {
    /// The event id was removed by the operator (never stored again).
    pub tombstoned: bool,
    /// The operator is putting this removed event back right now: the backend
    /// clears the tombstone and publishes the kept copy at once.
    pub put_back: bool,
    /// The author is suspended: writes refused (except kinds 5 / 62), and what
    /// it posted before is served only to itself.
    pub suspended: bool,
    /// The author is shadowed: writes accepted and stored, served only to
    /// the author (migration 008).
    pub shadowed: bool,
    /// The connection is signed in (NIP-42) as a suspended account. A gift
    /// wrap is signed by a throwaway key, so this is the only way to tell that
    /// a suspended account is sending it.
    pub session_suspended: bool,
    /// The connection is signed in as a shadowed account.
    pub session_shadowed: bool,
}

/// `session` is the account the connection authenticated as, if any.
pub async fn moderation_state(
    pool: &PgPool,
    event_id: &str,
    pubkey: &str,
    session: Option<&str>,
) -> anyhow::Result<ModerationState> {
    let (tombstoned, put_back, mode, session_mode): (bool, bool, Option<String>, Option<String>) = sqlx::query_as(
        "SELECT \
           EXISTS (SELECT 1 FROM relay.tombstones WHERE event_id = $1 AND restored_at IS NULL), \
           EXISTS (SELECT 1 FROM relay.tombstones WHERE event_id = $1 AND restored_at > NOW() - INTERVAL '1 minute'), \
           (SELECT mode FROM relay.suspended_pubkeys WHERE pubkey = $2 AND lifted_at IS NULL), \
           (SELECT mode FROM relay.suspended_pubkeys WHERE pubkey = $3 AND lifted_at IS NULL)",
    )
    .bind(event_id)
    .bind(pubkey)
    .bind(session)
    .fetch_one(pool)
    .await?;
    Ok(ModerationState {
        tombstoned,
        put_back,
        suspended: mode.as_deref() == Some("suspended"),
        shadowed: mode.as_deref() == Some("shadowed"),
        session_suspended: session_mode.as_deref() == Some("suspended"),
        session_shadowed: session_mode.as_deref() == Some("shadowed"),
    })
}

/// Every currently shadowed pubkey — the live-broadcast filter's cache
/// (`AppState::shadowed`), refreshed by the sweeper.
pub async fn shadowed_pubkeys(pool: &PgPool) -> anyhow::Result<HashSet<String>> {
    let rows: Vec<(String,)> =
        sqlx::query_as("SELECT pubkey FROM relay.suspended_pubkeys WHERE lifted_at IS NULL AND mode = 'shadowed'")
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().map(|(pk,)| pk).collect())
}

/// SQL predicate (no binds) that hides the rows of shadowed and suspended
/// authors from every reader but the author (`moderation_gate::hidden_by_shadow`
/// and `hidden_by_suspension` in SQL). `pk_expr` is the SQL expression for the
/// reader's pubkey, or None for an anonymous connection. Shared by the
/// stored-query path and NIP-50 search so the two cannot drift.
pub fn pg_not_hidden_predicate(pk_expr: Option<&str>) -> String {
    let own = pk_expr.map(|pk| format!("pubkey = {pk} OR ")).unwrap_or_default();
    let kept = KEPT_WHILE_SUSPENDED.map(|k| k.to_string()).join(", ");
    let (first, last) = (MOD_ACTIONS.start(), MOD_ACTIONS.end());
    format!(
        "({own}kind = {KIND_MOD_DELETE} OR NOT EXISTS (SELECT 1 FROM relay.suspended_pubkeys s \
         WHERE s.pubkey = relay.events.pubkey AND s.lifted_at IS NULL AND (s.mode = 'shadowed' \
         OR (relay.events.kind NOT IN ({kept}) AND relay.events.kind NOT BETWEEN {first} AND {last}))))"
    )
}
