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
//!     content down. A row with `mode = 'shadowed'` (migration 008) is the
//!     softer tier: writes are accepted and stored with a normal OK, but the
//!     read paths (`db::moderation::pg_not_shadowed_predicate`, the live
//!     broadcast filter in `connection.rs`) serve them only to the author.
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

use crate::db::moderation::ModerationState;
use crate::nostr::wrap_gate::KIND_GIFT_WRAP;

/// Kinds a suspended account may still publish: they only remove its content.
pub fn allowed_while_suspended(kind: i32) -> bool {
    matches!(kind, 5 | 62)
}

/// Is this write from a shadowed session one that must reach nobody, without
/// the sender being told? True for a gift wrap to someone else. Their own copy
/// of it (`self_published`) is stored, so their other devices show it as sent.
pub fn drops_silently(kind: i32, state: &ModerationState, self_published: bool) -> bool {
    state.session_shadowed && kind == KIND_GIFT_WRAP && !self_published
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
    fn everyone_else_passes() {
        assert_eq!(block_reason(1, &ModerationState::default()), None);
    }
}
