use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::nostr::event::Event;
use crate::nostr::filter::{Filter, LiveFilter};

/// Maximum number of concurrent subscriptions per connection.
/// Sized to accommodate users in many spaces (one bg chat sub per joined space)
/// plus a handful of priority subs. Mirrored in the NIP-11 `max_subscriptions`
/// advertised by `server.rs`.
const MAX_SUBSCRIPTIONS: usize = 100;

/// Concurrent NIP-77 reconciliation sessions per connection, each with up to
/// `MAX_NEG_IDS` ids in memory.
pub const MAX_NEG_SESSIONS: usize = 4;

/// Memory the filters of one connection may take together
/// ([`LiveFilter::held_bytes`]): about 20,000 pubkeys or event ids. A frame
/// carries at most 1,950 of them, so ten of the largest REQs fit.
const MAX_FILTER_BYTES: usize = 2 << 20;

/// What one connection may hold for as long as it is open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Allowance {
    subscriptions: usize,
    filter_bytes: usize,
    neg_sessions: usize,
}

impl Allowance {
    pub const SIGNED_IN: Self = Self {
        subscriptions: MAX_SUBSCRIPTIONS,
        filter_bytes: MAX_FILTER_BYTES,
        neg_sessions: MAX_NEG_SESSIONS,
    };

    /// Half. Clients send their first REQs before they have answered the AUTH
    /// challenge, some of them with a whole follow list, so this has to hold
    /// more than a start-up needs.
    pub const ANONYMOUS: Self = Self {
        subscriptions: MAX_SUBSCRIPTIONS / 2,
        filter_bytes: MAX_FILTER_BYTES / 2,
        neg_sessions: MAX_NEG_SESSIONS / 2,
    };

    pub fn of(signed_in: bool) -> Self {
        if signed_in {
            Self::SIGNED_IN
        } else {
            Self::ANONYMOUS
        }
    }
}

/// The answer to a connection that holds all it may ([`Allowance`]) and is not
/// signed in, whichever limit it is: signing in raises them all. It does not
/// say "too many subscriptions", see [`SubscriptionManager::add_within`].
pub const SIGN_IN_TO_HOLD_MORE: &str = "auth-required: this connection holds all it may before it signs in";

/// An open subscription: its filters and the memory they take.
struct Held {
    filters: Vec<LiveFilter>,
    bytes: usize,
}

/// A NIP-77 reconciliation: the sealed ids its filter matched, and when the
/// client last went on with it.
struct NegSession {
    storage: negentropy::NegentropyStorageVector,
    used_at: Instant,
}

/// Manages subscriptions for a single WebSocket connection. Each subscription
/// holds one or more filters (NIP-01) — an event matches if it matches ANY.
/// Filters are kept as [`LiveFilter`]s (value lists sorted once) because
/// every broadcast event is matched against every subscription.
/// Also owns the connection's NIP-77 negentropy sessions (by NEG-OPEN id) so
/// the handler signature stays unchanged.
pub struct SubscriptionManager {
    subscriptions: HashMap<String, Held>,
    neg_sessions: HashMap<String, NegSession>,
}

impl Default for SubscriptionManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SubscriptionManager {
    pub fn new() -> Self {
        Self {
            subscriptions: HashMap::new(),
            neg_sessions: HashMap::new(),
        }
    }

