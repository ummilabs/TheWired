//! What a space's settings let a member post: the limits an admin puts on a
//! channel (admins only, slow mode, who may see it) or takes out of a role
//! (send messages, add reactions, attach files).
//!
//! The permission order is [`crate::nostr::channel_gate`]'s, and the backend's
//! (`services/backend/src/services/channelAccess.ts`); keep them in step. What
//! each limit covers is listed in docs/MODERATION.md § Limits on channels and
//! roles.
//!
//! Pure: `db::membership_source::space_membership` reads the facts, in the one
//! query every space write makes.

use serde::Deserialize;

use crate::nostr::channel_gate::{resolve_channel_permission, LayerVote, Posting};
use crate::nostr::event::Event;
use crate::nostr::mod_delete::MANAGE_MESSAGES;

pub const VIEW_CHANNEL: &str = "VIEW_CHANNEL";
pub const SEND_MESSAGES: &str = "SEND_MESSAGES";
pub const ADD_REACTIONS: &str = "ADD_REACTIONS";
pub const ATTACH_FILES: &str = "ATTACH_FILES";

/// Every right the rules below ask about.
pub const POSTING_RIGHTS: [&str; 5] = [VIEW_CHANNEL, SEND_MESSAGES, ADD_REACTIONS, ATTACH_FILES, MANAGE_MESSAGES];

/// What an event does in a space, as far as its settings care.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
    /// Puts something there to read, look at or listen to: a message, a poll,
    /// a release, an article. Any kind not named below, so that a new kind is
    /// covered until someone decides otherwise.
    Post,
    /// Answers a message with an emoji (kind 7).
    React,
    /// Answers a poll (kind 1018).
    Vote,
    /// Shows nobody anything: an encrypted space's key grant, or an ephemeral
    /// signal between apps.
    Signal,
}

/// An encrypted space's key grant (docs/E2EE_SPACES.md § 6.2).
const SPACE_KEY_GRANT: i32 = 4291;

impl Act {
    pub fn of(event: &Event) -> Self {
        match event.kind {
            7 => Act::React,
            1018 => Act::Vote,
            SPACE_KEY_GRANT => Act::Signal,
            _ if event.is_ephemeral() => Act::Signal,
            _ => Act::Post,
        }
    }
}

/// Does this event put a file in front of people? An `imeta` tag describes
/// one. A release is its own kind of post, not a file attached to a message:
/// whoever may post in a channel may post their music there.
pub fn attaches_files(event: &Event) -> bool {
    Act::of(event) == Act::Post
        && !crate::music::kinds::is_music_kind(event.kind)
        && event.tags.iter().any(|t| t.first().map(String::as_str) == Some("imeta"))
}

/// The message a kind-9 edit replaces (`["e", <id>, "", "edit"]`).
pub fn edited_message(event: &Event) -> Option<String> {
    if event.kind != 9 {
        return None;
    }
    event
        .tags
        .iter()
        .find(|t| t.first().map(String::as_str) == Some("e") && t.get(3).map(String::as_str) == Some("edit"))
        .and_then(|t| t.get(1).cloned())
}

/// One role layer's override of one right on a channel.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Override {
    /// On the default role, so for every member.
    pub everyone: bool,
    pub permission: String,
    /// Allowed, or else denied.
    pub allow: bool,
}

/// A channel of the space that the event lands in.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct ChannelFacts {
    pub id: String,
    pub admin_only: bool,
    /// 0 = slow mode is off.
    pub slow_mode_seconds: i64,
    /// The overrides of the default role and of the author's other roles.
    pub overrides: Vec<Override>,
}

/// What the space's settings say about one author.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PostFacts {
    /// The space's creator, or someone with an admin role: never limited.
    pub admin: bool,
    /// Rights the author's roles grant in the whole space. A member who holds
    /// no role has the default role's.
    pub grants: Vec<String>,
    /// The author holds no role and the space has no default one, so nothing
    /// says what a member may do. No right is missing then: such a space was
    /// made before roles, or is not run by the backend.
    pub no_roles: bool,
    /// Where the event lands. Several for a reaction that answers messages in
    /// several channels; none for a post that names no channel of this space.
    pub channels: Vec<ChannelFacts>,
}

impl PostFacts {
    /// May the author use this right, in `channel` when given?
    fn can(&self, permission: &str, channel: Option<&ChannelFacts>) -> bool {
        // Seeing a channel is the exception: every member starts able to.
        let base = permission == VIEW_CHANNEL || self.no_roles || self.grants.iter().any(|g| g == permission);
        let Some(channel) = channel else { return base };
        let vote = |everyone: bool| {
            let mut vote = LayerVote::default();
            for o in channel.overrides.iter().filter(|o| o.everyone == everyone && o.permission == permission) {
                if o.allow {
                    vote.allow = true;
                } else {
                    vote.deny = true;
                }
            }
            vote
        };
        resolve_channel_permission(base, vote(true), vote(false))
    }

