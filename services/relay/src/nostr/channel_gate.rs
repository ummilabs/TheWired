//! Channel read gate for platform spaces: a member who may not view a channel
//! (VIEW_CHANNEL, decided from the backend's role tables) is not served that
//! channel's events — not by REQ, NIP-50 search, negentropy, or live.
//!
//! The permission order is the backend's (`services/backend/src/services/channelAccess.ts`,
//! docs/CHANNEL_LAYOUT.md § Permissions); keep the two in step:
//!  1. base: a role the reader holds grants it. VIEW_CHANNEL is the
//!     exception: every member starts able to view every channel, and only
//!     channel overrides hide one;
//!  2. @everyone: the default role's override on the channel, for every member;
//!  3. the reader's other roles' overrides on the channel, where an allow on
//!     any of them beats a deny.
//! Admins and the space's creator see everything.
//!
//! Which channel an event belongs to: the value of its first `channel` tag. An
//! event with no `channel` tag (or an empty one, as clients read it) belongs to
//! the space's default chat channel only when it is chat that clients file
//! there (kinds [`UNTAGGED_CHAT_KINDS`]). That is the home channel when it is
//! a chat channel, and the first chat channel otherwise (by position, then
//! id), as clients choose it. Reactions and deletions name no channel and are
//! not gated (they carry no content).
//!
//! A reader is *limited* in a platform space they belong to without being its
//! admin or creator. There, an event is withheld when its channel is one they
//! may not view, and — for an event scoped to that one space — when its
//! channel no longer exists (a deleted channel's history stays closed). An
//! event shared into several spaces (music) is judged by the hidden rule only,
//! since its one `channel` tag names a channel of just one of them.
//!
//! Spaces with no backend roles (NIP-29-native groups, the embedded SQLite
//! build) have no channel limits.

use std::collections::{HashMap, HashSet};

use crate::nostr::event::Event;
use crate::nostr::mod_delete::ChannelRef;
use crate::nostr::post_rules::{self, Act};

/// Kinds that clients file under the default chat channel when untagged
/// (`indexIntoChatChannel` in the client's pipeline): chat and polls.
pub const UNTAGGED_CHAT_KINDS: [i32; 2] = [9, 1068];

/// Chat of an encrypted space (docs/E2EE_SPACES.md § 6.1). It never says which
/// channel it is for, so only what holds in the whole space can be applied.
const SEALED_CHAT_KIND: i32 = 4290;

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

/// What one reader may see in the platform spaces they are limited in.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ChannelLimits {
    /// Platform spaces the reader belongs to without admin rights.
    pub limited_spaces: HashSet<String>,
    /// Every current channel of those spaces → its space (ids are unique).
    pub channel_space: HashMap<String, String>,
    /// Channels of those spaces the reader may not view.
    pub hidden: HashSet<String>,
    /// Limited spaces whose default chat channel is hidden (for untagged chat).
    pub hidden_default_spaces: HashSet<String>,
}

impl ChannelLimits {
    pub fn is_empty(&self) -> bool {
        self.limited_spaces.is_empty()
    }
}

/// The value of an event's first `channel` tag, or `None` when there is no
/// such tag or its value is empty (clients file both as untagged).
fn channel_of(event: &Event) -> Option<&str> {
    event
        .tags
        .iter()
        .find(|t| t.first().map(String::as_str) == Some("channel"))
        .and_then(|t| t.get(1).map(String::as_str))
        .filter(|v| !v.is_empty())
}

/// Kinds that answer a message and don't say which channel it is in: reactions
/// and poll votes.
pub const ANSWER_KINDS: [i32; 2] = [7, 1018];

/// Most messages one reaction or vote in a space may answer. Clients name one,
/// and some add the thread it is in. Each is looked up in every space the
/// event names before anyone is known to be a member, so a longer list is
/// refused rather than read.
pub const MAX_ANSWERS: usize = 8;

/// What an event posts, and where, for rules about its author: a mute in one
/// channel, and the limits of `post_rules`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Posting {
    /// The channel it names or is filed under: the same reading as
    /// [`channel_visible`]. A kind that clients don't file under the default
    /// chat channel belongs to none.
    pub channel: ChannelRef,
    /// The messages a reaction or vote answers, or the one an edit replaces:
    /// it is posted wherever they were, whatever channel it names itself.
    pub answers: Vec<String>,
    pub act: Act,
    /// It is chat: a message or a poll.
    pub chat: bool,
    /// It attaches a file.
    pub files: bool,
    /// The message it replaces, when it edits one.
    pub edits: Option<String>,
}

