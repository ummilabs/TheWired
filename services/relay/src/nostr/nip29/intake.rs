//! What holds for every group management event (kinds 9000-9022), whichever
//! handler carries it out.
//!
//! - It counts once. It is stored together with what it changes
//!   (`Db::manage_group`, `Db::delete_and_store`), so a stored one was carried
//!   out and one that is not stored was not. A client that lost the answer, or
//!   got `error:`, sends the same event again: it is answered `duplicate:`
//!   with success, or carried out then. The handler asks for that before
//!   anything else, for kind 5 too.
//! - It has its group to itself while it is handled ([`GroupTurns`]).
//! - It counts for the person who signed it: the connection is signed in
//!   (NIP-42) with that key ([`refusal`]).
//! - It is about one group, the one its author's rights are checked in
//!   ([`refusal`]).
//! - It does not undo what was done after it was signed ([`change_time`]).

use std::hash::{DefaultHasher, Hash, Hasher};
use tokio::sync::{Mutex, MutexGuard};

use crate::db::Db;
use crate::nostr::event::Event;
use crate::nostr::membership_gate::distinct_h_tags;
use crate::nostr::wrap_gate::unix_now;

/// NIP-29's moderation and join/leave kinds.
pub fn is_management_kind(kind: i32) -> bool {
    (9000..=9022).contains(&kind)
}

/// Why a management event is refused before its handler runs, or `None`.
/// `authed` is the key the connection is signed in with.
///
/// `auth-required:` is what NIP-42 clients answer by signing in and sending
/// the event once more. Its wording leaves "not a member" out: clients take
/// that for having been removed from the group.
pub fn refusal(event: &Event, authed: Option<&str>) -> Option<&'static str> {
    match authed {
        None => return Some("auth-required: sign in to manage a group"),
        Some(pubkey) if pubkey != event.pubkey => {
            return Some("restricted: sign in with the key that signed this event")
        }
        Some(_) => {}
    }
    (distinct_h_tags(event).len() > 1).then_some("invalid: a group management event names one group")
}

/// The time a management event counts from: when its author signed it, but not
/// later than now, so that a clock that runs ahead does not lock out the
/// changes that follow.
pub fn change_time(event: &Event) -> i64 {
    event.created_at.min(unix_now())
}

/// Store a management event that changes nothing in the relay's own tables: a
/// request an admin has to decide on, or one the backend acts on.
pub async fn keep(db: &Db, event: &Event) -> anyhow::Result<()> {
    anyhow::ensure!(db.store_event(event).await?, "event {} was not stored", event.id);
    Ok(())
}

/// Hands out a group's turn: its management events are handled one after the
/// other, each from the look for an earlier copy to the lists signed after it.
/// So of two copies the second finds the first stored, and the member list
/// stored last is the one of the last change. Two groups may wait for the same
/// turn, which costs a moment and nothing else.
#[derive(Default)]
pub struct GroupTurns([Mutex<()>; 32]);

pub type GroupTurn<'a> = MutexGuard<'a, ()>;

impl GroupTurns {
    pub async fn take(&self, group_id: &str) -> GroupTurn<'_> {
        let mut hasher = DefaultHasher::new();
        group_id.hash(&mut hasher);
        self.0[hasher.finish() as usize % self.0.len()].lock().await
    }

    /// The turn an event is handled in: its group's. A deletion (kind 5), and a
    /// create that leaves the id to the relay, only wait for copies of
    /// themselves.
    pub async fn take_for(&self, event: &Event) -> GroupTurn<'_> {
        let group = event.get_tag_value("h").filter(|_| is_management_kind(event.kind));
        self.take(group.as_deref().unwrap_or(&event.id)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: i32, created_at: i64, groups: &[&str]) -> Event {
        Event {
            id: "id".into(),
            pubkey: "alice".into(),
            created_at,
            kind,
            tags: groups.iter().map(|g| vec!["h".to_string(), g.to_string()]).collect(),
            content: String::new(),
            sig: "sig".into(),
        }
    }

    #[test]
    fn it_counts_only_for_the_signed_in_author() {
        let kick = event(9001, 100, &["g"]);
        assert!(refusal(&kick, None).unwrap().starts_with("auth-required:"));
        assert!(refusal(&kick, Some("bob")).unwrap().starts_with("restricted:"));
        assert_eq!(refusal(&kick, Some("alice")), None);
    }

    /// The desktop reads `auth-required: … not a member` as "you were removed".
    #[test]
    fn asking_to_sign_in_does_not_read_like_a_removal() {
        assert!(!refusal(&event(9021, 100, &["g"]), None).unwrap().contains("member"));
    }

    #[test]
    fn it_names_one_group() {
        assert!(refusal(&event(9005, 100, &["g", "other"]), Some("alice")).unwrap().starts_with("invalid:"));
        assert_eq!(refusal(&event(9005, 100, &["g", "g"]), Some("alice")), None, "the same group twice is one group");
        // The handlers answer a missing tag themselves.
        assert_eq!(refusal(&event(9005, 100, &[]), Some("alice")), None);
    }

    #[test]
    fn a_clock_that_runs_ahead_counts_as_now() {
        let now = unix_now();
        assert_eq!(change_time(&event(9000, now - 50, &["g"])), now - 50);
        assert!((now..=now + 5).contains(&change_time(&event(9000, now + 600, &["g"]))));
    }

    #[test]
    fn management_kinds() {
        for kind in [9000, 9001, 9002, 9005, 9007, 9008, 9009, 9021, 9022] {
            assert!(is_management_kind(kind), "{kind}");
        }
        for kind in [5, 9, 1984, 8999, 9023, 39000] {
            assert!(!is_management_kind(kind), "{kind}");
        }
    }
}
