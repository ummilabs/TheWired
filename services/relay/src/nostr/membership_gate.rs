//! Publish-side membership gate for h-tagged (space-scoped) events.
//!
//! Background: the relay's per-connection broadcast filter (`is_event_visible_to`
//! in `connection.rs`) hides h-tagged events from non-members on the *receive*
//! path. But that filter has no role in the publish path. Without this gate,
//! a kicked user (no longer in `app.space_members`) could still POST kind:9
//! messages with the space's `h` tag — the relay would store them and other
//! members would see them in their broadcast stream.
//!
//! This module factors the decision into pure logic so it can be unit-tested
//! without a database. The handler does the DB lookups and feeds the results
//! into `evaluate_publish_gate`.
//!
//! Multi-space events (several `["h", id]` tags — music kinds may list every
//! space a track is shared into) are gated **all-of**: the author must be a
//! member of every listed space the relay can resolve. Ids the relay does not
//! know (`SpaceMembership::Unknown`: neither an `app.spaces` row nor a
//! `relay.groups` row) are ignored so a track can also be tagged for a space
//! hosted elsewhere, but at least one resolved membership is required — an
//! event whose h tags are ALL unknown would otherwise be stored as space-scoped
//! content nobody here can read, or as a way to smuggle in unreadable rows.
//!
//! NIP-29 management kinds (and a few related ones) are exempt because they
//! either have their own auth checks (admin-only kinds 9000/9001/9005/9007/9008)
//! or are *explicitly* valid from non-members (9021 join request, 9022 leave,
//! 5 NIP-09 self-deletion, 1984 NIP-56 report).

use crate::nostr::event::Event;
use crate::nostr::post_rules::{Limit, SlowMode};

/// Outcome of the publish gate.
#[derive(Debug, PartialEq, Eq)]
pub enum PublishVerdict {
    Allow,
    /// Reject with a static reason that becomes the prefix of the OK message.
    Reject(&'static str),
    /// A member who is muted here, until this unix second.
    Muted { until: i64 },
}

/// The reason sent to someone who is not in the space. Clients match
/// `auth-required: … not a member` to drop a space they were removed from, so
/// both of these keep that wording.
pub const NOT_A_MEMBER: &str = "auth-required: not a member of this group";
pub const BANNED: &str = "auth-required: not a member of this group (banned)";

impl PublishVerdict {
    /// The OK message of a refusal; None when the event may be published.
    pub fn refusal(&self) -> Option<String> {
        match self {
            PublishVerdict::Allow => None,
            PublishVerdict::Reject(reason) => Some((*reason).to_string()),
            // Clients read the trailing number to say when it ends.
            PublishVerdict::Muted { until } => Some(format!("restricted: you are muted in this space until {until}")),
        }
    }
}

/// Whether an event of this kind needs to pass the h-tag membership check
/// before being stored/broadcast. Returns false for NIP-29 management and
/// related auxiliary kinds, which are handled elsewhere or valid from non-members.
///
/// Reserved for DM phase 2 (docs/DM_WIRE_CONTRACT.md §10): Marmot kind-445
/// group events carry an `h` tag that is an MLS `nostr_group_id`, NOT a NIP-29
/// group id, and are signed by a fresh ephemeral key per event. They must be
/// exempted here (and stored as public-opaque) before the relay can carry
/// Marmot traffic. Not done yet — 445 is still gated like any other kind.
pub fn requires_h_membership_check(kind: i32) -> bool {
    !matches!(
        kind,
        5      // NIP-09 self-deletion (author-only)
        | 9000 // NIP-29 add user (admin-gated)
        | 9001 // NIP-29 remove user (admin-gated)
        | 9002 // NIP-29 edit metadata (admin-gated)
        | 9005 // NIP-29 mod delete event (admin-gated)
        | 9007 // NIP-29 create group
        | 9008 // NIP-29 delete group
        | 9021 // NIP-29 join request (from non-member by definition)
        | 9022 // NIP-29 leave request
        | 1984 // NIP-56 report: anyone may report content in any space
    )
}

/// Upper bound on DISTINCT `h` tags a single event may carry, whatever its
/// kind. Each one costs a lookup on publish, so this caps the per-EVENT DB
/// work. The relay refuses more on receipt ([`h_tag_violation`]);
/// [`evaluate_publish_gate`] repeats it for the kinds it decides on.
pub const MAX_H_TAGS: usize = 16;

/// The `invalid:` reason for an event with more than [`MAX_H_TAGS`] distinct
/// `h` tags, or `None`. Reads the event alone and stops at the first one over.
pub fn h_tag_violation(event: &Event) -> Option<String> {
    let mut seen: Vec<&str> = Vec::new();
    for tag in &event.tags {
        let [name, id, ..] = tag.as_slice() else { continue };
        if name != "h" || seen.contains(&id.as_str()) {
            continue;
        }
        if seen.len() == MAX_H_TAGS {
            return Some("invalid: too many h tags".to_string());
        }
        seen.push(id);
    }
    None
}

/// The author's standing in one h-tagged space, as resolved by the relay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpaceMembership {
    /// The relay hosts no space/group with this id — ignored by the gate.
    Unknown,
    /// The space exists here and the author is NOT a member.
    NonMember,
    /// The space exists here and the author is banned from it.
    Banned,
    /// A member whose moderators muted them (in the whole space, or in the
    /// channel this event is posted to) until this unix second.
    Muted { until: i64 },
    /// A member, but the space's settings don't let them post this here.
    Limited(Limit),
    /// The space exists here and the author is a member who may post this,
    /// slow mode aside ([`Standing::slow_mode`]).
    Member,
}