    /// The same everywhere the event lands, or in the space when it lands in
    /// no channel.
    fn can_there(&self, permission: &str) -> bool {
        if self.channels.is_empty() {
            return self.can(permission, None);
        }
        self.channels.iter().all(|c| self.can(permission, Some(c)))
    }
}

/// Why a member's post is refused by the space's settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    /// A channel they may not see. Doesn't say so: that it exists is not theirs
    /// to know.
    Unseen,
    AdminsOnly,
    NoSending,
    NoFiles,
    NoReactions,
}

impl Limit {
    pub fn reason(self) -> &'static str {
        match self {
            Limit::Unseen => "restricted: you can't post in this channel",
            Limit::AdminsOnly => "restricted: only admins can post in this channel",
            Limit::NoSending => "restricted: your role can't send messages here",
            Limit::NoFiles => "restricted: your role can't attach files here",
            Limit::NoReactions => "restricted: your role can't add reactions here",
        }
    }
}

/// The first limit that stops this, or none. Slow mode is not among them: it
/// ends by itself, and depends on when they last posted ([`slow_mode`]).
///
/// Reactions and votes answer something an admin put there, so an admins-only
/// channel and a role that can't send take them.
pub fn limit(posting: &Posting, facts: &PostFacts) -> Option<Limit> {
    if facts.admin {
        return None;
    }
    if !facts.can_there(VIEW_CHANNEL) {
        return Some(Limit::Unseen);
    }
    match posting.act {
        Act::Post if facts.channels.iter().any(|c| c.admin_only) => Some(Limit::AdminsOnly),
        Act::Post if !facts.can_there(SEND_MESSAGES) => Some(Limit::NoSending),
        Act::Post if posting.files && !facts.can_there(ATTACH_FILES) => Some(Limit::NoFiles),
        Act::React if !facts.can_there(ADD_REACTIONS) => Some(Limit::NoReactions),
        _ => None,
    }
}

/// A slowed channel this event takes its author's turn in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlowMode {
    pub channel: String,
    /// One message per person in this many seconds.
    pub seconds: i64,
}

/// Slow mode holds for chat (messages and polls), and for nobody who looks
/// after the channel: admins, and whoever may delete others' messages there.
pub fn slow_mode(posting: &Posting, facts: &PostFacts) -> Option<SlowMode> {
    if facts.admin || !posting.chat {
        return None;
    }
    let channel = facts.channels.iter().find(|c| c.slow_mode_seconds > 0)?;
    if facts.can(MANAGE_MESSAGES, Some(channel)) && !facts.no_roles {
        return None;
    }
    Some(SlowMode { channel: channel.id.clone(), seconds: channel.slow_mode_seconds })
}

