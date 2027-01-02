//! Operator moderation on the write path (App Store 1.2).
//!
//! The backend's admin actions write two tables the relay consults before it
//! stores anything (migration 006):
//!   - `relay.tombstones` — event ids the operator removed (`remove_event` /
//!     `remove_music`). A removed event must not come back by being
//!     re-published, by its author or by anyone holding a copy.
//!   - `relay.suspended_pubkeys` — accounts the operator suspended. The relay
//!     refuses their writes, except a NIP-09 deletion (kind 5) or a NIP-62
//!     request to vanish (kind 62): a suspended account may still take its own
//!     content down. What it posted before is served to nobody but itself
//!     ([`hidden_by_suspension`]) and comes back when the suspension is lifted;
//!     what other people need from it stays. A row with `mode = 'shadowed'`
//!     (migration 008) is the softer tier: writes are accepted and stored with a normal OK, but the
//!     read paths (`db::moderation::pg_not_hidden_predicate`, the live
//!     broadcast filter in `connection.rs`) serve them only to the author.
//!     A moderator's delete is the exception ([`hidden_by_shadow`]).
//!
//! Both tiers also apply to the account a connection is signed in as
//! (NIP-42), not only to the event's author. A direct message is a kind-1059
//! gift wrap signed by a throwaway key, so its author says nothing about who
//! sends it: a suspended session is refused, and a shadowed session's wraps to
//! other people are answered OK and dropped ([`drops_silently`]). Someone who
//! sends a wrap over an unauthenticated connection stays unknown to the relay;
//! that is what a sealed sender means.
//!
//! A lifted suspension / restored tombstone keeps its row with `lifted_at` /
//! `restored_at` set, so both actions stay reversible and on record. A removed
//! event comes back by being published again, and what its author may do today
//! (suspended, muted, banned from the space, no longer in it) is not asked
//! about an event that was let in once: `put_back` waives those checks for that
//! one id, for the minute the backend needs. A deletion still stands.
//!
//! Pure decision here; the lookup lives in `db::moderation`.

use std::collections::{HashSet, VecDeque};

use crate::db::moderation::ModerationState;
use crate::nostr::wrap_gate::KIND_GIFT_WRAP;

/// Kinds a suspended account may still publish: they only remove its content.
pub fn allowed_while_suspended(kind: i32) -> bool {
    matches!(kind, 5 | 62)
}

/// Kind 9005: a moderator deletes a message in a space.
pub const KIND_MOD_DELETE: i32 = 9005;

/// Is an event of this kind by a shadowed author kept from everyone else? A
/// shadow covers what an account writes, not the spaces it looks after: the
/// message a moderator deletes is gone for everyone, so the delete has to be
/// seen too, by the members' apps and by the space's log.
pub fn hidden_by_shadow(kind: i32) -> bool {
    kind != KIND_MOD_DELETE
}

/// Kinds of a suspended account that others go on needing, so its suspension
/// doesn't hide them: its deletions (5, 62), or copies of what it deleted would
/// stay in people's apps; the keys it gave others to an encrypted space (4291),
/// or they could no longer read one another there; and where it gets its mail
/// (10002, 10050), because it may still read what it is sent.
pub const KEPT_WHILE_SUSPENDED: [i32; 5] = [5, 62, 4291, 10002, 10050];
/// The same for what it decided as a moderator in a group (NIP-29 9000-9022).
pub const MOD_ACTIONS: std::ops::RangeInclusive<i32> = 9000..=9022;

/// Is a stored event of this kind by a suspended account kept from everyone
/// else? `db::moderation::pg_not_hidden_predicate` is the same rule in SQL.
pub fn hidden_by_suspension(kind: i32) -> bool {
    !KEPT_WHILE_SUSPENDED.contains(&kind) && !MOD_ACTIONS.contains(&kind)
}

/// Is this write from a shadowed session one that must reach nobody, without
/// the sender being told? True for a gift wrap to someone else. Their own copy
/// of it (`self_published`) is stored, so their other devices show it as sent.
pub fn drops_silently(kind: i32, state: &ModerationState, self_published: bool) -> bool {
    state.session_shadowed && kind == KIND_GIFT_WRAP && !self_published
}

/// How many dropped wraps the relay remembers.
const DROPPED_WRAPS_KEPT: usize = 4096;