impl Posting {
    pub fn of(event: &Event) -> Self {
        let channel = match channel_of(event) {
            Some(id) => ChannelRef::Tagged(id.to_string()),
            None if UNTAGGED_CHAT_KINDS.contains(&event.kind) => ChannelRef::DefaultChat,
            None => ChannelRef::Unscoped,
        };
        let edits = post_rules::edited_message(event);
        let answers = if ANSWER_KINDS.contains(&event.kind) {
            event.get_tag_values("e")
        } else {
            edits.iter().cloned().collect()
        };
        Posting {
            channel,
            answers,
            act: Act::of(event),
            chat: UNTAGGED_CHAT_KINDS.contains(&event.kind),
            files: post_rules::attaches_files(event),
            edits,
        }
    }
}

/// May a reader with these limits be served this event, live? (In-memory twin
/// of [`pg_channel_visible_predicate`], which also withholds what the relay had
/// before the reader joined; a live event is never that.)
pub fn channel_visible(event: &Event, limits: &ChannelLimits) -> bool {
    if limits.is_empty() {
        return true;
    }
    let h_tags = event.get_tag_values("h");
    if h_tags.is_empty() {
        return true;
    }
    match channel_of(event) {
        Some(channel) => {
            if limits.hidden.contains(channel) {
                return false;
            }
            // Scoped to one space the reader is limited in: the channel must
            // still be one of that space's (a deleted channel stays closed).
            let only = &h_tags[0];
            !(h_tags.len() == 1
                && limits.limited_spaces.contains(only)
                && limits.channel_space.get(channel) != Some(only))
        }
        None => {
            !(UNTAGGED_CHAT_KINDS.contains(&event.kind)
                && h_tags.iter().any(|h| limits.hidden_default_spaces.contains(h)))
        }
    }
}

/// One layer's votes on one permission, as columns `<vote>_allow` and
/// `<vote>_deny` over the overrides `o`.
fn pg_votes(vote: &str, permission: &str) -> String {
    format!(
        "bool_or(o.effect = 'allow') FILTER (WHERE o.permission = '{permission}') AS {vote}_allow, \
         bool_or(o.effect = 'deny') FILTER (WHERE o.permission = '{permission}') AS {vote}_deny"
    )
}

/// [`resolve_channel_permission`] in SQL, over the joined votes of @everyone
/// (`ev`) and of the reader's other roles (`rv`).
fn pg_resolve(vote: &str, base: &str) -> String {
    format!(
        "CASE WHEN rv.{vote}_allow THEN TRUE \
              WHEN rv.{vote}_deny THEN FALSE \
              WHEN ev.{vote}_allow THEN TRUE \
              WHEN ev.{vote}_deny THEN FALSE \
              ELSE {base} END"
    )
}

