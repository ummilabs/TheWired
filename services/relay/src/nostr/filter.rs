use serde::Deserialize;
use std::collections::BTreeMap;

/// Most values one filter list may hold: `ids`, `authors`, `kinds` and each
/// `#x` tag filter. A REQ with a longer list is refused (`CLOSED` with an
/// `invalid:` reason), which bounds what a subscription keeps in memory and
/// what matching it costs. Clients split longer author lists across filters.
/// 2,000 is above what a frame can carry as 64-hex values (about 1,950 in the
/// 128 KiB message cap), so it only bounds lists of short values (`kinds`,
/// `#t`, ...) and never refuses a hex list an existing client could send.
pub const MAX_FILTER_VALUES: usize = 2000;

#[derive(Debug, Default, Clone)]
pub struct Filter {
    pub ids: Vec<String>,
    pub authors: Vec<String>,
    pub kinds: Vec<i32>,
    pub since: Option<i64>,
    pub until: Option<i64>,
    pub limit: Option<i64>,
    pub search: Option<String>,
    pub h_tags: Vec<String>,
    pub p_tags: Vec<String>,
    pub e_tags: Vec<String>,
    pub d_tags: Vec<String>,
    /// Any other single-letter `#x` tag filter (NIP-01) → its allowed values.
    /// Previously dropped, returning over-broad results (#69).
    pub generic_tags: Vec<(String, Vec<String>)>,
    /// Relay-internal, never read from the wire: only rows the relay first
    /// stored at or after this unix time. The lag resync uses it to re-run a
    /// subscription over exactly the window the connection missed, by server
    /// receipt time — which a NIP-59 backdated `created_at` cannot escape.
    pub first_seen_since: Option<i64>,
}

/// Intermediate shape for deserialization: the known fields are named, everything
/// else falls into `extra`, from which we pluck single-letter `#x` tag filters.
#[derive(Deserialize)]
struct RawFilter {
    #[serde(default)]
    ids: Vec<String>,
    #[serde(default)]
    authors: Vec<String>,
    #[serde(default)]
    kinds: Vec<i32>,
    since: Option<i64>,
    until: Option<i64>,
    limit: Option<i64>,
    search: Option<String>,
    #[serde(rename = "#h", default)]
    h_tags: Vec<String>,
    #[serde(rename = "#p", default)]
    p_tags: Vec<String>,
    #[serde(rename = "#e", default)]
    e_tags: Vec<String>,
    #[serde(rename = "#d", default)]
    d_tags: Vec<String>,
    #[serde(flatten)]
    extra: BTreeMap<String, serde_json::Value>,
}

impl<'de> Deserialize<'de> for Filter {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = RawFilter::deserialize(deserializer)?;
        let mut generic_tags = Vec::new();
        for (key, value) in raw.extra {
            // NIP-01: a single-letter `#x` key is a tag filter. The named fields
            // above already captured #h/#p/#e/#d; ignore any other key shape.
            if let Some(letter) = key.strip_prefix('#') {
                if letter.len() == 1
                    && letter.as_bytes()[0].is_ascii_alphabetic()
                    && !matches!(letter, "h" | "p" | "e" | "d")
                {
                    if let Ok(values) = serde_json::from_value::<Vec<String>>(value) {
                        if !values.is_empty() {
                            generic_tags.push((letter.to_string(), values));
                        }
                    }
                }
            }
        }
        // Hex-valued fields are compared as strings against stored lowercase
        // values; normalize the client's spelling (security audit 2026-10).
        Ok(Filter {
            ids: lowercase_all(raw.ids),
            authors: lowercase_all(raw.authors),
            kinds: raw.kinds,
            since: raw.since,
            until: raw.until,
            limit: raw.limit,
            search: raw.search,
            h_tags: raw.h_tags,
            p_tags: lowercase_all(raw.p_tags),
            e_tags: lowercase_all(raw.e_tags),
            d_tags: raw.d_tags,
            generic_tags,
            first_seen_since: None,
        })
    }
}

fn lowercase_all(values: Vec<String>) -> Vec<String> {
    values
        .into_iter()
        .map(|v| if v.bytes().any(|b| b.is_ascii_uppercase()) { v.to_ascii_lowercase() } else { v })
        .collect()
}

