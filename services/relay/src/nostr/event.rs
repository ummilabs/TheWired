use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Event {
    pub id: String,
    pub pubkey: String,
    pub created_at: i64,
    pub kind: i32,
    pub tags: Vec<Vec<String>>,
    pub content: String,
    pub sig: String,
}

impl Event {
    /// Get the first value of a tag by name
    pub fn get_tag_value(&self, name: &str) -> Option<String> {
        self.tags
            .iter()
            .find(|t| t.first().map(|s| s.as_str()) == Some(name))
            .and_then(|t| t.get(1).cloned())
    }

    /// Every value (`tag[1]`) of the tags named `name`, in event order. An
    /// event may carry several `h` tags (multi-space music); this returns all
    /// of them where `get_tag_value` returns only the first.
    pub fn get_tag_values(&self, name: &str) -> Vec<String> {
        self.tags
            .iter()
            .filter(|t| t.first().map(String::as_str) == Some(name))
            .filter_map(|t| t.get(1).cloned())
            .collect()
    }

    /// NIP-01 ephemeral kinds (20000–29999): relayed to live subscribers but
    /// never persisted — a REQ cannot return them. The backend's kind-20900
    /// space-config nudge lives here on purpose.
    pub fn is_ephemeral(&self) -> bool {
        is_ephemeral_kind(self.kind)
    }

    /// Compute the canonical serialization for hashing (NIP-01)
    pub fn serialize_for_id(&self) -> String {
        let tags_value = serde_json::to_value(&self.tags).unwrap_or_default();
        serde_json::to_string(&serde_json::json!([
            0,
            &self.pubkey,
            self.created_at,
            self.kind,
            tags_value,
            &self.content
        ]))
        .unwrap_or_default()
    }
}

/// NIP-01 ephemeral kind range: `20000 <= kind < 30000`.
pub fn is_ephemeral_kind(kind: i32) -> bool {
    (20000..30000).contains(&kind)
}

/// NIP-01 replaceable kinds: one event per key and kind.
pub fn is_replaceable_kind(kind: i32) -> bool {
    kind == 0 || kind == 3 || (10000..20000).contains(&kind)
}

/// NIP-01 addressable kinds: one event per key, kind and `d` tag.
pub fn is_addressable_kind(kind: i32) -> bool {
    (30000..40000).contains(&kind)
}

/// Kinds only the relay itself signs: NIP-29 group state (39000–39009). The
/// relay writes these directly and never accepts one a client publishes.
pub fn is_relay_generated_kind(kind: i32) -> bool {
    (39000..=39009).contains(&kind)
}

/// The backend's "this space's settings changed" nudge (`["d", spaceId]`,
/// ephemeral). Accepted from the ingest keys only, and told to the space's
/// members only (`connection.rs`).
pub const KIND_SPACE_CONFIG_CHANGED: i32 = 20900;

/// How far into the future an event's `created_at` may lie (seconds). Covers
/// honest clock skew; a timestamp beyond it would sit at the top of every
/// newest-first feed and win every replaceable-event race forever (audit
/// 2026-10). Same bound strfry uses (`rejectEventsNewerThanSeconds`).
pub const MAX_FUTURE_CREATED_AT_SECS: i64 = 15 * 60;

/// Is `created_at` within bounds: not negative, not more than
/// [`MAX_FUTURE_CREATED_AT_SECS`] past `now`? No lower bound besides zero —
/// old events are legitimately re-broadcast.
pub fn created_at_in_bounds(created_at: i64, now: i64) -> bool {
    created_at >= 0 && created_at <= now.saturating_add(MAX_FUTURE_CREATED_AT_SECS)
}

/// NIP-11 `limitation.max_content_length`: the most characters (Unicode
/// scalar values) a published event's `content` may hold.
pub const MAX_CONTENT_LENGTH: usize = 102_400;

/// NIP-11 `limitation.max_event_tags`: the most tags a published event may
/// carry. Group state the relay signs itself (39000–39002; a member list can
/// be long) is written directly, never published over EVENT, so it is not
/// held to this.
pub const MAX_EVENT_TAGS: usize = 2_500;

