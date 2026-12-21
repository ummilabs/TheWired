//! Channel read gate for platform spaces: a member who may not view a channel
//! (VIEW_CHANNEL, decided from the backend's role tables) is not served that
//! channel's events — not by REQ, NIP-50 search, negentropy, or live.
//!
//! The permission order is the backend's (`services/backend/src/services/channelAccess.ts`,
//! docs/CHANNEL_LAYOUT.md § Permissions); keep the two in step:
//!  1. base: a role the reader holds grants it. For VIEW_CHANNEL, what the
//!     space's default role (@everyone) grants counts too, and a space with
//!     no default role has no limits;
//!  2. @everyone: the default role's override on the channel, for every member;
//!  3. the reader's other roles' overrides on the channel, where an allow on
//!     any of them beats a deny.
//! Admins and the space's creator see everything.
//!
//! Which channel an event belongs to: its first `channel` tag. An event with
//! no `channel` tag belongs to the space's default chat channel only when it
//! is chat that clients file there (kinds [`UNTAGGED_CHAT_KINDS`]). Reactions
//! and deletions name no channel and are not gated (they carry no content).
//!
//! Spaces with no backend roles (NIP-29-native groups, the embedded SQLite
//! build) have no channel limits.

use std::collections::HashSet;

use crate::nostr::event::Event;

/// Kinds that clients file under the default chat channel when untagged
/// (`indexIntoChatChannel` in the client's pipeline): chat and polls.
pub const UNTAGGED_CHAT_KINDS: [i32; 2] = [9, 1068];

/// One layer's say on one (channel, permission).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct LayerVote {
    pub allow: bool,
    pub deny: bool,
}

/// Steps 2 and 3 over a base answer (same as the backend's
/// `resolveChannelPermission`).
pub fn resolve_channel_permission(base: bool, everyone: LayerVote, roles: LayerVote) -> bool {
    if roles.allow {
        return true;
    }
    if roles.deny {
        return false;
    }
    if everyone.allow {
        return true;
    }
    if everyone.deny {
        return false;
    }
    base
}

/// The channels one reader may not view, across their platform spaces.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ChannelLimits {
    /// Channel ids (unique across spaces).
    pub hidden: HashSet<String>,
    /// Spaces whose default chat channel is hidden (for untagged chat).
    pub hidden_default_spaces: HashSet<String>,
}

impl ChannelLimits {
    pub fn is_empty(&self) -> bool {
        self.hidden.is_empty() && self.hidden_default_spaces.is_empty()
    }
}

/// The value of an event's first `channel` tag: `Some("")` when the tag has
/// no value, `None` when there is no such tag.
fn channel_of(event: &Event) -> Option<&str> {
    event
        .tags
        .iter()
        .find(|t| t.first().map(String::as_str) == Some("channel"))
        .map(|t| t.get(1).map(String::as_str).unwrap_or(""))
}

/// May a reader with these limits be served this event? (In-memory twin of
/// [`pg_channel_visible_predicate`].)
pub fn channel_visible(event: &Event, limits: &ChannelLimits) -> bool {
    if limits.is_empty() {
        return true;
    }
    let h_tags = event.get_tag_values("h");
    if h_tags.is_empty() {
        return true;
    }
    match channel_of(event) {
        Some(channel) => !limits.hidden.contains(channel),
        None => {
            !(UNTAGGED_CHAT_KINDS.contains(&event.kind)
                && h_tags.iter().any(|h| limits.hidden_default_spaces.contains(h)))
        }
    }
}