    /// Register (or replace) a negentropy session's sealed storage.
    pub fn neg_open(
        &mut self,
        id: String,
        storage: negentropy::NegentropyStorageVector,
        allowance: Allowance,
    ) -> Result<(), &'static str> {
        if !self.neg_sessions.contains_key(&id) && self.neg_sessions.len() >= allowance.neg_sessions {
            return Err("too many negentropy sessions");
        }
        self.neg_sessions.insert(id, NegSession { storage, used_at: Instant::now() });
        Ok(())
    }

    /// The storage of a session the client goes on with.
    pub fn neg_use(&mut self, id: &str) -> Option<&negentropy::NegentropyStorageVector> {
        let session = self.neg_sessions.get_mut(id)?;
        session.used_at = Instant::now();
        Some(&session.storage)
    }

    pub fn neg_close(&mut self, id: &str) {
        self.neg_sessions.remove(id);
    }

    /// End the sessions nobody has gone on with for `idle`, and name them: a
    /// forgotten one would keep its place for as long as the connection lasts.
    pub fn neg_close_idle(&mut self, idle: Duration) -> Vec<String> {
        let ended: Vec<String> =
            self.neg_sessions.iter().filter(|(_, s)| s.used_at.elapsed() >= idle).map(|(id, _)| id.clone()).collect();
        for id in &ended {
            self.neg_sessions.remove(id);
        }
        ended
    }

    /// [`add_within`](Self::add_within) what a signed-in connection may hold.
    pub fn add(&mut self, id: String, filters: Vec<Filter>) -> Result<(), &'static str> {
        self.add_within(Allowance::SIGNED_IN, id, filters)
    }

    /// Register a subscription, or replace the one that has this id. One that
    /// is refused is not registered, and an earlier one under the id stays:
    /// the caller ends it when it tells the client that the id is closed.
    /// Clients take "too many subscriptions" for the number they may open and
    /// open no more than they had from then on, so only the count says it.
    pub fn add_within(
        &mut self,
        allowance: Allowance,
        id: String,
        filters: Vec<Filter>,
    ) -> Result<(), &'static str> {
        let filters: Vec<LiveFilter> = filters.into_iter().map(LiveFilter::new).collect();
        let bytes: usize = filters.iter().map(LiveFilter::held_bytes).sum();
        let others = || self.subscriptions.iter().filter(|(other, _)| **other != id);
        if others().count() >= allowance.subscriptions {
            return Err("too many subscriptions");
        }
        if others().map(|(_, held)| held.bytes).sum::<usize>() + bytes > allowance.filter_bytes {
            return Err("the filters of this connection take too much memory");
        }
        self.subscriptions.insert(id, Held { filters, bytes });
        Ok(())
    }

    pub fn remove(&mut self, id: &str) {
        self.subscriptions.remove(id);
    }

    /// Check which subscriptions match a given event (any filter matches).
    pub fn matching_subs(&self, event: &Event) -> Vec<String> {
        self.matching_subs_where(event, |_| true)
    }

    /// Like [`matching_subs`](Self::matching_subs), counting only the filters
    /// `eligible` admits — the firehose policy drops a subscription's
    /// firehose filters for an author outside the community while its
    /// targeted filters (by author, mention, thread…) still match.
    pub fn matching_subs_where(
        &self,
        event: &Event,
        eligible: impl Fn(&Filter) -> bool,
    ) -> Vec<String> {
        self.subscriptions
            .iter()
            .filter(|(_, held)| {
                held.filters
                    .iter()
                    .any(|f| eligible(f.filter()) && f.matches(event))
            })
            .map(|(id, _)| id.clone())
            .collect()
    }

    /// Every open subscription with its filters — cloned, so a caller can
    /// release the lock before running stored queries (lag resync).
    pub fn snapshot(&self) -> Vec<(String, Vec<Filter>)> {
        self.subscriptions
            .iter()
            .map(|(id, held)| {
                (
                    id.clone(),
                    held.filters.iter().map(|f| f.filter().clone()).collect(),
                )
            })
            .collect()
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.subscriptions.len()
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.subscriptions.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_filter() -> Vec<Filter> {
        vec![Filter::default()]
    }

    /// Cap behavior: accepts exactly MAX_SUBSCRIPTIONS subs.
    /// Regression guard for the original 20-sub bug that left users with many
    /// joined spaces unable to open new channel subscriptions.
    #[test]
    fn accepts_up_to_max_subscriptions() {
        let mut subs = SubscriptionManager::new();
        for i in 0..MAX_SUBSCRIPTIONS {
            assert!(
                subs.add(format!("sub_{i}"), empty_filter()).is_ok(),
                "sub {i} should be accepted (under cap)"
            );
        }
        assert_eq!(subs.len(), MAX_SUBSCRIPTIONS);
    }

    /// Cap behavior: the (MAX+1)th distinct sub is rejected with the
    /// well-known error string the client recognizes.
    #[test]
    fn rejects_overflow_with_too_many_subscriptions_error() {
        let mut subs = SubscriptionManager::new();
        for i in 0..MAX_SUBSCRIPTIONS {
            subs.add(format!("sub_{i}"), empty_filter()).unwrap();
        }
        let result = subs.add("sub_overflow".to_string(), empty_filter());
        assert_eq!(result, Err("too many subscriptions"));
        assert_eq!(subs.len(), MAX_SUBSCRIPTIONS);
    }

    /// Closing a sub frees a slot for a new one.
    #[test]
    fn close_frees_slot_for_new_subscription() {
        let mut subs = SubscriptionManager::new();
        for i in 0..MAX_SUBSCRIPTIONS {
            subs.add(format!("sub_{i}"), empty_filter()).unwrap();
        }
        // Cap hit
        assert!(subs.add("sub_extra".to_string(), empty_filter()).is_err());

        // Close one, retry
        subs.remove("sub_0");
        assert_eq!(subs.len(), MAX_SUBSCRIPTIONS - 1);
        assert!(subs.add("sub_extra".to_string(), empty_filter()).is_ok());
        assert_eq!(subs.len(), MAX_SUBSCRIPTIONS);
    }

    /// `n` filters that name `values` authors each.
    fn author_filters(n: usize, values: usize) -> Vec<Filter> {
        let authors: Vec<String> = (0..values).map(|i| format!("{i:064x}")).collect();
        vec![Filter { authors, ..Default::default() }; n]
    }

    /// The filters of a connection have one budget, whichever subscriptions
    /// they are in.
    #[test]
    fn long_filters_are_bounded_together() {
        // The largest list a frame carries, about 200 KB held.
        let mut subs = SubscriptionManager::new();
        let fits = (0..MAX_SUBSCRIPTIONS)
            .take_while(|i| subs.add(format!("sub_{i}"), author_filters(1, 1_950)).is_ok())
            .count();
        assert!((10..=11).contains(&fits), "{fits} of the largest REQs fit");
        assert_eq!(
            subs.add("one_more".to_string(), author_filters(1, 1_950)),
            Err("the filters of this connection take too much memory"),
        );
        assert_eq!(subs.len(), fits, "the refused one is not held");

        // Short filters still fit, and a closed subscription gives its room back.
        subs.add("short".to_string(), empty_filter()).unwrap();
        subs.remove("sub_0");
        subs.add("one_more".to_string(), author_filters(1, 1_950)).unwrap();

        // The same id again replaces its filters instead of adding to them.
        subs.add("one_more".to_string(), author_filters(1, 1_950)).unwrap();
        subs.add("one_more".to_string(), empty_filter()).unwrap();
        subs.add("another".to_string(), author_filters(1, 1_950)).unwrap();
    }

    /// A client that reads "too many subscriptions" opens fewer from then on.
    /// That helps when the count has run out and in no other case.
    #[test]
    fn only_a_full_count_says_too_many_subscriptions() {
        let mut subs = SubscriptionManager::new();
        let long = subs.add("long".to_string(), author_filters(16, 2_000)).unwrap_err();
        assert!(subs.is_empty());
        for other in [long, SIGN_IN_TO_HOLD_MORE] {
            assert!(!other.contains("too many subscriptions"), "{other}");
        }
    }

    /// Before it has signed in a connection may hold half.
    #[test]
    fn a_connection_that_is_not_signed_in_may_hold_half() {
        let mut subs = SubscriptionManager::new();
        for i in 0..MAX_SUBSCRIPTIONS / 2 {
            subs.add_within(Allowance::of(false), format!("sub_{i}"), empty_filter()).unwrap();
        }
        assert!(subs.add_within(Allowance::of(false), "next".to_string(), empty_filter()).is_err());
        subs.add_within(Allowance::of(true), "next".to_string(), empty_filter()).unwrap();

        // A long follow list, four times over, is within it.
        let mut subs = SubscriptionManager::new();
        for i in 0..4 {
            subs.add_within(Allowance::of(false), format!("feed_{i}"), author_filters(1, 1_950)).unwrap();
        }
        let half = (4..20)
            .take_while(|i| subs.add_within(Allowance::of(false), format!("feed_{i}"), author_filters(1, 1_950)).is_ok())
            .count();
        assert!(half <= 1, "{half} more fit");
        subs.add_within(Allowance::of(true), "next".to_string(), author_filters(1, 1_950)).unwrap();
    }

    #[test]
    fn reconciliations_are_bounded_too() {
        let mut subs = SubscriptionManager::new();
        let storage = negentropy::NegentropyStorageVector::new;
        for i in 0..MAX_NEG_SESSIONS / 2 {
            subs.neg_open(format!("neg_{i}"), storage(), Allowance::of(false)).unwrap();
        }
        assert!(subs.neg_open("more".to_string(), storage(), Allowance::of(false)).is_err());
        subs.neg_open("neg_0".to_string(), storage(), Allowance::of(false)).expect("the same id again");
        for i in MAX_NEG_SESSIONS / 2..MAX_NEG_SESSIONS {
            subs.neg_open(format!("neg_{i}"), storage(), Allowance::of(true)).unwrap();
        }
        assert!(subs.neg_open("more".to_string(), storage(), Allowance::of(true)).is_err());
    }

    /// A reconciliation nobody goes on with gives its place back.
    #[test]
    fn an_idle_reconciliation_ends() {
        let mut subs = SubscriptionManager::new();
        let storage = negentropy::NegentropyStorageVector::new;
        let idle = Duration::from_millis(200);
        subs.neg_open("forgotten".to_string(), storage(), Allowance::SIGNED_IN).unwrap();
        subs.neg_open("in_use".to_string(), storage(), Allowance::SIGNED_IN).unwrap();
        assert!(subs.neg_close_idle(Duration::from_secs(60)).is_empty());
        std::thread::sleep(idle);
        assert!(subs.neg_use("in_use").is_some());
        assert_eq!(subs.neg_close_idle(idle), ["forgotten"]);
        assert!(subs.neg_use("forgotten").is_none());
        assert!(subs.neg_use("in_use").is_some());
    }

    // #19 — a single subscription with MULTIPLE filters matches an event that
    // satisfies ANY of them.
    #[test]
    fn multi_filter_subscription_matches_any() {
        use crate::nostr::event::Event;
        let mut subs = SubscriptionManager::new();
        let f1 = Filter { kinds: vec![1], ..Default::default() };
        let f2 = Filter { kinds: vec![9], ..Default::default() };
        subs.add("s".to_string(), vec![f1, f2]).unwrap();

        let mk = |kind: i32| Event {
            id: format!("e{kind}"), pubkey: "a".into(), created_at: 1, kind,
            tags: vec![], content: "".into(), sig: "s".into(),
        };
        assert_eq!(subs.matching_subs(&mk(1)), vec!["s"]); // matches f1
        assert_eq!(subs.matching_subs(&mk(9)), vec!["s"]); // matches f2
        assert!(subs.matching_subs(&mk(7)).is_empty()); // matches neither
    }

    /// `matching_subs_where` counts only eligible filters: a subscription whose
    /// only matching filter is ruled out is not matched, one with another
    /// matching filter still is.
    #[test]
    fn matching_subs_where_ignores_ineligible_filters() {
        use crate::nostr::event::Event;
        let mut subs = SubscriptionManager::new();
        let fire = Filter { kinds: vec![1], ..Default::default() };
        let by_author = Filter { authors: vec!["a".into()], ..Default::default() };
        subs.add("fire".to_string(), vec![fire.clone()]).unwrap();
        subs.add("mixed".to_string(), vec![fire, by_author.clone()]).unwrap();
        subs.add("author".to_string(), vec![by_author]).unwrap();
        let ev = Event {
            id: "e".into(), pubkey: "a".into(), created_at: 1, kind: 1,
            tags: vec![], content: "".into(), sig: "s".into(),
        };
        let mut all = subs.matching_subs(&ev);
        all.sort();
        assert_eq!(all, vec!["author", "fire", "mixed"]);
        let mut targeted = subs.matching_subs_where(&ev, |f| f.kinds.is_empty());
        targeted.sort();
        assert_eq!(targeted, vec!["author", "mixed"]);
        assert!(subs.matching_subs_where(&ev, |_| false).is_empty());
    }

    /// Re-adding an existing sub_id is an upsert (replaces the filter)
    /// and does NOT count against the cap. Critical because clients re-send
    /// the same sub_id on reconnect via resubscribe().
    #[test]
    fn reusing_sub_id_does_not_consume_cap_slot() {
        let mut subs = SubscriptionManager::new();
        for i in 0..MAX_SUBSCRIPTIONS {
            subs.add(format!("sub_{i}"), empty_filter()).unwrap();
        }
        // Re-add an existing id with a different filter — must succeed even at cap
        let updated = Filter { kinds: vec![9], ..Default::default() };
        assert!(subs.add("sub_0".to_string(), vec![updated]).is_ok());
        assert_eq!(subs.len(), MAX_SUBSCRIPTIONS);
    }
}