/// The `invalid:` reason for a published event over one of the size limits
/// the relay advertises in NIP-11, or `None` when it is within both.
pub fn size_limit_violation(event: &Event) -> Option<String> {
    if event.tags.len() > MAX_EVENT_TAGS {
        return Some(format!("invalid: too many tags (max {MAX_EVENT_TAGS})"));
    }
    // A string of at most N bytes has at most N characters: count only when
    // the byte length could be over.
    if event.content.len() > MAX_CONTENT_LENGTH
        && event.content.chars().count() > MAX_CONTENT_LENGTH
    {
        return Some(format!(
            "invalid: content too long (max {MAX_CONTENT_LENGTH} characters)"
        ));
    }
    None
}

/// Kinds whose `p` tags notify the people they name: notes, reposts,
/// reactions, chat, threads, picture and video posts, polls, comments, live
/// chat. A cap on `p` tags applies to these only. Everything else may name as
/// many people as it needs: a kind-3 follow list, the 10000/30000 lists, a
/// gift wrap (the wrap gate has its own cap), NIP-29 management, and any kind
/// this relay does not know.
pub fn p_tags_capped(kind: i32) -> bool {
    matches!(kind, 1 | 6 | 7 | 9 | 11 | 16 | 20 | 21 | 22 | 1068 | 1111 | 1311)
}

/// The `invalid:` reason for an event of a capped kind with more than `max`
/// `p` tags, or `None`. A zero `max` never refuses.
pub fn p_tag_violation(event: &Event, max: usize) -> Option<String> {
    if max == 0 || !p_tags_capped(event.kind) {
        return None;
    }
    let p_tags = event.tags.iter().filter(|t| t.first().is_some_and(|n| n == "p")).count();
    (p_tags > max).then(|| format!("invalid: too many p tags (max {max})"))
}