impl Filter {
    /// The first value list longer than [`MAX_FILTER_VALUES`], named as on the
    /// wire (`ids`, `authors`, `kinds`, `#p`, …), or `None` when all fit.
    pub fn oversized_list(&self) -> Option<String> {
        let named = [
            ("ids", self.ids.len()),
            ("authors", self.authors.len()),
            ("kinds", self.kinds.len()),
            ("#h", self.h_tags.len()),
            ("#p", self.p_tags.len()),
            ("#e", self.e_tags.len()),
            ("#d", self.d_tags.len()),
        ];
        if let Some((name, _)) = named.iter().find(|(_, len)| *len > MAX_FILTER_VALUES) {
            return Some(name.to_string());
        }
        self.generic_tags
            .iter()
            .find(|(_, values)| values.len() > MAX_FILTER_VALUES)
            .map(|(name, _)| format!("#{name}"))
    }

    /// Check if an event matches this filter. Scans each value list; a live
    /// subscription holds a [`LiveFilter`] instead, which matches the same
    /// way over sorted lists.
    pub fn matches(&self, event: &super::event::Event) -> bool {
        self.matches_with(event, Lookup::Scan)
    }

    /// A NIP-50 search takes no live event. Its answer is a ranking of what
    /// the full-text index holds, which has nothing to say about one event on
    /// its way.
    fn matches_with(&self, event: &super::event::Event, lookup: Lookup) -> bool {
        if self.search.is_some() {
            return false;
        }
        if !self.ids.is_empty() && !lookup.has(&self.ids, &event.id) {
            return false;
        }
        if !self.authors.is_empty() && !lookup.has(&self.authors, &event.pubkey) {
            return false;
        }
        if !self.kinds.is_empty() && !lookup.has(&self.kinds, &event.kind) {
            return false;
        }
        if let Some(since) = self.since {
            // NIP-59 ("Timestamps") backdates a gift wrap's `created_at` by up
            // to two days, so a wrap published *now* can sit below a live
            // subscription's `since` — clients set it near "now" on reconnect.
            // Live matching therefore ignores `since` for kind 1059; a wrap's
            // recipient `#p` is what scopes it. Stored queries are unchanged:
            // there the client asked for a window and the wrap's own
            // timestamp is the only one the relay has.
            if event.kind != super::wrap_gate::KIND_GIFT_WRAP && event.created_at < since {
                return false;
            }
        }
        if let Some(until) = self.until {
            if event.created_at > until {
                return false;
            }
        }
        // Check h-tag filter
        if !self.h_tags.is_empty() && !event_has_matching_tag(event, "h", &self.h_tags, lookup) {
            return false;
        }
        // Check p-tag filter (critical for gift wraps / DMs)
        if !self.p_tags.is_empty() && !event_has_matching_tag(event, "p", &self.p_tags, lookup) {
            return false;
        }
        // Check e-tag filter
        if !self.e_tags.is_empty() && !event_has_matching_tag(event, "e", &self.e_tags, lookup) {
            return false;
        }
        // Check d-tag filter
        if !self.d_tags.is_empty() && !event_has_matching_tag(event, "d", &self.d_tags, lookup) {
            return false;
        }
        // Check any generic single-letter tag filters (#69).
        for (name, values) in &self.generic_tags {
            if !event_has_matching_tag(event, name, values, lookup) {
                return false;
            }
        }
        true
    }
}

/// Does any tag of the given name in the event have a value in the filter's list?
fn event_has_matching_tag(
    event: &super::event::Event,
    tag_name: &str,
    filter_values: &[String],
    lookup: Lookup,
) -> bool {
    event.tags.iter().any(|t| {
        t.first().map(|s| s.as_str()) == Some(tag_name)
            && t.get(1).is_some_and(|v| lookup.has(filter_values, v))
    })
}

/// How a filter's value lists are searched while matching.
#[derive(Clone, Copy)]
enum Lookup {
    /// Linear scan: the lists are in the client's order.
    Scan,
    /// Binary search: the lists are sorted and deduplicated ([`LiveFilter`]).
    Sorted,
}

impl Lookup {
    fn has<T: Ord>(self, values: &[T], value: &T) -> bool {
        match self {
            Lookup::Scan => values.contains(value),
            Lookup::Sorted => values.binary_search(value).is_ok(),
        }
    }
}

/// A filter held by a live subscription. Its value lists are sorted and
/// deduplicated once, when the subscription is registered, so matching a
/// broadcast event costs a binary search per event tag (and for its id,
/// author and kind) instead of a scan of every value in the filter. The order
/// of a filter's values carries no meaning, so the stored queries a
/// subscription runs again later (lag resync) are unchanged.
#[derive(Debug, Clone)]
pub struct LiveFilter(Filter);

