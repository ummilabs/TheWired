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

use sqlx::types::Json;
use sqlx::PgPool;
use std::collections::HashSet;

use crate::nostr::channel_gate::{Posting, PG_CHANNEL_TAG, UNTAGGED_CHAT_KINDS};
use crate::nostr::membership_gate::{SpaceMembership, Standing};
use crate::nostr::post_rules::{self, ChannelFacts, PostFacts, POSTING_RIGHTS};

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
/// (`app.space_members` ∪ `relay.group_members`), may they post `posting`
/// right now (`app.bans`, `app.timed_mutes`), and do the space's settings let
/// them (`nostr::post_rules`: the channel's own, and what their roles grant)?
///
/// A mute without a channel covers the whole space; one with a channel covers
/// that channel only, reactions to its messages and votes in its polls
/// included. When several apply, the longest is reported.
///
/// An id that exists in neither world is [`SpaceMembership::Unknown`] and is
/// ignored by the all-of gate (the space may be hosted on another relay). A
/// NIP-29-native group has no settings of this kind, and neither channels nor
/// roles here to find any in.
pub async fn space_membership(
    pool: &PgPool,
    group_id: &str,
    pubkey: &str,
    posting: &Posting,
    now: i64,
) -> anyhow::Result<Standing> {
    let (channel_id, default_chat) = posting.channel.bind_values();
    // `landed`: the channels the event is posted to. The one it names or is
    // filed under, and those of the messages it answers or replaces.
    // `layers`: whose overrides count, as in nostr::channel_gate.
    let sql = format!(
        "WITH default_chat AS ( \
            SELECT c.id FROM app.space_channels c \
             WHERE c.space_id = $1 AND c.type = 'chat' \
             ORDER BY c.is_default DESC, c.position, c.id LIMIT 1), \
         landed AS ( \
            SELECT CASE WHEN $4 THEN (SELECT id FROM default_chat) ELSE $3::text END AS id \
            UNION \
            SELECT CASE WHEN x.ch IS NOT NULL THEN x.ch \
                        WHEN x.kind IN ({k0}, {k1}) THEN (SELECT id FROM default_chat) END \
              FROM (SELECT kind, NULLIF({PG_CHANNEL_TAG} ->> 1, '') AS ch \
                      FROM relay.events WHERE id = ANY($6)) x), \
         held AS ( \
            SELECT r.id, r.is_admin, r.is_default \
              FROM app.member_roles mr \
              JOIN app.space_roles r ON r.id = mr.role_id AND r.space_id = mr.space_id \
              JOIN app.space_members sm ON sm.space_id = mr.space_id AND sm.pubkey = mr.pubkey \
             WHERE mr.space_id = $1 AND mr.pubkey = $2), \
         defaults AS ( \
            SELECT id FROM app.space_roles WHERE space_id = $1 AND is_default), \
         layers AS ( \
            SELECT id, TRUE AS everyone FROM defaults \
            UNION ALL SELECT id, FALSE FROM held WHERE NOT is_default) \
         SELECT \
            (EXISTS (SELECT 1 FROM app.spaces WHERE id = $1) \
             OR EXISTS (SELECT 1 FROM relay.groups WHERE group_id = $1)) AS known, \
            (EXISTS (SELECT 1 FROM app.space_members WHERE space_id = $1 AND pubkey = $2) \
             OR EXISTS (SELECT 1 FROM relay.group_members WHERE group_id = $1 AND pubkey = $2)) AS member, \
            {banned} AS banned, \
            (SELECT MAX(t.expires_at) FROM app.timed_mutes t \
              WHERE t.space_id = $1 AND t.pubkey = $2 AND t.expires_at > $5 \
                AND (t.channel_id IS NULL OR t.channel_id IN (SELECT id FROM landed))) AS muted_until, \
            (EXISTS (SELECT 1 FROM app.spaces WHERE id = $1 AND creator_pubkey = $2) \
             OR EXISTS (SELECT 1 FROM held WHERE is_admin)) AS admin, \
            (NOT EXISTS (SELECT 1 FROM held) AND NOT EXISTS (SELECT 1 FROM defaults)) AS no_roles, \
            ARRAY(SELECT DISTINCT p.permission FROM app.role_permissions p \
                   WHERE p.permission = ANY($7) \
                     AND p.role_id IN (SELECT id FROM held \
                                       UNION ALL \
                                       SELECT id FROM defaults WHERE NOT EXISTS (SELECT 1 FROM held))) AS grants, \
            COALESCE((SELECT jsonb_agg(jsonb_build_object( \
                        'id', c.id, \
                        'admin_only', c.admin_only, \
                        'slow_mode_seconds', c.slow_mode_seconds, \
                        'overrides', COALESCE((SELECT jsonb_agg(jsonb_build_object( \
                                                   'everyone', l.everyone, \
                                                   'permission', o.permission, \
                                                   'allow', o.effect = 'allow')) \
                                                 FROM app.channel_overrides o JOIN layers l ON l.id = o.role_id \
                                                WHERE o.channel_id = c.id AND o.permission = ANY($7) \
                                                  AND o.effect IN ('allow', 'deny')), '[]'))) \
                        FROM app.space_channels c \
                       WHERE c.space_id = $1 AND c.id IN (SELECT id FROM landed)), '[]') AS channels",
        banned = pg_banned("$1", "$2"),
        k0 = UNTAGGED_CHAT_KINDS[0],
        k1 = UNTAGGED_CHAT_KINDS[1],
    );
    let row: StandingRow = sqlx::query_as(&sql)
        .bind(group_id)
        .bind(pubkey)
        .bind(channel_id)
        .bind(default_chat)
        .bind(now)
        .bind(&posting.answers)
        .bind(&POSTING_RIGHTS[..])
        .fetch_one(pool)
        .await?;
    let membership = match (row.known, row.member, row.banned, row.muted_until) {
        (false, ..) => SpaceMembership::Unknown,
        (_, _, true, _) => SpaceMembership::Banned,
        (_, false, ..) => SpaceMembership::NonMember,
        (_, _, _, Some(until)) => SpaceMembership::Muted { until },
        _ => SpaceMembership::Member,
    };
    if membership != SpaceMembership::Member {
        return Ok(membership.into());
    }
    let facts = PostFacts { admin: row.admin, grants: row.grants, no_roles: row.no_roles, channels: row.channels.0 };
    Ok(match post_rules::limit(posting, &facts) {
        Some(limit) => SpaceMembership::Limited(limit).into(),
        None => Standing { membership, slow_mode: post_rules::slow_mode(posting, &facts) },
    })
}

#[derive(sqlx::FromRow)]
struct StandingRow {
    known: bool,
    member: bool,
    banned: bool,
    muted_until: Option<i64>,
    admin: bool,
    no_roles: bool,
    grants: Vec<String>,
    channels: Json<Vec<ChannelFacts>>,
}