/// What the relay finds out about the author in one h-tagged space.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Standing {
    pub membership: SpaceMembership,
    /// The slowed channel this event takes its author's turn in, for a
    /// [`SpaceMembership::Member`]. Whether it is their turn is asked last
    /// (`Db::claim_slow_mode`), so that a refusal for any other reason leaves
    /// the turn alone.
    pub slow_mode: Option<SlowMode>,
}

impl From<SpaceMembership> for Standing {
    fn from(membership: SpaceMembership) -> Self {
        Standing { membership, slow_mode: None }
    }
}

/// Pure gate: given an event and the author's membership status in each of
/// its distinct h-tagged spaces (in tag order), decide whether the relay
/// should accept this publish.
///
/// Rules, in order:
///   1. no h tag → Allow (not space-scoped);
///   2. exempt kind (`requires_h_membership_check` false) → Allow;
///   3. more than [`MAX_H_TAGS`] distinct h tags → Reject;
///   4. any resolved space the author is Banned from, or a NonMember of → Reject;
///   5. any space where the author is Muted → Muted (the longest one);
///   6. any space whose settings don't let the author post this → Reject;
///   7. no resolved Member at all (every id Unknown) → Reject;
///   8. otherwise Allow.
///
/// For a single-h event this is exactly the old boolean gate: `[Member]` →
/// Allow, `[NonMember]` → Reject. The statuses are computed by the caller
/// via `Db::space_membership` (`app.*` ∪ `relay.*` on Postgres, relay-native
/// on SQLite).
pub fn evaluate_publish_gate(event: &Event, statuses: &[SpaceMembership]) -> PublishVerdict {
    let h_tags = event.get_tag_values("h");

    // Events without an h tag are not space-scoped — gate doesn't apply.
    if h_tags.is_empty() {
        return PublishVerdict::Allow;
    }

    // Exempt kinds (NIP-29 management) skip the membership check.
    if !requires_h_membership_check(event.kind) {
        return PublishVerdict::Allow;
    }

    if distinct_h_tags(event).len() > MAX_H_TAGS {
        return PublishVerdict::Reject("invalid: too many h tags");
    }

    if statuses.contains(&SpaceMembership::Banned) {
        return PublishVerdict::Reject(BANNED);
    }

    if statuses.contains(&SpaceMembership::NonMember) {
        return PublishVerdict::Reject(NOT_A_MEMBER);
    }

    let muted_until = statuses.iter().filter_map(|s| match s {
        SpaceMembership::Muted { until } => Some(*until),
        _ => None,
    });
    if let Some(until) = muted_until.max() {
        return PublishVerdict::Muted { until };
    }

    let limited = statuses.iter().find_map(|s| match s {
        SpaceMembership::Limited(limit) => Some(*limit),
        _ => None,
    });
    if let Some(limit) = limited {
        return PublishVerdict::Reject(limit.reason());
    }

    if !statuses.contains(&SpaceMembership::Member) {
        return PublishVerdict::Reject(NOT_A_MEMBER);
    }

    PublishVerdict::Allow
}