impl LiveFilter {
    pub fn new(mut filter: Filter) -> Self {
        sort_dedup(&mut filter.ids);
        sort_dedup(&mut filter.authors);
        sort_dedup(&mut filter.kinds);
        sort_dedup(&mut filter.h_tags);
        sort_dedup(&mut filter.p_tags);
        sort_dedup(&mut filter.e_tags);
        sort_dedup(&mut filter.d_tags);
        for (_, values) in &mut filter.generic_tags {
            sort_dedup(values);
        }
        LiveFilter(filter)
    }

    pub fn filter(&self) -> &Filter {
        &self.0
    }

    pub fn matches(&self, event: &super::event::Event) -> bool {
        self.0.matches_with(event, Lookup::Sorted)
    }

    /// Roughly the memory the filter takes while its subscription is open.
    pub fn held_bytes(&self) -> usize {
        let f = &self.0;
        let named = [&f.ids, &f.authors, &f.h_tags, &f.p_tags, &f.e_tags, &f.d_tags];
        let generic = f.generic_tags.iter().flat_map(|(name, values)| std::iter::once(name).chain(values));
        let strings = named.into_iter().flatten().chain(generic).chain(&f.search);
        std::mem::size_of::<Filter>()
            + std::mem::size_of_val(f.kinds.as_slice())
            + strings.map(|s| s.len() + STRING_OVERHEAD).sum::<usize>()
    }
}

/// What a `String` in a list takes besides its bytes: its header, and what the
/// allocator adds and rounds up to.
const STRING_OVERHEAD: usize = 40;

