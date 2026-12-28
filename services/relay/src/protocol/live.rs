//! What the live fan-out carries: one event, shared by every connection.
//!
//! The channel used to carry an `Event` by value, so each connection got its
//! own deep copy of every event and serialized it again for each subscription
//! that matched. It now carries one `Arc`, and the event's JSON is written
//! once, by the first connection that has a subscriber for it.

use std::ops::Deref;
use std::sync::{Arc, OnceLock};
use tokio::sync::broadcast;

use crate::nostr::event::Event;

/// The sending half of the relay-wide live channel.
pub type LiveSender = broadcast::Sender<Arc<LiveEvent>>;
/// One connection's receiving half.
pub type LiveReceiver = broadcast::Receiver<Arc<LiveEvent>>;

/// An event on its way to live subscribers. Derefs to the [`Event`].
#[derive(Debug)]
pub struct LiveEvent {
    event: Event,
    json: OnceLock<String>,
}

impl LiveEvent {
    pub fn shared(event: Event) -> Arc<Self> {
        Arc::new(Self { event, json: OnceLock::new() })
    }

    /// The event's JSON, serialized on first use and shared afterwards.
    pub fn json(&self) -> &str {
        self.json.get_or_init(|| serde_json::to_string(&self.event).unwrap_or_default())
    }
}

impl Deref for LiveEvent {
    type Target = Event;
    fn deref(&self) -> &Event {
        &self.event
    }
}

/// `["EVENT", <subId>, <event>]` around an event that is already JSON. The
/// sub id is client text, so it is escaped.
pub fn event_frame(sub_id: &str, event_json: &str) -> String {
    let sub = serde_json::to_string(sub_id).unwrap_or_default();
    let mut frame = String::with_capacity(event_json.len() + sub.len() + 12);
    frame.push_str(r#"["EVENT","#);
    frame.push_str(&sub);
    frame.push(',');
    frame.push_str(event_json);
    frame.push(']');
    frame
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event() -> Event {
        Event {
            id: "a".repeat(64),
            pubkey: "b".repeat(64),
            created_at: 1,
            kind: 1,
            tags: vec![],
            content: "hi \"there\"".into(),
            sig: "c".repeat(128),
        }
    }

    /// Every receiver reads the same allocation, and the JSON is built once.
    #[tokio::test]
    async fn receivers_share_one_event_and_one_serialization() {
        let (tx, mut a) = broadcast::channel(4);
        let mut b = tx.subscribe();
        tx.send(LiveEvent::shared(event())).unwrap();
        let (a, b) = (a.recv().await.unwrap(), b.recv().await.unwrap());
        assert!(Arc::ptr_eq(&a, &b));
        assert!(std::ptr::eq(a.json(), b.json()), "serialized again for the second receiver");
        assert_eq!(a.json(), serde_json::to_string(&event()).unwrap());
    }

    #[test]
    fn event_frame_is_the_nip01_frame_and_escapes_the_sub_id() {
        let json = serde_json::to_string(&event()).unwrap();
        assert_eq!(event_frame("feed", &json), format!(r#"["EVENT","feed",{json}]"#));
        let odd = r#"a","x"#;
        let parsed: serde_json::Value = serde_json::from_str(&event_frame(odd, &json)).unwrap();
        assert_eq!(parsed[1], odd);
        assert_eq!(parsed[2]["content"], "hi \"there\"");
    }
}