/// The event's `h` tag values with duplicates removed, first occurrence wins.
/// The caller resolves one [`SpaceMembership`] per entry, in this order.
pub fn distinct_h_tags(event: &Event) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for h in event.get_tag_values("h") {
        if !out.contains(&h) {
            out.push(h);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event_with(kind: i32, tags: Vec<Vec<String>>) -> Event {
        Event {
            id: "id".to_string(),
            pubkey: "alice".to_string(),
            created_at: 1_000_000,
            kind,
            tags,
            content: String::new(),
            sig: "sig".to_string(),
        }
    }

    fn h_tagged(kind: i32) -> Event {
        event_with(kind, vec![vec!["h".into(), "space_x".into()]])
    }

    fn multi_h(kind: i32, ids: &[&str]) -> Event {
        event_with(
            kind,
            ids.iter().map(|id| vec!["h".to_string(), id.to_string()]).collect(),
        )
    }

    use SpaceMembership::{Banned, Member, Muted, NonMember, Unknown};

    const NOT_A_MEMBER: PublishVerdict =
        PublishVerdict::Reject("auth-required: not a member of this group");

    // ── bans and mutes ──────────────────────────────────────────────────

    #[test]
    fn a_banned_author_is_told_so_and_clients_still_recognize_it() {
        let verdict = evaluate_publish_gate(&h_tagged(9), &[Banned]);
        let reason = verdict.refusal().expect("refused");
        assert!(reason.starts_with("auth-required:") && reason.contains("not a member"), "{reason}");
        assert!(reason.contains("banned"), "{reason}");
    }

    #[test]
    fn a_muted_member_cannot_post_any_gated_kind() {
        for kind in [1, 7, 9, 20, 22, 1068, 1111, 30023, 31683, 20001] {
            assert_eq!(evaluate_publish_gate(&h_tagged(kind), &[Muted { until: 50 }]), PublishVerdict::Muted { until: 50 }, "kind {kind}");
        }
    }

    #[test]
    fn a_muted_member_may_still_delete_leave_and_report() {
        for kind in [5, 9022, 1984] {
            assert_eq!(evaluate_publish_gate(&h_tagged(kind), &[Muted { until: 50 }]), PublishVerdict::Allow, "kind {kind}");
        }
    }

    #[test]
    fn the_mute_message_carries_when_it_ends() {
        let reason = PublishVerdict::Muted { until: 1_766_543_210 }.refusal().unwrap();
        assert_eq!(reason, "restricted: you are muted in this space until 1766543210");
    }

    #[test]
    fn across_spaces_a_ban_beats_a_mute_and_the_longest_mute_is_reported() {
        let track = multi_h(31683, &["s1", "s2", "s3"]);
        assert_eq!(evaluate_publish_gate(&track, &[Muted { until: 5 }, Member, Muted { until: 9 }]), PublishVerdict::Muted { until: 9 });
        assert_eq!(evaluate_publish_gate(&track, &[Muted { until: 5 }, Banned, Member]), PublishVerdict::Reject(BANNED));
        assert_eq!(evaluate_publish_gate(&track, &[Muted { until: 5 }, NonMember, Member]), NOT_A_MEMBER);
    }

    // ── the space's settings ────────────────────────────────────────────

    #[test]
    fn a_limited_member_is_refused_with_the_reason() {
        for limit in [Limit::Unseen, Limit::AdminsOnly, Limit::NoSending, Limit::NoFiles, Limit::NoReactions] {
            let verdict = evaluate_publish_gate(&h_tagged(9), &[SpaceMembership::Limited(limit)]);
            let reason = verdict.refusal().expect("refused");
            assert!(reason.starts_with("restricted: "), "{reason}");
            // Neither of the lines clients act on: they are still a member, and
            // nobody muted them.
            assert!(!reason.contains("not a member") && !reason.contains("muted"), "{reason}");
        }
    }

    #[test]
    fn a_limit_in_one_space_stops_a_post_to_several_and_comes_after_bans_and_mutes() {
        let track = multi_h(31683, &["s1", "s2"]);
        let limited = SpaceMembership::Limited(Limit::NoSending);
        assert_eq!(evaluate_publish_gate(&track, &[Member, limited]), PublishVerdict::Reject(Limit::NoSending.reason()));
        assert_eq!(evaluate_publish_gate(&track, &[limited, Unknown]), PublishVerdict::Reject(Limit::NoSending.reason()));
        assert_eq!(evaluate_publish_gate(&track, &[limited, Banned]), PublishVerdict::Reject(BANNED));
        assert_eq!(evaluate_publish_gate(&track, &[limited, NonMember]), NOT_A_MEMBER);
        assert_eq!(evaluate_publish_gate(&track, &[limited, Muted { until: 5 }]), PublishVerdict::Muted { until: 5 });
    }

    // ── requires_h_membership_check ─────────────────────────────────────

    #[test]
    fn ordinary_content_kinds_require_membership_check() {
        // Kinds where a kicked member could otherwise spam the channel.
        for kind in [1, 9, 22, 1311, 30023, 30311] {
            assert!(
                requires_h_membership_check(kind),
                "kind {kind} should require membership check"
            );
        }
    }

    #[test]
    fn nip29_management_kinds_exempt() {
        for kind in [5, 9000, 9001, 9002, 9005, 9007, 9008, 9021, 9022] {
            assert!(
                !requires_h_membership_check(kind),
                "kind {kind} must skip membership check (handled separately)"
            );
        }
    }

    #[test]
    fn reports_are_exempt_so_non_members_can_report_space_content() {
        assert!(!requires_h_membership_check(1984));
    }

    // ── evaluate_publish_gate ───────────────────────────────────────────

    /// Reproduces the reported bug pre-fix: a kicked member's kind:9 chat
    /// message tagged with `h=space_x` must NOT be accepted by the relay.
    /// Before the fix, the publish path stored and broadcast the event regardless.
    #[test]
    fn kicked_member_cannot_post_to_space_chat() {
        let chat = h_tagged(9);
        assert_eq!(
            evaluate_publish_gate(&chat, &[NonMember]),
            PublishVerdict::Reject("auth-required: not a member of this group"),
        );
    }

    /// Sanity: actual members are accepted.
    #[test]
    fn member_can_post_to_space_chat() {
        let chat = h_tagged(9);
        assert_eq!(evaluate_publish_gate(&chat, &[Member]), PublishVerdict::Allow);
    }

    /// Events with no h tag (e.g. global kind:1 notes) are not subject to
    /// space-membership checks even if the author isn't in any space.
    #[test]
    fn untagged_events_always_pass_gate() {
        let global_note = event_with(1, vec![]);
        assert_eq!(
            evaluate_publish_gate(&global_note, &[]),
            PublishVerdict::Allow,
        );
    }

    /// A kicked user must be allowed to send kind:9022 (leave) — that's how
    /// they signal departure. The membership check would otherwise create
    /// a circular block.
    #[test]
    fn leave_request_allowed_from_non_member() {
        let leave = h_tagged(9022);
        assert_eq!(evaluate_publish_gate(&leave, &[NonMember]), PublishVerdict::Allow);
    }

    /// Join requests come from non-members by definition.
    #[test]
    fn join_request_allowed_from_non_member() {
        let join = h_tagged(9021);
        assert_eq!(evaluate_publish_gate(&join, &[NonMember]), PublishVerdict::Allow);
    }

    /// NIP-29 admin actions (kind 9001 = remove user) bypass this gate; they
    /// are admin-checked in `nip29::moderation::handle_remove_user`. The
    /// membership gate must not double-reject them.
    #[test]
    fn admin_kind_bypasses_membership_gate() {
        // The admin who's running the kick may not even be h-tagged as a
        // member in some flows (e.g. role hierarchy via app.space_admins).
        let kick_event = h_tagged(9001);
        assert_eq!(
            evaluate_publish_gate(&kick_event, &[NonMember]),
            PublishVerdict::Allow,
        );
    }

    /// NIP-09 self-deletions (kind 5) are not gated here — author identity
    /// is verified inside `handle_deletion`. Kicked members must still be
    /// able to delete their own past content.
    #[test]
    fn self_deletion_bypasses_membership_gate() {
        let deletion = h_tagged(5);
        assert_eq!(
            evaluate_publish_gate(&deletion, &[NonMember]),
            PublishVerdict::Allow,
        );
    }

    /// Kind:22 (video posts) and kind:1311 (live chat) are common content
    /// vectors a kicked spammer could exploit — all must be gated.
    #[test]
    fn content_kinds_other_than_chat_also_gated() {
        for kind in [22, 1311] {
            let evt = h_tagged(kind);
            assert_eq!(
                evaluate_publish_gate(&evt, &[NonMember]),
                PublishVerdict::Reject("auth-required: not a member of this group"),
                "kind {kind} should be rejected for non-members",
            );
        }
    }

    // ── multi-space (several h tags) ────────────────────────────────────

    /// A single unknown id (space hosted elsewhere) alone cannot pass: the
    /// gate needs at least one resolved membership.
    #[test]
    fn single_unknown_space_rejected() {
        let chat = h_tagged(9);
        assert_eq!(evaluate_publish_gate(&chat, &[Unknown]), NOT_A_MEMBER);
    }

    /// Member of every listed space → accepted.
    #[test]
    fn multi_h_member_of_all_allowed() {
        let track = multi_h(31683, &["s1", "s2", "s3"]);
        assert_eq!(
            evaluate_publish_gate(&track, &[Member, Member, Member]),
            PublishVerdict::Allow
        );
    }

    /// Non-member of ANY listed (resolved) space → rejected, even if a member
    /// of the others. Sharing into a space you are not in is not allowed.
    #[test]
    fn multi_h_non_member_of_one_rejected() {
        let track = multi_h(31683, &["s1", "s2"]);
        assert_eq!(evaluate_publish_gate(&track, &[Member, NonMember]), NOT_A_MEMBER);
        assert_eq!(evaluate_publish_gate(&track, &[NonMember, Member]), NOT_A_MEMBER);
    }

    /// Ids the relay does not host are ignored as long as one listed space
    /// resolves to a membership.
    #[test]
    fn multi_h_unknown_ignored_when_another_is_member() {
        let track = multi_h(31683, &["elsewhere", "s2"]);
        assert_eq!(
            evaluate_publish_gate(&track, &[Unknown, Member]),
            PublishVerdict::Allow
        );
    }

    /// All listed ids unknown → nothing here vouches for the author; reject.
    #[test]
    fn multi_h_all_unknown_rejected() {
        let track = multi_h(31683, &["a", "b"]);
        assert_eq!(evaluate_publish_gate(&track, &[Unknown, Unknown]), NOT_A_MEMBER);
    }

    /// More than MAX_H_TAGS distinct ids → rejected up front, regardless of
    /// membership.
    #[test]
    fn multi_h_too_many_rejected() {
        let ids: Vec<String> = (0..=MAX_H_TAGS).map(|i| format!("s{i}")).collect();
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        let track = multi_h(31683, &refs);
        let statuses = vec![Member; MAX_H_TAGS + 1];
        assert_eq!(
            evaluate_publish_gate(&track, &statuses),
            PublishVerdict::Reject("invalid: too many h tags")
        );
        // Exactly MAX_H_TAGS is fine.
        let track_ok = multi_h(31683, &refs[..MAX_H_TAGS]);
        assert_eq!(
            evaluate_publish_gate(&track_ok, &[Member; MAX_H_TAGS]),
            PublishVerdict::Allow
        );
    }

    /// The cap on receipt has no exempt kinds.
    #[test]
    fn too_many_h_tags_are_refused_for_every_kind() {
        let ids: Vec<String> = (0..=MAX_H_TAGS).map(|i| format!("s{i}")).collect();
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        for kind in [5, 9, 1984, 9000, 9022, 20900, 31683] {
            assert_eq!(h_tag_violation(&multi_h(kind, &refs)).as_deref(), Some("invalid: too many h tags"), "kind {kind}");
            assert_eq!(h_tag_violation(&multi_h(kind, &refs[..MAX_H_TAGS])), None, "kind {kind} at the cap");
        }
        // One space named many times is one space, and a tag without a value names none.
        assert_eq!(h_tag_violation(&multi_h(9, &["s1"; MAX_H_TAGS * 2])), None);
        assert_eq!(h_tag_violation(&event_with(9, vec![vec!["h".into()]; MAX_H_TAGS * 2])), None);
    }

    /// Duplicate h tags count once toward the cap and collapse in
    /// `distinct_h_tags` (first occurrence order).
    #[test]
    fn duplicate_h_tags_are_deduped() {
        let track = multi_h(31683, &["s1", "s2", "s1"]);
        assert_eq!(distinct_h_tags(&track), vec!["s1".to_string(), "s2".to_string()]);
        let many: Vec<String> = (0..MAX_H_TAGS * 2).map(|i| format!("s{}", i % 2)).collect();
        let refs: Vec<&str> = many.iter().map(String::as_str).collect();
        let dup = multi_h(31683, &refs);
        assert_eq!(evaluate_publish_gate(&dup, &[Member, Member]), PublishVerdict::Allow);
    }

    /// Exempt kinds bypass the gate even with several h tags.
    #[test]
    fn multi_h_exempt_kind_allowed() {
        let leave = multi_h(9022, &["s1", "s2"]);
        assert_eq!(
            evaluate_publish_gate(&leave, &[NonMember, NonMember]),
            PublishVerdict::Allow
        );
    }
}