/// SQL yielding `(entry, value)` rows that describe what the reader `{pk}` (a
/// SQL text expression) may see in the platform spaces they are limited in:
/// `l:<space>` per limited space, `h:<channel>` per channel they may not view
/// there, and `d:<space>` where the default chat channel is hidden.
///
/// For the in-memory check (`live`) it adds `c:<channel>`, with its space as
/// the value, per current channel, which SQL looks up itself. For SQL it adds
/// what a live event can't need, each with the time the reader joined as the
/// value: `b:<channel>` per channel whose chat from before then they may not
/// read, `e:<space>` where that is the default chat channel, and `s:<space>`
/// where their roles don't let them in the whole space.
///
/// Set-based (a few hash joins over the reader's spaces); only a few channels
/// have overrides, and most spaces none.
pub fn pg_channel_limits_sql(pk: &str, live: bool) -> String {
    let mut permissions = "'VIEW_CHANNEL'".to_string();
    let mut votes = pg_votes("view", "VIEW_CHANNEL");
    let mut judged = format!("{} AS can_view", pg_resolve("view", "TRUE"));
    let (mut with, mut join) = (String::new(), "");
    let mut entries = "SELECT 'l:' || space_id AS entry, NULL::text AS value FROM open_spaces \
         UNION ALL SELECT 'h:' || id, NULL FROM judged WHERE NOT can_view \
         UNION ALL SELECT 'd:' || dc.space_id, NULL FROM default_chat dc \
                     JOIN judged j ON j.id = dc.id WHERE NOT j.can_view"
        .to_string();
    if live {
        entries.push_str(" UNION ALL SELECT 'c:' || id, space_id FROM judged");
    } else {
        permissions.push_str(", 'READ_MESSAGE_HISTORY'");
        votes = format!("{votes}, {}", pg_votes("back", "READ_MESSAGE_HISTORY"));
        // Someone who holds no role has the default one's rights; where there
        // is none either, nothing is missing.
        judged = format!("{judged}, {} AS reads_back, os.joined_at", pg_resolve("back", "COALESCE(rb.granted, TRUE)"));
        with.push_str(
            "reads_back AS ( \
                SELECT r.space_id, bool_or(p.role_id IS NOT NULL) AS granted \
                  FROM (SELECT id, space_id FROM my_roles \
                        UNION ALL \
                        SELECT id, space_id FROM defaults WHERE space_id NOT IN (SELECT space_id FROM my_roles)) r \
                  LEFT JOIN app.role_permissions p ON p.role_id = r.id AND p.permission = 'READ_MESSAGE_HISTORY' \
                 GROUP BY r.space_id), ",
        );
        join = "LEFT JOIN reads_back rb ON rb.space_id = c.space_id";
        entries.push_str(
            " UNION ALL SELECT 'b:' || id, joined_at::text FROM judged WHERE NOT reads_back AND joined_at IS NOT NULL \
              UNION ALL SELECT 'e:' || dc.space_id, j.joined_at::text FROM default_chat dc \
                          JOIN judged j ON j.id = dc.id WHERE NOT j.reads_back AND j.joined_at IS NOT NULL \
              UNION ALL SELECT 's:' || os.space_id, os.joined_at::text FROM open_spaces os \
                          JOIN reads_back rb ON rb.space_id = os.space_id \
                         WHERE NOT rb.granted AND os.joined_at IS NOT NULL",
        );
    }
    format!(
        "WITH open_spaces AS ( \
            SELECT ms.space_id, ms.joined_at FROM app.space_members ms \
             WHERE ms.pubkey = {pk} \
               AND NOT EXISTS (SELECT 1 FROM app.spaces s WHERE s.id = ms.space_id AND s.creator_pubkey = {pk}) \
               AND NOT EXISTS (SELECT 1 FROM app.member_roles mr \
                                 JOIN app.space_roles r ON r.id = mr.role_id AND r.space_id = mr.space_id \
                                WHERE mr.space_id = ms.space_id AND mr.pubkey = {pk} AND r.is_admin)), \
         my_roles AS ( \
            SELECT r.id, r.space_id, r.is_default FROM app.member_roles mr \
              JOIN app.space_roles r ON r.id = mr.role_id AND r.space_id = mr.space_id \
              JOIN open_spaces os ON os.space_id = mr.space_id \
             WHERE mr.pubkey = {pk}), \
         defaults AS ( \
            SELECT d.id, d.space_id FROM app.space_roles d \
              JOIN open_spaces os ON os.space_id = d.space_id \
             WHERE d.is_default), \
         everyone_votes AS ( \
            SELECT o.channel_id, d.space_id, {votes} \
              FROM app.channel_overrides o JOIN defaults d ON d.id = o.role_id \
             WHERE o.permission IN ({permissions}) GROUP BY o.channel_id, d.space_id), \
         role_votes AS ( \
            SELECT o.channel_id, r.space_id, {votes} \
              FROM app.channel_overrides o JOIN my_roles r ON r.id = o.role_id AND NOT r.is_default \
             WHERE o.permission IN ({permissions}) GROUP BY o.channel_id, r.space_id), \
         {with}judged AS ( \
            SELECT c.id, c.space_id, {judged} \
              FROM app.space_channels c \
              JOIN open_spaces os ON os.space_id = c.space_id \
              LEFT JOIN everyone_votes ev ON ev.channel_id = c.id AND ev.space_id = c.space_id \
              LEFT JOIN role_votes rv ON rv.channel_id = c.id AND rv.space_id = c.space_id \
              {join}), \
         default_chat AS ( \
            SELECT DISTINCT ON (c.space_id) c.id, c.space_id FROM app.space_channels c \
              JOIN open_spaces os ON os.space_id = c.space_id \
             WHERE c.type = 'chat' \
             ORDER BY c.space_id, c.is_default DESC, c.position, c.id) \
         {entries}"
    )
}

/// The first `channel` tag of a `relay.events` row (the whole tag), or NULL
/// when there is none. `strict`: in the default lax mode the path unwraps the
/// nested tag arrays and yields the string "channel" instead of the tag.
/// Malformed entries (not arrays) are skipped, never an error.
pub(crate) const PG_CHANNEL_TAG: &str = "jsonb_path_query_first(tags, 'strict $[*] ? (@[0] == \"channel\")')";

/// The reader's limits as one jsonb object, for the `WITH` of a query that
/// uses [`pg_channel_visible_predicate`]. They don't depend on the row, so
/// they are read once per query however many rows it judges, and not at all
/// when none of them is a space's. (A subquery in the predicate would be
/// planned and read again for each mention of it.)
pub fn pg_channel_limits_cte(pk: &str) -> String {
    format!(
        "channel_limits AS MATERIALIZED (SELECT COALESCE(jsonb_object_agg(x.entry, x.value), '{{}}') AS o FROM ({}) x)",
        pg_channel_limits_sql(pk, false)
    )
}

