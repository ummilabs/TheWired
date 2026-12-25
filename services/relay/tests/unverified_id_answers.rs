//! The `OK` answers `handle_event` sends before an event is verified echo an
//! id that is still client text: the blocked-kind refusal, the `created_at`
//! bounds refusal, the NIP-40 expiry refusal and the failed signature check
//! itself. They are built as JSON (`ok_frame`), so an id holding a quote, a
//! backslash or a control character cannot break the frame or change its
//! shape, and for an ordinary 64-hex id the bytes are what they always were.
//!
//! Nothing here needs a database: every answer under test is sent before the
//! relay's first lookup, and the store these tests give it cannot be reached.

mod common;

use common::{make_app_state_with, sign_event, unreachable_pool, TestIdentity};
use std::collections::HashSet;
use std::sync::Arc;
use thewired_relay::nostr::event::Event;
use thewired_relay::protocol::handler::handle_message;
use thewired_relay::protocol::live::LiveSender;
use thewired_relay::protocol::subscription::SubscriptionManager;
use thewired_relay::server::AppState;
use tokio::sync::Mutex;

/// The kind the test relay lists in `RELAY_BLOCKED_KINDS`.
const BLOCKED_KIND: i32 = 20000;

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

/// One answer sent while the id is unverified, and an event that draws it.
#[derive(Debug, Clone, Copy)]
enum Answer {
    BlockedKind,
    CreatedAtOutOfBounds,
    Expired,
    SignatureFailed,
}

const ANSWERS: [Answer; 4] =
    [Answer::BlockedKind, Answer::CreatedAtOutOfBounds, Answer::Expired, Answer::SignatureFailed];

