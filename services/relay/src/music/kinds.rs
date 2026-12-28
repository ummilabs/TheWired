//! Custom music-related event kinds for The Wired
//!
//! - 31683: Music track metadata (addressable, title in tags)
//! - 33123: Album (addressable, title in tags)
//! - 30119: Playlist (addressable, title in tags)
//! - 31685: Proposal for a release, addressed to its owner
//! - 31686: Note on a release (lyrics, credits, a story)

use crate::nostr::event::Event;

/// Check if an event kind is a music-related kind
pub fn is_music_kind(kind: i32) -> bool {
    matches!(kind, 31683 | 33123 | 30119)
}

/// Validate music event structure by checking tags (not content).
/// Per ARCHITECTURE.md, title is stored in tags; content is optional.
pub fn validate_music_event(kind: i32, tags: &[Vec<String>]) -> bool {
    match kind {
        31683 => {
            // Track must have a "title" tag and a "d" tag
            let has_title = tags.iter().any(|t| t.len() >= 2 && t[0] == "title");
            let has_d = tags.iter().any(|t| t.len() >= 2 && t[0] == "d");
            has_title && has_d
        }
        33123 => {
            // Album must have a "title" tag and a "d" tag
            let has_title = tags.iter().any(|t| t.len() >= 2 && t[0] == "title");
            let has_d = tags.iter().any(|t| t.len() >= 2 && t[0] == "d");
            has_title && has_d
        }
        30119 => {
            // Playlist must have a "title" tag and a "d" tag
            let has_title = tags.iter().any(|t| t.len() >= 2 && t[0] == "title");
            let has_d = tags.iter().any(|t| t.len() >= 2 && t[0] == "d");
            has_title && has_d
        }
        _ => true,
    }
}

/// The `invalid:` reason for a proposal (31685) or a note (31686) without the
/// tags its readers file it by, or `None`: its own id (`d`), the release it is
/// about (`a`), and for a proposal the owner who decides on it (`p`).
pub fn reference_violation(event: &Event) -> Option<String> {
    let needed: &[&str] = match event.kind {
        31685 => &["d", "a", "p"],
        31686 => &["d", "a"],
        _ => return None,
    };
    let missing = needed.iter().find(|name| event.get_tag_value(name).is_none_or(|value| value.is_empty()))?;
    Some(format!("invalid: kind {} needs a {missing} tag", event.kind))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: i32, names: &[&str]) -> Event {
        Event {
            id: "id".into(),
            pubkey: "pk".into(),
            created_at: 1,
            kind,
            tags: names.iter().map(|n| vec![n.to_string(), "value".to_string()]).collect(),
            content: String::new(),
            sig: "sig".into(),
        }
    }

    #[test]
    fn proposals_and_notes_say_what_they_are_about() {
        assert_eq!(reference_violation(&event(31685, &["d", "a", "p", "status"])), None);
        assert_eq!(reference_violation(&event(31686, &["d", "a"])), None);
        for (kind, names, missing) in [
            (31685, vec!["a", "p"], "d"),
            (31685, vec!["d", "p"], "a"),
            (31685, vec!["d", "a"], "p"),
            (31686, vec!["d"], "a"),
            (31686, vec!["a"], "d"),
        ] {
            assert_eq!(
                reference_violation(&event(kind, &names)),
                Some(format!("invalid: kind {kind} needs a {missing} tag")),
            );
        }
        let mut empty = event(31686, &["a"]);
        empty.tags.push(vec!["d".into(), String::new()]);
        assert!(reference_violation(&empty).is_some(), "an empty value is no value");
        assert_eq!(reference_violation(&event(31683, &[])), None, "tracks have a check of their own");
    }
}