/// Ids of the wraps dropped for shadowed sessions, the newest
/// [`DROPPED_WRAPS_KEPT`]: one that is sent again is answered `duplicate:`,
/// as a stored one would be.
#[derive(Debug, Default)]
pub struct DroppedWraps {
    ids: HashSet<String>,
    order: VecDeque<String>,
}

impl DroppedWraps {
    /// Note a dropped wrap. False when it had been dropped before.
    pub fn note(&mut self, id: &str) -> bool {
        if !self.ids.insert(id.to_string()) {
            return false;
        }
        self.order.push_back(id.to_string());
        if self.order.len() > DROPPED_WRAPS_KEPT {
            if let Some(oldest) = self.order.pop_front() {
                self.ids.remove(&oldest);
            }
        }
        true
    }
}

/// The `OK false` reason for a write the operator has blocked, or None.
pub fn block_reason(kind: i32, state: &ModerationState) -> Option<&'static str> {
    if state.tombstoned {
        return Some("blocked: this event was removed by the relay operator");
    }
    if (state.suspended || state.session_suspended) && !allowed_while_suspended(kind) && !state.put_back {
        return Some("blocked: this account is suspended on this relay");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const SUSPENDED: ModerationState = ModerationState {
        tombstoned: false,
        put_back: false,
        suspended: true,
        shadowed: false,
        session_suspended: false,
        session_shadowed: false,
    };

    #[test]
    fn tombstoned_events_are_refused_whatever_the_author() {
        let gone = ModerationState { tombstoned: true, ..Default::default() };
        assert!(block_reason(1, &gone).is_some());
        assert!(block_reason(5, &ModerationState { tombstoned: true, ..SUSPENDED }).is_some());
    }

    #[test]
    fn suspended_accounts_may_only_remove_their_own_content() {
        for kind in [1, 1984, 31683] {
            assert!(block_reason(kind, &SUSPENDED).is_some(), "kind {kind}");
        }
        assert_eq!(block_reason(5, &SUSPENDED), None);
        assert_eq!(block_reason(62, &SUSPENDED), None);
    }

    #[test]
    fn an_event_the_operator_puts_back_is_let_in_for_a_suspended_author() {
        assert_eq!(block_reason(1, &ModerationState { put_back: true, ..SUSPENDED }), None);
        let still_removed = ModerationState { put_back: true, tombstoned: true, ..SUSPENDED };
        assert!(block_reason(1, &still_removed).is_some());
    }

    #[test]
    fn a_suspended_session_cannot_send_a_wrap_signed_by_a_throwaway_key() {
        let session = ModerationState { session_suspended: true, ..Default::default() };
        assert!(block_reason(1059, &session).is_some());
        assert_eq!(block_reason(5, &session), None);
    }

    #[test]
    fn a_shadowed_session_is_never_refused_but_its_wraps_reach_nobody() {
        let session = ModerationState { session_shadowed: true, ..Default::default() };
        assert_eq!(block_reason(1059, &session), None);
        assert!(drops_silently(1059, &session, false));
        assert!(!drops_silently(1059, &session, true), "their own copy is kept");
        assert!(!drops_silently(1, &session, false), "their notes are stored and shown to them");
        assert!(!drops_silently(1059, &ModerationState::default(), false));
    }

    #[test]
    fn a_shadow_hides_what_is_written_not_what_is_moderated() {
        assert!(!hidden_by_shadow(9005));
        for kind in [0, 1, 5, 7, 9, 1111, 31683] {
            assert!(hidden_by_shadow(kind), "kind {kind}");
        }
    }

    #[test]
    fn a_suspension_hides_posts_and_leaves_what_others_need() {
        for kind in [0, 1, 7, 9, 1111, 20, 30023, 31683] {
            assert!(hidden_by_suspension(kind), "kind {kind}");
        }
        for kind in [5, 62, 4291, 9000, 9005, 9022, 10002, 10050] {
            assert!(!hidden_by_suspension(kind), "kind {kind}");
        }
    }

    #[test]
    fn a_wrap_dropped_twice_is_known_until_enough_others_came() {
        let mut dropped = DroppedWraps::default();
        assert!(dropped.note("a"));
        assert!(!dropped.note("a"));
        for i in 0..DROPPED_WRAPS_KEPT {
            assert!(dropped.note(&format!("w{i}")));
        }
        assert_eq!(dropped.ids.len(), DROPPED_WRAPS_KEPT);
        assert!(dropped.note("a"), "forgotten by now");
    }

    #[test]
    fn everyone_else_passes() {
        assert_eq!(block_reason(1, &ModerationState::default()), None);
    }
}
