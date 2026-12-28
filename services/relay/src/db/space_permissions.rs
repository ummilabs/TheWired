//! Platform-space permission facts (Postgres only), read from the backend's
//! role tables: `app.member_roles`, `app.space_roles`, `app.role_permissions`,
//! `app.channel_overrides`, `app.bans`, `app.timed_mutes`, `app.spaces`,
//! `app.space_channels`.
//! The decisions themselves are `nostr::mod_delete::may_manage_messages` and
//! `nostr::channel_gate` (the permission order lives there).
//!
//! One round trip per (moderator, channel); the handler caches per channel
//! within one 9005.

use std::collections::HashSet;

use sqlx::PgPool;

use crate::db::membership_source::members_of_sql;

use crate::nostr::channel_gate::{self, ChannelLimits, LayerVote};
use crate::nostr::mod_delete::{ChannelRef, ManageMessagesFacts};

/// Facts for `permission` held by `pubkey` in `space_id`, with the channel
/// overrides of `channel` (none for [`ChannelRef::Unscoped`]). `now` is unix
/// seconds, for ban and mute expiry. Roles count only while their holder is a member
/// (a kick leaves `member_roles` rows behind); the creator needs none.
pub async fn permission_facts(
    pool: &PgPool,
    space_id: &str,
    pubkey: &str,
    permission: &str,
    channel: &ChannelRef,
    now: i64,
) -> anyhow::Result<ManageMessagesFacts> {
    let (channel_id, default_chat) = channel.bind_values();

    let row: (bool, bool, bool, bool, bool, bool, bool, bool, bool, bool) = sqlx::query_as(
        "WITH ch AS ( \
            SELECT CASE WHEN $5 THEN ( \
                SELECT c.id FROM app.space_channels c \
                 WHERE c.space_id = $1 AND c.type = 'chat' \
                 ORDER BY c.is_default DESC, c.position, c.id LIMIT 1 \
            ) ELSE $4::text END AS id \
         ), \
         my_roles AS ( \
            SELECT r.id, r.is_admin, r.is_default \
              FROM app.member_roles mr \
              JOIN app.space_roles r ON r.id = mr.role_id AND r.space_id = mr.space_id \
              JOIN app.space_members sm ON sm.space_id = mr.space_id AND sm.pubkey = mr.pubkey \
             WHERE mr.space_id = $1 AND mr.pubkey = $2 \
         ), \
         everyone AS ( \
            SELECT o.effect FROM app.channel_overrides o, ch, app.space_roles d \
             WHERE d.space_id = $1 AND d.is_default AND o.role_id = d.id \
               AND o.channel_id = ch.id AND o.permission = $3 \
         ), \
         mine AS ( \
            SELECT o.effect FROM app.channel_overrides o, ch, my_roles mr \
             WHERE o.role_id = mr.id AND NOT mr.is_default \
               AND o.channel_id = ch.id AND o.permission = $3 \
         ) \
         SELECT \
           EXISTS (SELECT 1 FROM app.bans b \
                    WHERE b.space_id = $1 AND b.pubkey = $2 \
                      AND (b.expires_at IS NULL OR b.expires_at > $6)), \
           EXISTS (SELECT 1 FROM app.spaces s WHERE s.id = $1 AND s.creator_pubkey = $2), \
           EXISTS (SELECT 1 FROM my_roles WHERE is_admin), \
           EXISTS (SELECT 1 FROM my_roles), \
           EXISTS (SELECT 1 FROM my_roles mr JOIN app.role_permissions p \
                     ON p.role_id = mr.id AND p.permission = $3), \
           EXISTS (SELECT 1 FROM everyone WHERE effect = 'allow'), \
           EXISTS (SELECT 1 FROM everyone WHERE effect = 'deny'), \
           EXISTS (SELECT 1 FROM mine WHERE effect = 'allow'), \
           EXISTS (SELECT 1 FROM mine WHERE effect = 'deny'), \
           EXISTS (SELECT 1 FROM app.timed_mutes t, ch \
                    WHERE t.space_id = $1 AND t.pubkey = $2 AND t.expires_at > $6 \
                      AND (t.channel_id IS NULL OR t.channel_id = ch.id))",
    )
    .bind(space_id)
    .bind(pubkey)
    .bind(permission)
    .bind(channel_id)
    .bind(default_chat)
    .bind(now)
    .fetch_one(pool)
    .await?;

    Ok(ManageMessagesFacts {
        banned: row.0,
        muted: row.9,
        creator: row.1,
        admin: row.2,
        holds_roles: row.3,
        base: row.4,
        everyone: LayerVote { allow: row.5, deny: row.6 },
        roles: LayerVote { allow: row.7, deny: row.8 },
    })
}

/// What `pubkey` may see in the platform spaces they are limited in
/// (nostr::channel_gate). One query.
pub async fn channel_limits(pool: &PgPool, pubkey: &str) -> anyhow::Result<ChannelLimits> {
    let sql = channel_gate::pg_channel_limits_sql("$1", true);
    let rows: Vec<(String, Option<String>)> = sqlx::query_as(&sql).bind(pubkey).fetch_all(pool).await?;
    Ok(channel_gate::limits_from_rows(rows))
}

/// The live broadcast path's view of `pubkey`'s spaces: the groups they belong
/// to (as `membership_source::members_of`) and their channel limits, read in
/// ONE statement so both describe the same moment. Read apart, a join or a
/// leave landing between (or between two refreshes on separate clocks) could
/// pair "member of S" with limits that don't know S, and S's hidden channels
/// would pass.
pub async fn live_space_view(pool: &PgPool, pubkey: &str) -> anyhow::Result<(HashSet<String>, ChannelLimits)> {
    let sql = format!(
        "SELECT 'm:' || m.space_id AS entry, NULL::text AS value FROM ({}) m \
         UNION ALL \
         SELECT x.entry, x.value FROM ({}) x",
        members_of_sql(),
        channel_gate::pg_channel_limits_sql("$1", true)
    );
    let rows: Vec<(String, Option<String>)> = sqlx::query_as(&sql).bind(pubkey).fetch_all(pool).await?;
    let mut memberships = HashSet::new();
    let mut limit_rows = Vec::with_capacity(rows.len());
    for (entry, value) in rows {
        match entry.strip_prefix("m:") {
            Some(id) => {
                memberships.insert(id.to_string());
            }
            None => limit_rows.push((entry, value)),
        }
    }
    Ok((memberships, channel_gate::limits_from_rows(limit_rows)))
}
