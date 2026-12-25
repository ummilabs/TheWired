//! The backend's "this space changed" nudge (kind 20900): passed on to the
//! space's members once, within a minute of being signed.
//!
//! Its readers fetch the space again, and the relay reads again who may see
//! what in it. Nobody signs in to send one, and every member holds the signed
//! event, so neither its author nor its signature says that it is news.

use std::collections::HashMap;
use std::sync::Mutex;

use crate::nostr::event::Event;

/// How long after it was signed a nudge is passed on, in seconds.
pub const MAX_AGE_SECS: i64 = 60;

/// Was this nudge signed too long ago to be passed on?
pub fn is_old(nudge: &Event, now: i64) -> bool {
    nudge.created_at < now - MAX_AGE_SECS
}

/// The nudges that were passed on: their ids and dates, each kept until
/// [`is_old`] refuses it.
#[derive(Default)]
pub struct PassedNudges(Mutex<HashMap<String, i64>>);

impl PassedNudges {
    /// True for the first copy of a nudge, which then counts as passed on.
    pub fn first(&self, nudge: &Event, now: i64) -> bool {
        let mut passed = self.0.lock().unwrap_or_else(|e| e.into_inner());
        passed.retain(|_, created_at| *created_at >= now - MAX_AGE_SECS);
        passed.insert(nudge.id.clone(), nudge.created_at).is_none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nudge(id: &str, created_at: i64) -> Event {
        Event {
            id: id.into(),
            pubkey: "backend".into(),
            created_at,
            kind: 20900,
            tags: vec![],
            content: String::new(),
            sig: String::new(),
        }
    }

    /// Whatever its date, a nudge is remembered for as long as it is taken.
    #[test]
    fn a_nudge_goes_out_once() {
        let now = 1_700_000_000;
        for created_at in [now - MAX_AGE_SECS, now, now + 600] {
            let event = nudge("n", created_at);
            let passed = PassedNudges::default();
            assert!(passed.first(&event, now));
            let until_old = created_at + MAX_AGE_SECS;
            for later in [now, until_old] {
                assert!(!is_old(&event, later) && !passed.first(&event, later), "{created_at} at {later}");
            }
            assert!(is_old(&event, until_old + 1));
            assert!(passed.first(&nudge("other", until_old + 1), until_old + 1));
            assert_eq!(passed.0.lock().unwrap().len(), 1, "an old one is forgotten");
        }
    }
}