/// Postgres predicate over `relay.events` (unqualified columns), next to
/// [`pg_channel_limits_cte`]: the row is not withheld from the reader by
/// [`channel_visible`]'s rules, nor as chat the relay already had when they
/// joined, where they lack READ_MESSAGE_HISTORY. That goes by the relay's
/// clock (`first_seen`), not the author's. Rows without an `h` tag pass before
/// the reader's limits are looked at.
pub fn pg_channel_visible_predicate() -> String {
    format!(
        "(h_tag IS NULL OR (SELECT CASE \
            WHEN t.ch IS NOT NULL THEN \
                NOT lim.o ? ('h:' || t.ch) \
                AND NOT (cardinality(h_tags) = 1 \
                         AND lim.o ? ('l:' || h_tag) \
                         AND NOT EXISTS (SELECT 1 FROM app.space_channels sc \
                                          WHERE sc.id = t.ch AND sc.space_id = h_tag)) \
                AND NOT (kind IN ({k0}, {k1}) \
                         AND COALESCE(first_seen < (lim.o ->> ('b:' || t.ch))::timestamptz, FALSE)) \
            WHEN kind = {SEALED_CHAT_KIND} THEN \
                NOT EXISTS (SELECT 1 FROM unnest(h_tags) hh \
                             WHERE first_seen < (lim.o ->> ('s:' || hh))::timestamptz) \
            ELSE NOT (kind IN ({k0}, {k1}) \
                      AND EXISTS (SELECT 1 FROM unnest(h_tags) hh \
                                   WHERE lim.o ? ('d:' || hh) \
                                      OR first_seen < (lim.o ->> ('e:' || hh))::timestamptz)) \
          END \
          FROM channel_limits lim, \
               (SELECT NULLIF({PG_CHANNEL_TAG} ->> 1, '') AS ch) t))",
        k0 = UNTAGGED_CHAT_KINDS[0],
        k1 = UNTAGGED_CHAT_KINDS[1],
    )
}

/// Parse [`pg_channel_limits_sql`] rows into [`ChannelLimits`].
pub fn limits_from_rows(rows: impl IntoIterator<Item = (String, Option<String>)>) -> ChannelLimits {
    let mut limits = ChannelLimits::default();
    for (entry, value) in rows {
        let Some((kind, id)) = entry.split_once(':') else { continue };
        let id = id.to_string();
        match kind {
            "l" => {
                limits.limited_spaces.insert(id);
            }
            "c" => {
                if let Some(space) = value {
                    limits.channel_space.insert(id, space);
                }
            }
            "h" => {
                limits.hidden.insert(id);
            }
            "d" => {
                limits.hidden_default_spaces.insert(id);
            }
            _ => {}
        }
    }
    limits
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

    /// Limits in space `s1` with channels general, staff, random.
    fn limits(hidden: &[&str], default_spaces: &[&str]) -> ChannelLimits {
        ChannelLimits {
            limited_spaces: ["s1".to_string()].into_iter().collect(),
            channel_space: ["general", "staff", "random"].iter().map(|c| (c.to_string(), "s1".to_string())).collect(),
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
    }

    #[test]
    fn an_empty_channel_tag_is_untagged() {
        let l = limits(&["general"], &["s1"]);
        assert!(!channel_visible(&ev(9, &[&["h", "s1"], &["channel"]]), &l));
        assert!(!channel_visible(&ev(9, &[&["h", "s1"], &["channel", ""]]), &l));
        assert!(channel_visible(&ev(1, &[&["h", "s1"], &["channel", ""]]), &l));
    }

    #[test]
    fn a_channel_that_is_not_the_spaces_stays_closed() {
        let mut l = limits(&[], &[]);
        // Deleted (or never existed).
        assert!(!channel_visible(&ev(9, &[&["h", "s1"], &["channel", "gone"]]), &l));
        // Another space's channel, named from s1.
        l.channel_space.insert("elsewhere".into(), "s2".into());
        assert!(!channel_visible(&ev(9, &[&["h", "s1"], &["channel", "elsewhere"]]), &l));
        // A space the reader is not limited in (admin there): not judged.
        assert!(channel_visible(&ev(9, &[&["h", "s3"], &["channel", "gone"]]), &l));
        // Shared into two spaces: its one channel tag names one of them only.
        assert!(channel_visible(&ev(31683, &[&["h", "s1"], &["h", "s3"], &["channel", "gone"]]), &l));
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

    #[test]
    fn rows_parse() {
        let l = limits_from_rows([
            ("l:s1".to_string(), None),
            ("c:general".to_string(), Some("s1".to_string())),
            ("h:staff".to_string(), None),
            ("d:s1".to_string(), None),
            ("junk".to_string(), None),
        ]);
        assert!(l.limited_spaces.contains("s1"));
        assert_eq!(l.channel_space.get("general").map(String::as_str), Some("s1"));
        assert!(l.hidden.contains("staff"));
        assert!(l.hidden_default_spaces.contains("s1"));
    }
}
