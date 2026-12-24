//! Unified membership resolution across the relay's two group worlds.
//!
//! The `h`-tag is a single id namespace, but membership for a given group can
//! live in either of two places:
//!   - `app.space_members` — backend-authoritative (platform + decentralized
//!     A-lite spaces; written by the backend REST join path).
//!   - `relay.group_members` — relay-authoritative NIP-29-native groups
//!     (written by kinds 9007/9000/9001/9021/9022).
//!
//! A group id appears in at most one of these (platform ids are random hex from
//! the backend; native ids are created via 9007 into `relay.groups`), so a UNION
//! is correct and — crucially — leaves the platform/A-lite path byte-for-byte
//! unchanged (the `app.space_members` leg is exactly today's query).
//!
//! A ban (`app.bans`) wins over a membership row in EITHER world. The backend
//! deletes its own row when it bans someone, but it does not own the relay's
//! `group_members`, so an id present in both would otherwise keep a banned
//! account reading and posting.
//!
//! For the embedded SQLite relay (M6) there is no `app.space_members`; that
//! build will swap in a relay-native-only implementation behind this same API.

use sqlx::PgPool;
use std::collections::HashSet;

use crate::nostr::channel_gate::{Posting, PG_CHANNEL_TAG};
use crate::nostr::membership_gate::SpaceMembership;

/// SQL condition: the account `{pk}` has an active ban in the space `{space}`
/// (both are SQL expressions).
pub(crate) fn pg_banned(space: &str, pk: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM app.bans ban WHERE ban.space_id = {space} AND ban.pubkey = {pk} \
         AND (ban.expires_at IS NULL OR ban.expires_at > EXTRACT(EPOCH FROM now())))"
    )
}

/// Member if the pubkey is in `app.space_members` (backend) OR
/// `relay.group_members` (relay-native) for this group id, and not banned.
pub async fn is_member(pool: &PgPool, group_id: &str, pubkey: &str) -> anyhow::Result<bool> {
    let sql = format!(
        "SELECT (EXISTS (SELECT 1 FROM app.space_members WHERE space_id = $1 AND pubkey = $2) \
              OR EXISTS (SELECT 1 FROM relay.group_members WHERE group_id = $1 AND pubkey = $2)) \
            AND NOT {}",
        pg_banned("$1", "$2")
    );
    let (member,): (bool,) = sqlx::query_as(&sql)
        .bind(group_id)
        .bind(pubkey)
        .fetch_one(pool)
        .await?;
    Ok(member)
}

/// [`members_of`]'s query, for the pubkey `$1` (one column, the group id).
pub(crate) fn members_of_sql() -> String {
    format!(
        "SELECT m.space_id FROM (\
            SELECT space_id FROM app.space_members WHERE pubkey = $1 \
            UNION \
            SELECT group_id FROM relay.group_members WHERE pubkey = $1\
         ) m WHERE NOT {}",
        pg_banned("m.space_id", "$1")
    )
}

/// The set of group ids the pubkey belongs to, unioned across both worlds.
/// Used to populate the per-connection broadcast-visibility cache on AUTH.
pub async fn members_of(pool: &PgPool, pubkey: &str) -> anyhow::Result<HashSet<String>> {
    let rows: Vec<(String,)> = sqlx::query_as(&members_of_sql())
        .bind(pubkey)
        .fetch_all(pool)
        .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// Does the pubkey have an active ban in this space?
pub async fn is_banned(pool: &PgPool, group_id: &str, pubkey: &str) -> anyhow::Result<bool> {
    let (banned,): (bool,) = sqlx::query_as(&format!("SELECT {}", pg_banned("$1", "$2")))
        .bind(group_id)
        .bind(pubkey)
        .fetch_one(pool)
        .await?;
    Ok(banned)
}

/// The author's standing for the publish gate: does the relay know this id at
/// all (`app.spaces` ∪ `relay.groups`), is the pubkey a member
/// (`app.space_members` ∪ `relay.group_members`), and may they post `posting`
/// right now (`app.bans`, `app.timed_mutes`)?
///
/// A mute without a channel covers the whole space; one with a channel covers
/// that channel only, reactions to its messages and votes in its polls
/// included. When several apply, the longest is reported. The answered messages
/// are looked up only for someone who is muted in a channel.
///
/// An id that exists in neither world is [`SpaceMembership::Unknown`] and is
/// ignored by the all-of gate (the space may be hosted on another relay).
pub async fn space_membership(
    pool: &PgPool,
    group_id: &str,
    pubkey: &str,
    posting: &Posting,
    now: i64,
) -> anyhow::Result<SpaceMembership> {
    const DEFAULT_CHAT: &str = "(SELECT c.id FROM app.space_channels c \
                     WHERE c.space_id = $1 AND c.is_default AND c.type = 'chat' \
                     ORDER BY c.position LIMIT 1)";
    let (channel_id, default_chat) = posting.channel.bind_values();
    let sql = format!(
        "SELECT \
            (EXISTS (SELECT 1 FROM app.spaces WHERE id = $1) \
             OR EXISTS (SELECT 1 FROM relay.groups WHERE group_id = $1)), \
            (EXISTS (SELECT 1 FROM app.space_members WHERE space_id = $1 AND pubkey = $2) \
             OR EXISTS (SELECT 1 FROM relay.group_members WHERE group_id = $1 AND pubkey = $2)), \
            {banned}, \
            (SELECT MAX(t.expires_at) FROM app.timed_mutes t \
              WHERE t.space_id = $1 AND t.pubkey = $2 AND t.expires_at > $5 \
                AND (t.channel_id IS NULL \
                     OR t.channel_id = CASE WHEN $4 THEN {DEFAULT_CHAT} ELSE $3::text END \
                     OR t.channel_id IN (SELECT COALESCE(NULLIF({PG_CHANNEL_TAG} ->> 1, ''), {DEFAULT_CHAT}) \
                                           FROM relay.events WHERE id = ANY($6))))",
        banned = pg_banned("$1", "$2"),
    );
    let (known, member, banned, muted_until): (bool, bool, bool, Option<i64>) = sqlx::query_as(&sql)
        .bind(group_id)
        .bind(pubkey)
        .bind(channel_id)
        .bind(default_chat)
        .bind(now)
        .bind(&posting.answers)
        .fetch_one(pool)
        .await?;
    Ok(match (known, member, banned, muted_until) {
        (false, ..) => SpaceMembership::Unknown,
        (_, _, true, _) => SpaceMembership::Banned,
        (_, false, ..) => SpaceMembership::NonMember,
        (_, _, _, Some(until)) => SpaceMembership::Muted { until },
        _ => SpaceMembership::Member,
    })
}