impl Answer {
    /// The fourth element of the answer.
    fn message(self) -> &'static str {
        match self {
            Answer::BlockedKind => "blocked: kind 20000 is not accepted by this relay",
            Answer::CreatedAtOutOfBounds => "invalid: created_at is negative or too far in the future",
            Answer::Expired => "invalid: event expired",
            Answer::SignatureFailed => "invalid: signature verification failed",
        }
    }

    /// The whole frame as the relay spelled it with `format!` before the
    /// answer was built as JSON. Written out per answer on purpose: this is
    /// the string clients and other tests compare against.
    fn frame_as_it_was(self, id: &str) -> String {
        match self {
            Answer::BlockedKind => {
                format!(r#"["OK","{id}",false,"blocked: kind 20000 is not accepted by this relay"]"#)
            }
            Answer::CreatedAtOutOfBounds => {
                format!(r#"["OK","{id}",false,"invalid: created_at is negative or too far in the future"]"#)
            }
            Answer::Expired => format!(r#"["OK","{id}",false,"invalid: event expired"]"#),
            Answer::SignatureFailed => format!(r#"["OK","{id}",false,"invalid: signature verification failed"]"#),
        }
    }

    /// An `EVENT` frame carrying `id` that gets this answer. The signature is
    /// never valid, so nothing here can get past the signature check.
    fn event_frame(self, id: &str) -> String {
        let (kind, created_at, tags) = match self {
            Answer::BlockedKind => (BLOCKED_KIND, now(), serde_json::json!([])),
            Answer::CreatedAtOutOfBounds => (1, -1, serde_json::json!([])),
            Answer::Expired => (1, now(), serde_json::json!([["expiration", "1"]])),
            Answer::SignatureFailed => (1, now(), serde_json::json!([])),
        };
        serde_json::json!(["EVENT", {
            "id": id,
            "pubkey": "a".repeat(64),
            "created_at": created_at,
            "kind": kind,
            "tags": tags,
            "content": "",
            "sig": "0".repeat(128),
        }])
        .to_string()
    }
}

async fn relay() -> (Arc<AppState>, LiveSender) {
    make_app_state_with(unreachable_pool().await, |c| c.blocked_kinds = [BLOCKED_KIND].into())
}

/// The raw frames the relay answers `msg` with, exactly as they go on the wire.
async fn answer(state: &Arc<AppState>, tx: &LiveSender, msg: &str) -> Vec<String> {
    let subs = Arc::new(Mutex::new(SubscriptionManager::new()));
    let mut authed: Option<String> = None;
    let mut memberships = HashSet::new();
    handle_message(msg, state, &subs, &mut authed, &mut memberships, "c", tx).await
}

#[tokio::test]
async fn a_well_formed_id_gets_the_same_bytes_as_before() {
    let (state, tx) = relay().await;
    let signed = sign_event(&TestIdentity::from_seed(1), 1, vec![], "x", now());
    let (zeros, effs) = ("0".repeat(64), "f".repeat(64));
    let mixed = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    for id in [signed.id.as_str(), zeros.as_str(), effs.as_str(), mixed] {
        for which in ANSWERS {
            let frames = answer(&state, &tx, &which.event_frame(id)).await;
            assert_eq!(frames, vec![which.frame_as_it_was(id)], "{which:?}");
        }
    }
}

/// A properly signed event takes the same early exits with the same bytes
/// (the signature is not looked at before them).
#[tokio::test]
async fn a_signed_event_gets_the_same_bytes_as_before() {
    let (state, tx) = relay().await;
    let alice = TestIdentity::from_seed(1);
    let frame = |ev: &Event| format!(r#"["EVENT",{}]"#, serde_json::to_string(ev).unwrap());

    let blocked = sign_event(&alice, BLOCKED_KIND, vec![], "x", now());
    let negative = sign_event(&alice, 1, vec![], "x", -1);
    let expired = sign_event(&alice, 1, vec![vec!["expiration".into(), "1".into()]], "x", now());
    let mut tampered = sign_event(&alice, 1, vec![], "x", now());
    tampered.content = "y".into();

    for (which, ev) in [
        (Answer::BlockedKind, &blocked),
        (Answer::CreatedAtOutOfBounds, &negative),
        (Answer::Expired, &expired),
        (Answer::SignatureFailed, &tampered),
    ] {
        let frames = answer(&state, &tx, &frame(ev)).await;
        assert_eq!(frames, vec![which.frame_as_it_was(&ev.id)], "{which:?}");
    }
}

#[tokio::test]
async fn a_crafted_id_cannot_break_or_reshape_the_answer() {
    let (state, tx) = relay().await;
    let long = "f".repeat(100_000);
    let crafted: [(&str, &str); 9] = [
        ("a double quote", r#"ab"cd"#),
        ("a quote that closes the string and adds elements", r#"x",true,"accepted"#),
        ("a backslash", r"ab\cd"),
        ("a trailing backslash", r"abcd\"),
        ("a newline and other control characters", "ab\ncd\t\r\u{0}\u{1b}\u{7f}"),
        ("non-ASCII text", "\u{ef}d-\u{2713}-\u{65e5}\u{672c}-\u{1f642}"),
        ("an empty id", ""),
        ("a very long id", long.as_str()),
        ("a JSON document", r#"["OK","id",true,""]"#),
    ];

    for (label, id) in crafted {
        for which in ANSWERS {
            let frames = answer(&state, &tx, &which.event_frame(id)).await;
            assert_eq!(frames.len(), 1, "{which:?}, {label}: one answer");
            let parsed: serde_json::Value = serde_json::from_str(&frames[0])
                .unwrap_or_else(|e| panic!("{which:?}, {label}: the answer is not JSON ({e})"));
            let parts = parsed.as_array().unwrap_or_else(|| panic!("{which:?}, {label}: not an array"));
            assert_eq!(parts.len(), 4, "{which:?}, {label}: not four elements");
            assert_eq!(parts[0], "OK", "{which:?}, {label}");
            assert!(parts[1] == id, "{which:?}, {label}: the id came back changed");
            assert_eq!(parts[2], false, "{which:?}, {label}");
            assert_eq!(parts[3], which.message(), "{which:?}, {label}");
        }
    }
}