/// What someone who posts before their turn is told. Clients read the trailing
/// number (unix seconds) to count down; the wait in words is for those that
/// show the line as it is.
pub fn slow_mode_refusal(until: i64, now: i64) -> String {
    let wait = (until - now).max(1);
    let (n, unit) = match wait {
        ..120 => (wait, "second"),
        120..7200 => ((wait + 59) / 60, "minute"),
        _ => ((wait + 3599) / 3600, "hour"),
    };
    let s = if n == 1 { "" } else { "s" };
    format!("restricted: slow mode is on in this channel, you can post again in {n} {unit}{s}, at {until}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: i32, tags: &[&[&str]]) -> Event {
        Event {
            id: "id".into(),
            pubkey: "alice".into(),
            created_at: 1,
            kind,
            tags: tags.iter().map(|t| t.iter().map(|s| s.to_string()).collect()).collect(),
            content: String::new(),
            sig: String::new(),
        }
    }

    fn posting(kind: i32, tags: &[&[&str]]) -> Posting {
        Posting::of(&event(kind, tags))
    }

    fn over(everyone: bool, permission: &str, allow: bool) -> Override {
        Override { everyone, permission: permission.into(), allow }
    }

    fn channel(id: &str, overrides: Vec<Override>) -> ChannelFacts {
        ChannelFacts { id: id.into(), overrides, ..Default::default() }
    }

    /// A member with the rights a new space's Member role starts with.
    fn member(channels: Vec<ChannelFacts>) -> PostFacts {
        PostFacts {
            grants: [SEND_MESSAGES, ADD_REACTIONS, ATTACH_FILES].map(String::from).to_vec(),
            channels,
            ..Default::default()
        }
    }

    const H: &[&str] = &["h", "s1"];
    const IN_NEWS: &[&str] = &["channel", "news"];
    const FILE: &[&str] = &["imeta", "url https://x.test/a.jpg", "m image/jpeg"];

    #[test]
    fn a_member_with_the_usual_rights_is_not_limited() {
        let facts = member(vec![channel("news", vec![])]);
        for kind in [9, 1068, 7, 1018, 31683, 30023, 1] {
            assert_eq!(limit(&posting(kind, &[H, IN_NEWS, FILE]), &facts), None, "kind {kind}");
        }
    }

    #[test]
    fn an_admins_only_channel_takes_posts_from_admins_and_answers_from_everyone() {
        let mut facts = member(vec![ChannelFacts { admin_only: true, ..channel("news", vec![]) }]);
        for kind in [9, 1068, 31683, 33123, 30119, 30023, 1, 22, 4290] {
            assert_eq!(limit(&posting(kind, &[H, IN_NEWS]), &facts), Some(Limit::AdminsOnly), "kind {kind}");
        }
        assert_eq!(limit(&posting(7, &[H, &["e", "m"]]), &facts), None);
        assert_eq!(limit(&posting(1018, &[H, &["e", "p"]]), &facts), None);
        // Whoever may delete messages there is still not an admin.
        facts.grants.push(MANAGE_MESSAGES.into());
        assert_eq!(limit(&posting(9, &[H, IN_NEWS]), &facts), Some(Limit::AdminsOnly));
        facts.admin = true;
        assert_eq!(limit(&posting(9, &[H, IN_NEWS]), &facts), None);
    }

    #[test]
    fn without_the_right_to_send_nothing_is_posted_but_answers_are() {
        let facts = PostFacts { grants: vec![ADD_REACTIONS.into()], ..Default::default() };
        for kind in [9, 1068, 31683, 30023, 4290] {
            assert_eq!(limit(&posting(kind, &[H]), &facts), Some(Limit::NoSending), "kind {kind}");
        }
        assert_eq!(limit(&posting(7, &[H, &["e", "m"]]), &facts), None);
        assert_eq!(limit(&posting(1018, &[H, &["e", "p"]]), &facts), None);
    }

    #[test]
    fn what_shows_nobody_anything_is_not_a_post() {
        let facts = PostFacts::default();
        assert_eq!(limit(&posting(4291, &[H]), &facts), None, "a key grant");
        assert_eq!(limit(&posting(20001, &[H]), &facts), None, "an ephemeral signal");
    }

    #[test]
    fn a_channel_override_decides_in_that_channel() {
        let denied = channel("news", vec![over(true, SEND_MESSAGES, false)]);
        assert_eq!(limit(&posting(9, &[H, IN_NEWS]), &member(vec![denied.clone()])), Some(Limit::NoSending));
        // A role's allow beats what everyone is denied…
        let role = channel("news", vec![over(true, SEND_MESSAGES, false), over(false, SEND_MESSAGES, true)]);
        assert_eq!(limit(&posting(9, &[H, IN_NEWS]), &member(vec![role])), None);
        // …and a right nobody has in the space can be given in one channel.
        let open = channel("news", vec![over(true, SEND_MESSAGES, true)]);
        assert_eq!(limit(&posting(9, &[H, IN_NEWS]), &PostFacts { channels: vec![open], ..Default::default() }), None);
    }

    #[test]
    fn a_hidden_channel_takes_nothing_at_all_and_says_nothing_about_itself() {
        let facts = member(vec![channel("staff", vec![over(true, VIEW_CHANNEL, false)])]);
        for kind in [9, 1068, 7, 1018, 31683, 20001] {
            assert_eq!(limit(&posting(kind, &[H, &["channel", "staff"]]), &facts), Some(Limit::Unseen), "kind {kind}");
        }
        assert!(!Limit::Unseen.reason().contains("see"));
    }

    #[test]
    fn seeing_a_channel_needs_no_grant() {
        // The space-level right never hid anything (channel_gate).
        let facts = PostFacts { grants: vec![SEND_MESSAGES.into()], channels: vec![channel("news", vec![])], ..Default::default() };
        assert_eq!(limit(&posting(9, &[H, IN_NEWS]), &facts), None);
    }

    #[test]
    fn reactions_have_a_right_of_their_own_judged_where_the_message_is() {
        let react = posting(7, &[H, &["e", "m"]]);
        let facts = PostFacts { grants: vec![SEND_MESSAGES.into()], ..Default::default() };
        assert_eq!(limit(&react, &facts), Some(Limit::NoReactions));
        let mut facts = member(vec![channel("general", vec![]), channel("news", vec![over(true, ADD_REACTIONS, false)])]);
        assert_eq!(limit(&react, &facts), Some(Limit::NoReactions), "one of the channels says no");
        facts.channels.pop();
        assert_eq!(limit(&react, &facts), None);
    }

    #[test]
    fn files_need_a_right_of_their_own_and_music_is_not_a_file() {
        let facts = PostFacts { grants: vec![SEND_MESSAGES.into()], ..Default::default() };
        assert_eq!(limit(&posting(9, &[H, FILE]), &facts), Some(Limit::NoFiles));
        assert_eq!(limit(&posting(1, &[H, FILE]), &facts), Some(Limit::NoFiles));
        assert_eq!(limit(&posting(9, &[H]), &facts), None);
        assert_eq!(limit(&posting(31683, &[H, FILE]), &facts), None);
    }

    #[test]
    fn a_space_without_roles_has_no_missing_rights_but_keeps_its_channel_settings() {
        let mut facts = PostFacts { no_roles: true, channels: vec![channel("news", vec![])], ..Default::default() };
        for kind in [9, 7, 1018, 31683] {
            assert_eq!(limit(&posting(kind, &[H, IN_NEWS, FILE]), &facts), None, "kind {kind}");
        }
        facts.channels[0].admin_only = true;
        assert_eq!(limit(&posting(9, &[H, IN_NEWS]), &facts), Some(Limit::AdminsOnly));
    }

    #[test]
    fn slow_mode_is_for_chat_and_not_for_who_looks_after_the_channel() {
        let slowed = || ChannelFacts { slow_mode_seconds: 30, ..channel("news", vec![]) };
        let mut facts = member(vec![slowed()]);
        let turn = Some(SlowMode { channel: "news".into(), seconds: 30 });
        assert_eq!(slow_mode(&posting(9, &[H, IN_NEWS]), &facts), turn);
        assert_eq!(slow_mode(&posting(1068, &[H, IN_NEWS]), &facts), turn);
        for kind in [7, 1018, 31683, 30023] {
            assert_eq!(slow_mode(&posting(kind, &[H, IN_NEWS]), &facts), None, "kind {kind}");
        }
        facts.grants.push(MANAGE_MESSAGES.into());
        assert_eq!(slow_mode(&posting(9, &[H, IN_NEWS]), &facts), None, "a moderator");
        // Denied in this channel, so not its moderator.
        facts.channels[0].overrides.push(over(false, MANAGE_MESSAGES, false));
        assert_eq!(slow_mode(&posting(9, &[H, IN_NEWS]), &facts), turn);
        facts.admin = true;
        assert_eq!(slow_mode(&posting(9, &[H, IN_NEWS]), &facts), None);
        // In a space without roles nobody but the creator looks after it.
        let facts = PostFacts { no_roles: true, channels: vec![slowed()], ..Default::default() };
        assert_eq!(slow_mode(&posting(9, &[H, IN_NEWS]), &facts), turn);
        assert_eq!(slow_mode(&posting(9, &[H, IN_NEWS]), &member(vec![channel("news", vec![])])), None);
    }

    #[test]
    fn the_slow_mode_line_reads_for_people_and_ends_with_the_time_for_apps() {
        let line = slow_mode_refusal(1_766_512_824, 1_766_512_800);
        assert_eq!(line, "restricted: slow mode is on in this channel, you can post again in 24 seconds, at 1766512824");
        assert!(slow_mode_refusal(1_766_512_801, 1_766_512_800).contains("in 1 second, at"));
        // A clock a little ahead never says "in 0 seconds".
        assert!(slow_mode_refusal(1_766_512_800, 1_766_512_800).contains("in 1 second, at"));
        assert!(slow_mode_refusal(601, 0).contains("in 11 minutes, at"));
        assert!(slow_mode_refusal(21_600, 0).contains("in 6 hours, at"));
        // Apps tell it from a mute by its words.
        assert!(!line.contains("muted"));
    }

    #[test]
    fn an_edit_names_the_message_it_replaces() {
        assert_eq!(edited_message(&event(9, &[H, &["e", "m1", "", "edit"]])), Some("m1".into()));
        assert_eq!(edited_message(&event(9, &[H, &["e", "m1"]])), None);
        assert_eq!(edited_message(&event(1068, &[H, &["e", "m1", "", "edit"]])), None);
    }
}
