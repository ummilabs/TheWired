//! Relay-wide state of the connection layer.

use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::sync::watch;

use crate::nostr::nip29::intake::GroupTurns;
use crate::nostr::space_nudge::PassedNudges;
use crate::protocol::rate_limit::PubkeyLimiter;

/// While the relay is full it says so once per this interval, not per refusal.
const REFUSAL_LOG_INTERVAL: Duration = Duration::from_secs(60);

/// Starts empty (`Default`); one per [`AppState`](crate::server::AppState).
pub struct Runtime {
    /// Events taken from each pubkey, over all its connections.
    pub pubkey_rate: Mutex<PubkeyLimiter>,
    /// Taken for the handling of each group management event.
    pub group_turns: GroupTurns,
    /// The backend's nudges that went out in the last minute.
    pub nudges: PassedNudges,
    /// Turns true once, when the relay is stopping: every connection then
    /// says goodbye and ends.
    pub stopping: watch::Sender<bool>,
    refusal_logged_at: Mutex<Option<Instant>>,
}

impl Default for Runtime {
    fn default() -> Self {
        Self {
            pubkey_rate: Mutex::default(),
            group_turns: GroupTurns::default(),
            nudges: PassedNudges::default(),
            stopping: watch::Sender::new(false),
            refusal_logged_at: Mutex::default(),
        }
    }
}

impl Runtime {
    /// Is a refused connection worth a log line now?
    pub fn should_log_refusal(&self, now: Instant) -> bool {
        let mut last = self.refusal_logged_at.lock().unwrap_or_else(|e| e.into_inner());
        if last.is_some_and(|t| now.duration_since(t) < REFUSAL_LOG_INTERVAL) {
            return false;
        }
        *last = Some(now);
        true
    }
}