/// The spare room goes too: a list of one repeated value would otherwise keep
/// the memory of every copy.
fn sort_dedup<T: Ord>(values: &mut Vec<T>) {
    values.sort_unstable();
    values.dedup();
    values.shrink_to_fit();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nostr::event::Event;

    fn make_event(overrides: Option<Event>) -> Event {
        let base = Event {
            id: "abc123".to_string(),
            pubkey: "pubkey1".to_string(),
            created_at: 1000,
            kind: 1,
            tags: vec![
                vec!["h".to_string(), "group1".to_string()],
                vec!["p".to_string(), "pk_target".to_string()],
                vec!["e".to_string(), "evt_ref".to_string()],
                vec!["d".to_string(), "my-slug".to_string()],
            ],
            content: "hello".to_string(),
            sig: "sig".to_string(),
        };
        overrides.unwrap_or(base)
    }

    #[test]
    fn test_empty_filter_matches_everything() {
        let filter = Filter::default();
        let event = make_event(None);
        assert!(filter.matches(&event));
    }

    #[test]
    fn test_ids_filter_match() {
        let filter = Filter {
            ids: vec!["abc123".to_string()],
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None)));
    }

    #[test]
    fn test_ids_filter_no_match() {
        let filter = Filter {
            ids: vec!["other".to_string()],
            ..Default::default()
        };
        assert!(!filter.matches(&make_event(None)));
    }

    /// `#h` must match an event whose SECOND h tag is the filtered id
    /// (multi-space music events carry several).
    #[test]
    fn test_h_filter_matches_second_h_tag() {
        let filter = Filter {
            h_tags: vec!["group2".to_string()],
            ..Default::default()
        };
        let event = make_event(Some(Event {
            tags: vec![
                vec!["h".to_string(), "group1".to_string()],
                vec!["h".to_string(), "group2".to_string()],
            ],
            ..make_event(None)
        }));
        assert!(filter.matches(&event));
        let miss = Filter {
            h_tags: vec!["group3".to_string()],
            ..Default::default()
        };
        assert!(!miss.matches(&event));
    }

    #[test]
    fn test_authors_filter_match() {
        let filter = Filter {
            authors: vec!["pubkey1".to_string()],
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None)));
    }

    #[test]
    fn test_authors_filter_no_match() {
        let filter = Filter {
            authors: vec!["other_pubkey".to_string()],
            ..Default::default()
        };
        assert!(!filter.matches(&make_event(None)));
    }

    #[test]
    fn test_kinds_filter_match() {
        let filter = Filter {
            kinds: vec![1],
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None)));
    }

    #[test]
    fn test_kinds_filter_no_match() {
        let filter = Filter {
            kinds: vec![0, 7],
            ..Default::default()
        };
        assert!(!filter.matches(&make_event(None)));
    }

    #[test]
    fn test_since_filter() {
        let filter = Filter {
            since: Some(999),
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None))); // 1000 >= 999

        let filter2 = Filter {
            since: Some(1001),
            ..Default::default()
        };
        assert!(!filter2.matches(&make_event(None))); // 1000 < 1001
    }

    /// Live matching ignores `since` for kind 1059 only (NIP-59 backdating);
    /// every other kind still honours it.
    #[test]
    fn test_since_ignored_for_live_gift_wraps() {
        let filter = Filter {
            kinds: vec![1059],
            since: Some(5000),
            ..Default::default()
        };
        let backdated_wrap = Event {
            kind: 1059,
            created_at: 1000,
            ..make_event(None)
        };
        assert!(filter.matches(&backdated_wrap), "a live wrap below `since` must still match");
        let note_filter = Filter {
            since: Some(5000),
            ..Default::default()
        };
        assert!(!note_filter.matches(&make_event(None)), "kind 1 keeps honouring since");
        let until = Filter {
            kinds: vec![1059],
            until: Some(500),
            ..Default::default()
        };
        assert!(!until.matches(&backdated_wrap), "`until` still applies to wraps");
    }

    #[test]
    fn test_until_filter() {
        let filter = Filter {
            until: Some(1001),
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None))); // 1000 <= 1001

        let filter2 = Filter {
            until: Some(999),
            ..Default::default()
        };
        assert!(!filter2.matches(&make_event(None))); // 1000 > 999
    }

    #[test]
    fn test_since_and_until_range() {
        let filter = Filter {
            since: Some(500),
            until: Some(1500),
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None))); // 500 <= 1000 <= 1500
    }

    #[test]
    fn test_h_tags_filter_match() {
        let filter = Filter {
            h_tags: vec!["group1".to_string()],
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None)));
    }

    #[test]
    fn test_h_tags_filter_no_match() {
        let filter = Filter {
            h_tags: vec!["other_group".to_string()],
            ..Default::default()
        };
        assert!(!filter.matches(&make_event(None)));
    }

    #[test]
    fn test_p_tags_filter_match() {
        let filter = Filter {
            p_tags: vec!["pk_target".to_string()],
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None)));
    }

    #[test]
    fn test_e_tags_filter_match() {
        let filter = Filter {
            e_tags: vec!["evt_ref".to_string()],
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None)));
    }

    #[test]
    fn test_d_tags_filter_match() {
        let filter = Filter {
            d_tags: vec!["my-slug".to_string()],
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None)));
    }

    #[test]
    fn test_combined_filters_all_match() {
        let filter = Filter {
            authors: vec!["pubkey1".to_string()],
            kinds: vec![1],
            h_tags: vec!["group1".to_string()],
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None)));
    }

    #[test]
    fn test_combined_filters_one_fails() {
        let filter = Filter {
            authors: vec!["pubkey1".to_string()],
            kinds: vec![9], // Kind mismatch -- event is kind 1
            h_tags: vec!["group1".to_string()],
            ..Default::default()
        };
        assert!(!filter.matches(&make_event(None)));
    }

    #[test]
    fn test_event_with_no_tags() {
        let event = Event {
            tags: vec![],
            ..make_event(None)
        };
        // Filter requiring h-tag should not match
        let filter = Filter {
            h_tags: vec!["group1".to_string()],
            ..Default::default()
        };
        assert!(!filter.matches(&event));

        // Filter with no tag requirements should match
        let empty = Filter::default();
        assert!(empty.matches(&event));
    }

    #[test]
    fn test_multiple_values_in_filter() {
        let filter = Filter {
            kinds: vec![1, 7, 9],
            authors: vec!["pubkey1".to_string(), "pubkey2".to_string()],
            ..Default::default()
        };
        assert!(filter.matches(&make_event(None))); // kind 1, pubkey1 -- both match
    }

    /// Security audit 2026-10: hex values in `ids` / `authors` / `#p` / `#e`
    /// are lowercased on parse so an uppercase spelling still matches stored
    /// (lowercase) events instead of silently returning nothing.
    #[test]
    fn test_hex_filter_values_are_lowercased() {
        let f: Filter = serde_json::from_value(serde_json::json!({
            "ids": ["ABC123"],
            "authors": ["PUBKEY1"],
            "#p": ["PK_TARGET"],
            "#e": ["EVT_REF"],
            "#d": ["My-Slug"],
            "#t": ["NoStr"]
        }))
        .unwrap();
        assert_eq!(f.ids, vec!["abc123"]);
        assert_eq!(f.authors, vec!["pubkey1"]);
        assert_eq!(f.p_tags, vec!["pk_target"]);
        assert_eq!(f.e_tags, vec!["evt_ref"]);
        // Non-hex tag values keep their case.
        assert_eq!(f.d_tags, vec!["My-Slug"]);
        assert_eq!(f.generic_tags, vec![("t".to_string(), vec!["NoStr".to_string()])]);

        // An uppercase spelling of the fixture's lowercase values matches it.
        let hex_only: Filter = serde_json::from_value(serde_json::json!({
            "ids": ["ABC123"],
            "authors": ["PUBKEY1"],
            "#p": ["PK_TARGET"],
            "#e": ["EVT_REF"]
        }))
        .unwrap();
        assert!(hex_only.matches(&make_event(None)));
    }

    // #69 — a generic single-letter `#x` filter is parsed (not dropped) and
    // matched; the named #h/#p/#e/#d still route to their fields; junk ignored.
    #[test]
    fn test_generic_tag_filter_parsing() {
        let f: Filter = serde_json::from_value(serde_json::json!({
            "#t": ["nostr", "relay"],
            "#a": ["31683:pk:album"],
            "#h": ["group1"],
            "#xx": ["ignored"],
            "weird": ["ignored"]
        }))
        .unwrap();
        assert_eq!(f.h_tags, vec!["group1"]); // named field, not generic
        let mut names: Vec<&str> = f.generic_tags.iter().map(|(n, _)| n.as_str()).collect();
        names.sort();
        assert_eq!(names, vec!["a", "t"]); // only single-letter, excl h/p/e/d
    }

    #[test]
    fn test_generic_tag_filter_matches() {
        let event = Event {
            tags: vec![
                vec!["t".to_string(), "nostr".to_string()],
                vec!["a".to_string(), "31683:pk:album".to_string()],
            ],
            ..make_event(None)
        };
        let hit: Filter = serde_json::from_value(serde_json::json!({"#t": ["nostr"]})).unwrap();
        assert!(hit.matches(&event));
        let miss: Filter = serde_json::from_value(serde_json::json!({"#t": ["other"]})).unwrap();
        assert!(!miss.matches(&event));
        // an `#a` filter requiring a value the event lacks excludes it
        let miss2: Filter = serde_json::from_value(serde_json::json!({"#a": ["nope"]})).unwrap();
        assert!(!miss2.matches(&event));
    }

    /// A search is answered from the store alone, whatever else its filter
    /// asks for.
    #[test]
    fn a_search_takes_no_live_event() {
        let event = make_event(None);
        let kinds = Filter { kinds: vec![1], ..Default::default() };
        assert!(kinds.matches(&event));
        let search = Filter { search: Some(event.content.clone()), ..kinds };
        assert!(!search.matches(&event));
        assert!(!LiveFilter::new(search).matches(&event));
    }

    /// What a held filter counts for: each value once, however often the
    /// client repeated it, and next to nothing for a filter without lists.
    #[test]
    fn held_bytes_are_those_of_the_distinct_values() {
        let held = |authors: Vec<String>| {
            LiveFilter::new(Filter { authors, kinds: vec![1], ..Default::default() }).held_bytes()
        };
        let none = held(vec![]);
        assert!(none < 1_024, "{none}");
        let one = held(vec!["a".repeat(64)]);
        assert!((64..160).contains(&(one - none)), "{}", one - none);
        assert_eq!(held(vec!["a".repeat(64); 2_000]), one);
        assert_eq!(held((0..1_000).map(|i| format!("{i:064x}")).collect()) - none, 1_000 * (one - none));

        // The list itself is as short as it counts for.
        let repeated = LiveFilter::new(Filter { authors: vec!["a".repeat(64); 2_000], ..Default::default() });
        assert_eq!(repeated.filter().authors.capacity(), 1);

        // Every other list, the search text and the generic tags count too.
        let long = "x".repeat(10_000);
        for json in [
            serde_json::json!({ "ids": [long] }),
            serde_json::json!({ "#h": [long] }),
            serde_json::json!({ "#p": [long] }),
            serde_json::json!({ "#e": [long] }),
            serde_json::json!({ "#d": [long] }),
            serde_json::json!({ "#t": [long] }),
            serde_json::json!({ "search": long }),
        ] {
            let filter: Filter = serde_json::from_value(json.clone()).unwrap();
            assert!(LiveFilter::new(filter).held_bytes() > 10_000, "{}", json.to_string().split(':').next().unwrap());
        }
        let kinds = Filter { kinds: (0..2_000).collect(), ..Default::default() };
        assert!(LiveFilter::new(kinds).held_bytes() >= 8_000);
    }

    /// Each value list is capped on its own: at the cap is fine, one more is
    /// reported under its wire name.
    #[test]
    fn test_oversized_list_names_the_list() {
        let values = |n: usize| (0..n).map(|i| format!("{i:064x}")).collect::<Vec<_>>();
        let at_cap: Filter = serde_json::from_value(serde_json::json!({
            "ids": values(MAX_FILTER_VALUES),
            "authors": values(MAX_FILTER_VALUES),
            "kinds": (0..MAX_FILTER_VALUES as i32).collect::<Vec<_>>(),
            "#p": values(MAX_FILTER_VALUES),
            "#t": values(MAX_FILTER_VALUES),
        }))
        .unwrap();
        assert_eq!(at_cap.oversized_list(), None);

        let over = |key: &str| -> Filter {
            let list = if key == "kinds" {
                serde_json::json!((0..=MAX_FILTER_VALUES as i32).collect::<Vec<_>>())
            } else {
                serde_json::json!(values(MAX_FILTER_VALUES + 1))
            };
            serde_json::from_value(serde_json::json!({ key: list })).unwrap()
        };
        for key in [
            "ids", "authors", "kinds", "#h", "#p", "#e", "#d", "#t", "#a",
        ] {
            assert_eq!(over(key).oversized_list().as_deref(), Some(key), "{key}");
        }
    }

    /// A live filter (sorted, deduplicated lists) matches exactly what the
    /// filter it was built from matches, whatever order the client sent.
    #[test]
    fn test_live_filter_matches_like_the_filter() {
        let event = |id: &str, pubkey: &str, kind: i32, tags: Vec<Vec<&str>>| Event {
            id: id.to_string(),
            pubkey: pubkey.to_string(),
            created_at: 1000,
            kind,
            tags: tags
                .into_iter()
                .map(|t| t.into_iter().map(String::from).collect())
                .collect(),
            content: String::new(),
            sig: "sig".to_string(),
        };
        let events = [
            event("e1", "zed", 1, vec![vec!["p", "bob"], vec!["t", "nostr"]]),
            event("e2", "amy", 7, vec![vec!["e", "e1"], vec!["p", "carol"]]),
            event("e3", "amy", 9, vec![vec!["h", "g2"], vec!["h", "g1"]]),
            event(
                "e4",
                "bob",
                30023,
                vec![vec!["d", "slug"], vec!["t", "relay"]],
            ),
            event("e5", "bob", 1, vec![vec!["p"], vec!["t"]]),
        ];
        let filters = [
            serde_json::json!({ "authors": ["zed", "amy", "zed", "AMY"] }),
            serde_json::json!({ "ids": ["e5", "e2", "e1", "e2"] }),
            serde_json::json!({ "kinds": [30023, 9, 1, 9] }),
            serde_json::json!({ "#p": ["carol", "bob", "alice"] }),
            serde_json::json!({ "#h": ["g1"], "kinds": [9] }),
            serde_json::json!({ "#t": ["relay", "nostr", "relay"] }),
            serde_json::json!({ "#d": ["slug"], "authors": ["bob"] }),
            serde_json::json!({ "#e": ["e1"], "#p": ["bob", "carol"] }),
            serde_json::json!({ "#t": [] }),
            serde_json::json!({}),
        ];
        for json in filters {
            let filter: Filter = serde_json::from_value(json.clone()).unwrap();
            let live = LiveFilter::new(filter.clone());
            for ev in &events {
                assert_eq!(
                    live.matches(ev),
                    filter.matches(ev),
                    "filter {json} on {}",
                    ev.id
                );
            }
        }
        // A large list still finds every value it holds, and nothing else.
        let many: Vec<String> = (0..MAX_FILTER_VALUES)
            .rev()
            .map(|i| format!("pk{i}"))
            .collect();
        let live = LiveFilter::new(Filter {
            p_tags: many,
            ..Default::default()
        });
        assert!(live.matches(&event("x", "a", 1, vec![vec!["p", "pk0"]])));
        assert!(live.matches(&event(
            "x",
            "a",
            1,
            vec![vec!["p", "nope"], vec!["p", "pk999"]]
        )));
        let past_the_end = format!("pk{MAX_FILTER_VALUES}");
        assert!(!live.matches(&event("x", "a", 1, vec![vec!["p", &past_the_end]])));
    }
}