/// SQL yielding `(id, space_id, default_chat)` for every channel the reader
/// `{pk}` (a SQL text expression) may not view, in the spaces they belong to.
/// Set-based (a few hash joins over the reader's spaces), so it stays cheap
/// on every stored query: most spaces have no VIEW_CHANNEL overrides at all.
pub fn pg_hidden_channels_sql(pk: &str) -> String {
    format!(
        "WITH ms AS (SELECT space_id FROM app.space_members WHERE pubkey = {pk}), \
         open_spaces AS ( \
            SELECT ms.space_id FROM ms \
             WHERE NOT EXISTS (SELECT 1 FROM app.spaces s WHERE s.id = ms.space_id AND s.creator_pubkey = {pk}) \
               AND NOT EXISTS (SELECT 1 FROM app.member_roles mr \
                                 JOIN app.space_roles r ON r.id = mr.role_id AND r.space_id = mr.space_id \
                                WHERE mr.space_id = ms.space_id AND mr.pubkey = {pk} AND r.is_admin)), \
         held AS ( \
            SELECT r.id, r.space_id, r.is_default FROM app.member_roles mr \
              JOIN app.space_roles r ON r.id = mr.role_id AND r.space_id = mr.space_id \
              JOIN open_spaces os ON os.space_id = mr.space_id \
             WHERE mr.pubkey = {pk}), \
         defaults AS ( \
            SELECT d.id, d.space_id FROM app.space_roles d \
              JOIN open_spaces os ON os.space_id = d.space_id \
             WHERE d.is_default), \
         view_base AS ( \
            SELECT os.space_id FROM open_spaces os \
             WHERE NOT EXISTS (SELECT 1 FROM defaults d WHERE d.space_id = os.space_id) \
                OR EXISTS (SELECT 1 FROM defaults d JOIN app.role_permissions p ON p.role_id = d.id \
                            WHERE d.space_id = os.space_id AND p.permission = 'VIEW_CHANNEL') \
                OR EXISTS (SELECT 1 FROM held h JOIN app.role_permissions p ON p.role_id = h.id \
                            WHERE h.space_id = os.space_id AND p.permission = 'VIEW_CHANNEL')), \
         everyone_votes AS ( \
            SELECT o.channel_id, bool_or(o.effect = 'allow') AS allow, bool_or(o.effect = 'deny') AS deny \
              FROM app.channel_overrides o JOIN defaults d ON d.id = o.role_id \
             WHERE o.permission = 'VIEW_CHANNEL' GROUP BY o.channel_id), \
         role_votes AS ( \
            SELECT o.channel_id, bool_or(o.effect = 'allow') AS allow, bool_or(o.effect = 'deny') AS deny \
              FROM app.channel_overrides o JOIN held h ON h.id = o.role_id AND NOT h.is_default \
             WHERE o.permission = 'VIEW_CHANNEL' GROUP BY o.channel_id) \
         SELECT c.id, c.space_id, \
                c.id = (SELECT dc.id FROM app.space_channels dc \
                         WHERE dc.space_id = c.space_id AND dc.is_default AND dc.type = 'chat' \
                         ORDER BY dc.position LIMIT 1) AS default_chat \
           FROM app.space_channels c \
           JOIN open_spaces os ON os.space_id = c.space_id \
           LEFT JOIN everyone_votes ev ON ev.channel_id = c.id \
           LEFT JOIN role_votes rv ON rv.channel_id = c.id \
          WHERE NOT (CASE \
                WHEN rv.allow THEN TRUE \
                WHEN rv.deny THEN FALSE \
                WHEN ev.allow THEN TRUE \
                WHEN ev.deny THEN FALSE \
                ELSE EXISTS (SELECT 1 FROM view_base vb WHERE vb.space_id = c.space_id) \
            END)"
    )
}

/// The first `channel` tag of a `relay.events` row (the whole tag), or NULL
/// when there is none. `strict`: in the default lax mode the path unwraps the
/// nested tag arrays and yields the string "channel" instead of the tag.
/// Malformed entries (not arrays) are skipped, never an error.
const PG_CHANNEL_TAG: &str = "jsonb_path_query_first(tags, 'strict $[*] ? (@[0] == \"channel\")')";