/// The `invalid:` reason for an event with an `e` tag that names no event or a
/// `p` tag that names no key: 64 lowercase hex characters each, as NIP-01
/// spells them. Relays running strfry refuse such an event too. Replaceable and
/// addressable events are left alone: they are a person's own lists, and one
/// odd entry from another app must not keep them from saving the list again.
pub fn hex_tag_violation(event: &Event) -> Option<String> {
    if is_replaceable_kind(event.kind) || is_addressable_kind(event.kind) {
        return None;
    }
    let malformed = event.tags.iter().find(|t| {
        matches!(t.first().map(String::as_str), Some("e" | "p"))
            && !t.get(1).is_some_and(|v| super::verify::is_lower_hex(v, 64))
    })?;
    Some(format!("invalid: {} tag is not 64 lowercase hex characters", malformed[0]))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_event() -> Event {
        Event {
            id: "abc123".to_string(),
            pubkey: "pubkey123".to_string(),
            created_at: 1000000,
            kind: 1,
            tags: vec![
                vec!["h".to_string(), "group1".to_string()],
                vec!["p".to_string(), "target_pk".to_string()],
            ],
            content: "hello world".to_string(),
            sig: "sig123".to_string(),
        }
    }

    #[test]
    fn test_get_tag_value_found() {
        let event = make_event();
        assert_eq!(event.get_tag_value("h"), Some("group1".to_string()));
        assert_eq!(event.get_tag_value("p"), Some("target_pk".to_string()));
    }

    #[test]
    fn test_get_tag_value_missing() {
        let event = make_event();
        assert_eq!(event.get_tag_value("e"), None);
        assert_eq!(event.get_tag_value("d"), None);
    }

    #[test]
    fn test_get_tag_value_empty_tags() {
        let event = Event {
            tags: vec![],
            ..make_event()
        };
        assert_eq!(event.get_tag_value("h"), None);
    }

    #[test]
    fn test_get_tag_values_multiple_in_order() {
        let event = Event {
            tags: vec![
                vec!["h".to_string(), "space_a".to_string()],
                vec!["p".to_string(), "pk".to_string()],
                vec!["h".to_string(), "space_b".to_string()],
                vec!["h".to_string()], // malformed: no value, skipped
            ],
            ..make_event()
        };
        assert_eq!(
            event.get_tag_values("h"),
            vec!["space_a".to_string(), "space_b".to_string()]
        );
        // First value agrees with get_tag_value.
        assert_eq!(event.get_tag_values("h").first().cloned(), event.get_tag_value("h"));
    }

    #[test]
    fn test_get_tag_values_missing_is_empty() {
        let event = make_event();
        assert!(event.get_tag_values("e").is_empty());
        let empty = Event { tags: vec![], ..make_event() };
        assert!(empty.get_tag_values("h").is_empty());
    }

    #[test]
    fn test_serialize_for_id_format() {
        let event = Event {
            id: "test".to_string(),
            pubkey: "pk".to_string(),
            created_at: 12345,
            kind: 1,
            tags: vec![vec!["p".to_string(), "abc".to_string()]],
            content: "hello".to_string(),
            sig: "sig".to_string(),
        };
        let serialized = event.serialize_for_id();
        // NIP-01: [0, pubkey, created_at, kind, tags, content]
        let parsed: serde_json::Value = serde_json::from_str(&serialized).unwrap();
        let arr = parsed.as_array().unwrap();
        assert_eq!(arr[0], 0);
        assert_eq!(arr[1], "pk");
        assert_eq!(arr[2], 12345);
        assert_eq!(arr[3], 1);
        assert_eq!(arr[4], serde_json::json!([["p", "abc"]]));
        assert_eq!(arr[5], "hello");
    }

    #[test]
    fn test_serialize_for_id_empty_tags() {
        let event = Event {
            tags: vec![],
            ..make_event()
        };
        let serialized = event.serialize_for_id();
        let parsed: serde_json::Value = serde_json::from_str(&serialized).unwrap();
        assert_eq!(parsed[4], serde_json::json!([]));
    }

    #[test]
    fn test_serialize_for_id_unicode_content() {
        let event = Event {
            content: "hello 🌍 世界".to_string(),
            ..make_event()
        };
        let serialized = event.serialize_for_id();
        let parsed: serde_json::Value = serde_json::from_str(&serialized).unwrap();
        assert_eq!(parsed[5], "hello 🌍 世界");
    }

    #[test]
    fn created_at_bounds() {
        let now = 1_700_000_000;
        assert!(created_at_in_bounds(now, now));
        assert!(created_at_in_bounds(now - 10 * 365 * 86400, now), "old events are fine");
        assert!(created_at_in_bounds(0, now));
        assert!(created_at_in_bounds(now + MAX_FUTURE_CREATED_AT_SECS, now), "at the bound");
        assert!(!created_at_in_bounds(now + MAX_FUTURE_CREATED_AT_SECS + 1, now));
        assert!(!created_at_in_bounds(now + 86400, now));
        assert!(!created_at_in_bounds(-1, now));
        assert!(!created_at_in_bounds(i64::MAX, now), "no overflow");
    }

    #[test]
    fn size_limits_match_what_nip11_advertises() {
        let with = |tags: usize, content: String| Event {
            tags: vec![vec!["t".to_string(), "x".to_string()]; tags],
            content,
            ..make_event()
        };
        assert_eq!(
            size_limit_violation(&with(MAX_EVENT_TAGS, String::new())),
            None
        );
        assert_eq!(
            size_limit_violation(&with(MAX_EVENT_TAGS + 1, String::new())).as_deref(),
            Some("invalid: too many tags (max 2500)")
        );
        let ascii = |n: usize| "a".repeat(n);
        assert_eq!(
            size_limit_violation(&with(0, ascii(MAX_CONTENT_LENGTH))),
            None
        );
        assert_eq!(
            size_limit_violation(&with(0, ascii(MAX_CONTENT_LENGTH + 1))).as_deref(),
            Some("invalid: content too long (max 102400 characters)")
        );
        // Characters, not bytes: two-byte characters up to the limit are fine.
        let wide = |n: usize| "é".repeat(n);
        assert_eq!(
            size_limit_violation(&with(0, wide(MAX_CONTENT_LENGTH))),
            None
        );
        assert!(size_limit_violation(&with(0, wide(MAX_CONTENT_LENGTH + 1))).is_some());
    }

    #[test]
    fn p_tag_cap_covers_notes_and_spares_lists_wraps_and_groups() {
        let naming = |kind: i32, people: usize| Event {
            kind,
            tags: vec![vec!["p".to_string(), "a".repeat(64)]; people],
            ..make_event()
        };
        for kind in [1, 6, 7, 9, 16, 1111] {
            assert_eq!(p_tag_violation(&naming(kind, 100), 100), None, "kind {kind} at the cap");
            assert_eq!(
                p_tag_violation(&naming(kind, 101), 100).as_deref(),
                Some("invalid: too many p tags (max 100)"),
                "kind {kind}"
            );
            assert_eq!(p_tag_violation(&naming(kind, 2000), 0), None, "0 turns it off");
        }
        for kind in [3, 1059, 1984, 4291, 9000, 9001, 10000, 30000, 39002, 30078, 31683] {
            assert_eq!(p_tag_violation(&naming(kind, 2000), 100), None, "kind {kind}");
        }
        // Other tags do not count.
        let mut quoting = naming(1, 100);
        quoting.tags.push(vec!["e".into(), "b".repeat(64)]);
        assert_eq!(p_tag_violation(&quoting, 100), None);
    }

    #[test]
    fn e_and_p_tags_name_an_event_and_a_key() {
        let with = |kind: i32, name: &str, value: Option<&str>| Event {
            kind,
            tags: vec![std::iter::once(name).chain(value).map(String::from).collect()],
            ..make_event()
        };
        let good = "ab".repeat(32);
        for kind in [1, 5, 6, 7, 9, 1018, 1059, 1111, 9000, 9001, 9005, 9735, 20016] {
            for name in ["e", "p"] {
                assert_eq!(hex_tag_violation(&with(kind, name, Some(&good))), None);
                for bad in [Some("npub1xyz"), Some(""), Some(good.to_uppercase().as_str()), Some(&good[1..]), None] {
                    assert_eq!(
                        hex_tag_violation(&with(kind, name, bad)),
                        Some(format!("invalid: {name} tag is not 64 lowercase hex characters")),
                        "kind {kind} {bad:?}"
                    );
                }
            }
            for (name, value) in [("a", "1:x:y"), ("q", "note1xyz"), ("h", "general"), ("E", "root"), ("emoji", "e")] {
                assert_eq!(hex_tag_violation(&with(kind, name, Some(value))), None, "{name} is free");
            }
        }
        // Every tag counts, not only the first of its name.
        let mut second = with(1, "p", Some(&good));
        second.tags.push(vec!["p".into(), "somebody".into()]);
        assert!(hex_tag_violation(&second).is_some());
        // A person's own lists.
        for kind in [0, 3, 10000, 10003, 19999, 30000, 30078, 39999] {
            for name in ["e", "p"] {
                assert_eq!(hex_tag_violation(&with(kind, name, Some("npub1xyz"))), None, "kind {kind}");
            }
        }
    }

    #[test]
    fn ephemeral_kind_range_is_20000_to_29999() {
        assert!(is_ephemeral_kind(20000));
        assert!(is_ephemeral_kind(KIND_SPACE_CONFIG_CHANGED));
        assert!(is_ephemeral_kind(29999));
        assert!(!is_ephemeral_kind(19999)); // replaceable range ends here
        assert!(!is_ephemeral_kind(30000)); // addressable range starts here
        assert!(!is_ephemeral_kind(1));
        assert!(!is_ephemeral_kind(1059));
    }

    #[test]
    fn relay_generated_kind_range_is_39000_to_39009() {
        assert!(is_relay_generated_kind(39000)); // group metadata
        assert!(is_relay_generated_kind(39001)); // admins
        assert!(is_relay_generated_kind(39002)); // members
        assert!(is_relay_generated_kind(39009));
        assert!(!is_relay_generated_kind(38999));
        assert!(!is_relay_generated_kind(39010));
        assert!(!is_relay_generated_kind(9007)); // a client's create-group
        assert!(!is_relay_generated_kind(30000));
    }
}
