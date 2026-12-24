//! Per-pubkey budget for published events.
//!
//! The per-connection limiter (`connection::RateLimiter`) counts frames, so a
//! key that opens many sockets multiplies its allowance. This one counts the
//! events the relay actually took from a key, over all its connections.
//!
//! An event is public and anyone can send it again, so what counts matters as
//! much as how many. Only events that were stored for the first time (or, for
//! ephemeral kinds, relayed) are charged: re-sending someone's notes costs
//! them nothing. Copying a person's old notes here from another relay does
//! store them, so events are charged to a [`Lane`] by age, and a backfill never
//! uses up what the person needs to post now.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::nostr::event::Event;
use crate::nostr::wrap_gate::KIND_GIFT_WRAP;

/// The answer to an event over its key's budget. Clients re-send on the
/// `rate-limited:` prefix, with backoff.
pub const PUBKEY_RATE_LIMITED: &str = "rate-limited: too many events from this pubkey";

/// An event older than this (seconds) is charged as backfill.
const BACKFILL_AGE_SECS: i64 = 15 * 60;

/// Entries kept before the first prune.
const MIN_PRUNE_AT: usize = 1024;

/// Each lane has the full budget of its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Lane {
    Live,
    Backfill,
    /// Ephemeral events are not stored, so a replay cannot be told from the
    /// original; it can only use up this lane.
    Ephemeral,
}

/// The lane `event` is charged to, or `None` when it is not limited by key: a
/// gift wrap is signed by a key used once.
pub fn lane_of(event: &Event, now: i64) -> Option<Lane> {
    if event.kind == KIND_GIFT_WRAP {
        None
    } else if event.is_ephemeral() {
        Some(Lane::Ephemeral)
    } else if event.created_at < now - BACKFILL_AGE_SECS {
        Some(Lane::Backfill)
    } else {
        Some(Lane::Live)
    }
}

/// Fixed-window counters per `(pubkey, lane)`.
#[derive(Debug, Default)]
pub struct PubkeyLimiter {
    windows: HashMap<(String, Lane), (Instant, u32)>,
    prune_at: usize,
}

impl PubkeyLimiter {
    /// Is there room for one more event? A zero `max` never limits.
    pub fn allows(&self, pubkey: &str, lane: Lane, max: u32, window: Duration, now: Instant) -> bool {
        if max == 0 {
            return true;
        }
        match self.windows.get(&(pubkey.to_string(), lane)) {
            Some((start, count)) if now.duration_since(*start) < window => *count < max,
            _ => true,
        }
    }

    /// Count one accepted event.
    pub fn charge(&mut self, pubkey: &str, lane: Lane, max: u32, window: Duration, now: Instant) {
        if max == 0 {
            return;
        }
        // Prune when the map has doubled since the last prune: constant cost
        // per event on average, and never more than twice the live keys.
        if self.windows.len() >= self.prune_at.max(MIN_PRUNE_AT) {
            self.windows.retain(|_, (start, _)| now.duration_since(*start) < window);
            self.prune_at = self.windows.len() * 2;
        }
        let entry = self.windows.entry((pubkey.to_string(), lane)).or_insert((now, 0));
        if now.duration_since(entry.0) >= window {
            *entry = (now, 0);
        }
        entry.1 = entry.1.saturating_add(1);
    }

    pub fn tracked(&self) -> usize {
        self.windows.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: Duration = Duration::from_secs(60);

    fn event(kind: i32, created_at: i64) -> Event {
        Event {
            id: String::new(),
            pubkey: "pk".into(),
            created_at,
            kind,
            tags: vec![],
            content: String::new(),
            sig: String::new(),
        }
    }

    #[test]
    fn budget_fills_per_key_and_reopens_after_the_window() {
        let mut l = PubkeyLimiter::default();
        let t0 = Instant::now();
        for _ in 0..3 {
            assert!(l.allows("a", Lane::Live, 3, W, t0));
            l.charge("a", Lane::Live, 3, W, t0);
        }
        assert!(!l.allows("a", Lane::Live, 3, W, t0 + Duration::from_secs(59)));
        assert!(l.allows("b", Lane::Live, 3, W, t0), "another key is unaffected");
        assert!(l.allows("a", Lane::Live, 3, W, t0 + W), "the window is over");
        l.charge("a", Lane::Live, 3, W, t0 + W);
        assert!(l.allows("a", Lane::Live, 3, W, t0 + W), "counting restarted");
    }

    #[test]
    fn lanes_do_not_share_a_budget() {
        let mut l = PubkeyLimiter::default();
        let t0 = Instant::now();
        l.charge("a", Lane::Backfill, 1, W, t0);
        l.charge("a", Lane::Ephemeral, 1, W, t0);
        assert!(!l.allows("a", Lane::Backfill, 1, W, t0));
        assert!(!l.allows("a", Lane::Ephemeral, 1, W, t0));
        assert!(l.allows("a", Lane::Live, 1, W, t0));
    }

    #[test]
    fn events_are_charged_by_kind_and_age() {
        let now = 1_700_000_000;
        assert_eq!(lane_of(&event(1, now), now), Some(Lane::Live));
        assert_eq!(lane_of(&event(1, now - BACKFILL_AGE_SECS), now), Some(Lane::Live));
        assert_eq!(lane_of(&event(1, now - BACKFILL_AGE_SECS - 1), now), Some(Lane::Backfill));
        assert_eq!(lane_of(&event(20_001, now), now), Some(Lane::Ephemeral));
        assert_eq!(lane_of(&event(1059, now), now), None);
    }

    #[test]
    fn zero_never_limits_and_keeps_nothing() {
        let mut l = PubkeyLimiter::default();
        let t0 = Instant::now();
        for _ in 0..100 {
            l.charge("a", Lane::Live, 0, W, t0);
            assert!(l.allows("a", Lane::Live, 0, W, t0));
        }
        assert_eq!(l.tracked(), 0);
    }

    /// One-off keys do not pile up.
    #[test]
    fn expired_keys_are_dropped() {
        let mut l = PubkeyLimiter::default();
        let t0 = Instant::now();
        for i in 0..MIN_PRUNE_AT {
            l.charge(&format!("k{i}"), Lane::Live, 10, W, t0);
        }
        assert_eq!(l.tracked(), MIN_PRUNE_AT);
        l.charge("late", Lane::Live, 10, W, t0 + W);
        assert_eq!(l.tracked(), 1);
    }
}