/// Postgres predicate over `relay.events` (unqualified columns): the row is
/// not from a channel the reader `{pk}` may not view. Public rows (no `h`)
/// pass before the reader's hidden channels are ever computed; the two
/// sub-selects do not depend on the row, so Postgres runs each once per query.
pub fn pg_channel_visible_predicate(pk: &str) -> String {
    let hidden = pg_hidden_channels_sql(pk);
    format!(
        "(h_tag IS NULL OR NOT ( \
            COALESCE({PG_CHANNEL_TAG} ->> 1, '') = ANY(ARRAY(SELECT hc.id FROM ({hidden}) hc)) \
            OR (kind IN ({k0}, {k1}) \
                AND {PG_CHANNEL_TAG} IS NULL \
                AND h_tags && ARRAY(SELECT hc.space_id FROM ({hidden}) hc WHERE hc.default_chat))))",
        k0 = UNTAGGED_CHAT_KINDS[0],
        k1 = UNTAGGED_CHAT_KINDS[1],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(kind: i32, tags: &[&[&str]]) -> Event {
        Event {
            id: "id".into(),
            pubkey: "author".into(),
            created_at: 1,
            kind,
            tags: tags.iter().map(|t| t.iter().map(|s| s.to_string()).collect()).collect(),
            content: String::new(),
            sig: String::new(),
        }
    }

    fn limits(hidden: &[&str], default_spaces: &[&str]) -> ChannelLimits {
        ChannelLimits {
            hidden: hidden.iter().map(|s| s.to_string()).collect(),
            hidden_default_spaces: default_spaces.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn order_is_roles_then_everyone_then_base() {
        let none = LayerVote::default();
        let allow = LayerVote { allow: true, deny: false };
        let deny = LayerVote { allow: false, deny: true };
        let both = LayerVote { allow: true, deny: true };
        assert!(resolve_channel_permission(true, none, none));
        assert!(!resolve_channel_permission(false, none, none));
        assert!(!resolve_channel_permission(true, deny, none));
        assert!(resolve_channel_permission(false, allow, none));
        assert!(resolve_channel_permission(true, deny, allow));
        assert!(!resolve_channel_permission(true, allow, deny));
        assert!(resolve_channel_permission(true, deny, both));
    }

    #[test]
    fn tagged_events_follow_their_channel() {
        let l = limits(&["staff"], &[]);
        assert!(!channel_visible(&ev(9, &[&["h", "s1"], &["channel", "staff"]]), &l));
        assert!(channel_visible(&ev(9, &[&["h", "s1"], &["channel", "general"]]), &l));
        // Any kind that names the channel.
        assert!(!channel_visible(&ev(30023, &[&["h", "s1"], &["channel", "staff"]]), &l));
        // The first channel tag decides.
        assert!(channel_visible(&ev(9, &[&["h", "s1"], &["channel", "general"], &["channel", "staff"]]), &l));
        // A channel tag without a value names no hidden channel.
        assert!(channel_visible(&ev(9, &[&["h", "s1"], &["channel"]]), &l));
    }

    #[test]
    fn untagged_chat_follows_the_default_channel() {
        let l = limits(&["general"], &["s1"]);
        assert!(!channel_visible(&ev(9, &[&["h", "s1"]]), &l));
        assert!(!channel_visible(&ev(1068, &[&["h", "s1"]]), &l));
        // Reactions and deletions name no channel: not gated.
        assert!(channel_visible(&ev(7, &[&["h", "s1"], &["e", "x"]]), &l));
        assert!(channel_visible(&ev(5, &[&["h", "s1"], &["e", "x"]]), &l));
        // Another space's untagged chat.
        assert!(channel_visible(&ev(9, &[&["h", "s2"]]), &l));
        // A tagged message to a visible channel in the same space.
        assert!(channel_visible(&ev(9, &[&["h", "s1"], &["channel", "random"]]), &l));
    }

    #[test]
    fn public_events_and_empty_limits_pass() {
        let l = limits(&["staff"], &["s1"]);
        assert!(channel_visible(&ev(1, &[&["channel", "staff"]]), &l));
        assert!(channel_visible(&ev(9, &[&["h", "s1"], &["channel", "staff"]]), &ChannelLimits::default()));
    }
}
