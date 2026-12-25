//! Reading a space without signing in, over a real socket: an anonymous REQ
//! for a members-only space is told to AUTH, an open NIP-29 group is not, and
//! live events reach the members and nobody else.
//!
//! Needs the test Postgres (`pnpm dev:infra`); skips with a warning otherwise.

mod common;

use common::ws::{event_ids, note, now, Client, TestRelay};
use common::{add_member, insert_platform_space, remove_member, sign_event, sign_h_tagged, TestIdentity};

const AUTH_REQUIRED: &str = "auth-required: this group requires authentication";

/// Every test truncates the shared test DB; run them one at a time.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn chat_filter(space: &str) -> String {
    format!(r##"{{"kinds":[9],"#h":["{space}"]}}"##)
}

#[tokio::test]
async fn an_anonymous_req_for_a_platform_space_is_told_to_auth() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let (alice, bob, mallory) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2), TestIdentity::from_seed(3));
    insert_platform_space(&pool, "club", &alice.pubkey).await.unwrap();
    add_member(&pool, "club", &alice.pubkey).await.unwrap();
    add_member(&pool, "club", &bob.pubkey).await.unwrap();
    let relay = TestRelay::start(pool, |_| {}).await;
    let mut publisher = Client::connect(&relay.url()).await;
    let message = sign_h_tagged(&alice, 9, "club", "members only");
    assert!(publisher.publish(&message).await.0);

    // Alone, or next to a filter that is public.
    let mut anonymous = Client::connect(&relay.url()).await;
    for filters in [chat_filter("club"), format!(r#"{{"kinds":[0]}},{}"#, chat_filter("club"))] {
        anonymous.req("chat", &filters).await;
        assert_eq!(anonymous.answer("chat").await, vec![serde_json::json!(["CLOSED", "chat", AUTH_REQUIRED])]);
    }

    // The same client signs in and asks again.
    let mut member = Client::connect(&relay.url()).await;
    member.req("chat", &chat_filter("club")).await;
    // The greeting is still unread; `auth` reads past the CLOSED to the OK.
    member.auth(&bob).await;
    member.req("chat2", &chat_filter("club")).await;
    assert_eq!(event_ids(&member.answer("chat2").await), vec![message.id.clone()]);

    // Signed in without being a member: nothing, and no hint to AUTH again.
    let mut outsider = Client::connect(&relay.url()).await;
    outsider.auth(&mallory).await;
    outsider.req("chat", &chat_filter("club")).await;
    assert_eq!(outsider.answer("chat").await, vec![serde_json::json!(["EOSE", "chat"])]);
}

#[tokio::test]
async fn an_open_native_group_and_an_unknown_id_are_answered_with_eose() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let alice = TestIdentity::from_seed(1);
    let relay = TestRelay::start(pool, |_| {}).await;
    let mut owner = Client::connect(&relay.url()).await;
    owner.auth(&alice).await;
    let create = |id: &str, extra: Vec<Vec<String>>| {
        let mut tags = vec![vec!["h".to_string(), id.to_string()]];
        tags.extend(extra);
        sign_event(&alice, 9007, tags, "", now())
    };
    assert!(owner.publish(&create("open", vec![])).await.0);
    assert!(owner.publish(&create("closed", vec![vec!["private".into()]])).await.0);

    let mut anonymous = Client::connect(&relay.url()).await;
    for id in ["open", "never-heard-of"] {
        anonymous.req(id, &chat_filter(id)).await;
        assert_eq!(anonymous.answer(id).await, vec![serde_json::json!(["EOSE", id])]);
    }
    anonymous.req("closed", &chat_filter("closed")).await;
    assert_eq!(anonymous.answer("closed").await, vec![serde_json::json!(["CLOSED", "closed", AUTH_REQUIRED])]);
    // The group's public description needs no sign-in, whatever its content does.
    anonymous.req("meta", r##"{"kinds":[39000],"#d":["open"]}"##).await;
    assert_eq!(event_ids(&anonymous.answer("meta").await).len(), 1);
}

/// A CLOSED sub is closed: an earlier subscription under the id does not go on.
#[tokio::test]
async fn a_refused_req_ends_the_subscription_it_was_to_replace() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let alice = TestIdentity::from_seed(1);
    insert_platform_space(&pool, "club", &alice.pubkey).await.unwrap();
    let relay = TestRelay::start(pool, |_| {}).await;
    let mut anonymous = Client::connect(&relay.url()).await;
    let wraps = r#"{"kinds":[1059]}"#.to_string();
    let too_many = vec!["{}"; 17].join(",");
    for (sub, refused) in [("s", chat_filter("club")), ("t", wraps), ("u", too_many)] {
        anonymous.req(sub, r#"{"kinds":[1]}"#).await;
        anonymous.answer(sub).await;
        anonymous.req(sub, &refused).await;
        assert_eq!(anonymous.answer(sub).await[0][0], "CLOSED", "{refused}");
    }
    let long = "x".repeat(257);
    anonymous.req(&long, r#"{"kinds":[1]}"#).await;
    assert_eq!(anonymous.answer(&long).await[0][0], "CLOSED", "every REQ is answered");

    let mut publisher = Client::connect(&relay.url()).await;
    assert!(publisher.publish(&note(&alice, "public", now())).await.0);
    // Everything sent before the answer to this has arrived by then.
    anonymous.req("fence", r#"{"kinds":[1],"limit":0}"#).await;
    let frames = anonymous.until("EOSE").await;
    assert_eq!(event_ids(&frames), Vec::<String>::new(), "a closed subscription still streams");
}

/// The live path end to end: the relay takes a chat message on one socket and
/// decides per reader who else gets it.
#[tokio::test]
async fn live_space_messages_reach_members_only() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let (alice, bob, mallory) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2), TestIdentity::from_seed(3));
    insert_platform_space(&pool, "club", &alice.pubkey).await.unwrap();
    add_member(&pool, "club", &alice.pubkey).await.unwrap();
    add_member(&pool, "club", &bob.pubkey).await.unwrap();
    let relay = TestRelay::start(pool.clone(), |_| {}).await;

    // Filters that match the message without naming the space, too.
    let mut member = Client::connect(&relay.url()).await;
    member.auth(&bob).await;
    member.req("chat", &chat_filter("club")).await;
    member.answer("chat").await;
    member.req("any", r#"{"kinds":[1,9]}"#).await;
    member.answer("any").await;
    let mut outsider = Client::connect(&relay.url()).await;
    outsider.auth(&mallory).await;
    outsider.req("chat", &chat_filter("club")).await;
    outsider.answer("chat").await;
    outsider.req("any", r#"{"kinds":[1,9]}"#).await;
    outsider.answer("any").await;
    let mut anonymous = Client::connect(&relay.url()).await;
    anonymous.req("any", r#"{"kinds":[1,9]}"#).await;
    anonymous.answer("any").await;

    let mut publisher = Client::connect(&relay.url()).await;
    let secret = sign_h_tagged(&alice, 9, "club", "members only");
    let public = note(&alice, "for everyone", now());
    assert!(publisher.publish(&secret).await.0);
    assert!(publisher.publish(&public).await.0);

    // The public note was sent second, so whatever arrived before it is all
    // the reader gets of the first.
    let mut got = Vec::new();
    while !got.iter().any(|f: &serde_json::Value| f[2]["id"] == public.id.as_str()) {
        got.push(member.next().await.unwrap());
    }
    let mut subs: Vec<&str> =
        got.iter().filter(|f| f[2]["id"] == secret.id.as_str()).map(|f| f[1].as_str().unwrap()).collect();
    subs.sort_unstable();
    assert_eq!(subs, ["any", "chat"], "one frame per matching subscription: {got:?}");
    // One serialization is shared by both frames; it is the event as signed.
    assert!(got.iter().filter(|f| f[2]["id"] == secret.id.as_str()).all(|f| f[2] == serde_json::to_value(&secret).unwrap()));

    for reader in [&mut outsider, &mut anonymous] {
        let frame = reader.next().await.unwrap();
        assert_eq!(frame[2]["id"], public.id.as_str(), "a space message left the space: {frame}");
    }

    // A connection made after the member left gets nothing more either.
    remove_member(&pool, "club", &bob.pubkey).await.unwrap();
    let mut former = Client::connect(&relay.url()).await;
    former.auth(&bob).await;
    former.req("any", r#"{"kinds":[1,9],"limit":0}"#).await;
    former.answer("any").await;
    assert!(publisher.publish(&sign_h_tagged(&alice, 9, "club", "still members only")).await.0);
    let after = note(&alice, "for everyone again", now());
    assert!(publisher.publish(&after).await.0);
    assert_eq!(former.next().await.unwrap()[2]["id"], after.id.as_str());
}

/// The backend's nudge about a space ("its roles changed", "it was deleted")
/// reaches the people who are in it, whatever a subscription asks for.
#[tokio::test]
async fn a_space_nudge_reaches_the_members_only() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let (alice, bob, mallory) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2), TestIdentity::from_seed(3));
    let (carol, backend) = (TestIdentity::from_seed(4), TestIdentity::from_seed(0x6f));
    for space in ["club", "annex"] {
        insert_platform_space(&pool, space, &alice.pubkey).await.unwrap();
    }
    add_member(&pool, "club", &bob.pubkey).await.unwrap();
    let ingest = backend.pubkey.clone();
    let relay = TestRelay::start(pool.clone(), |c| c.ingest_pubkeys = vec![ingest]).await;

    let nudges = r##"{"kinds":[1,20900]}"##;
    let mut anonymous = Client::connect(&relay.url()).await;
    let mut readers = Vec::new();
    for who in [&bob, &mallory, &carol] {
        let mut client = Client::connect(&relay.url()).await;
        client.auth(who).await;
        client.req("live", nudges).await;
        client.answer("live").await;
        readers.push(client);
    }
    anonymous.req("live", nudges).await;
    anonymous.answer("live").await;
    let [member, outsider, newcomer] = &mut readers[..] else { unreachable!() };

    let mut api = Client::connect(&relay.url()).await;
    let nudge = |space: &str, what: &str| {
        sign_event(&backend, 20900, vec![vec!["d".into(), space.into()], vec!["what".into(), what.into()]], "", now())
    };
    // Carol joined after she connected: the relay looks once more.
    add_member(&pool, "club", &carol.pubkey).await.unwrap();
    for what in ["roles", "channels"] {
        let changed = nudge("club", what);
        assert!(api.publish(&changed).await.0);
        assert_eq!(member.next().await.unwrap()[2]["id"], changed.id.as_str());
        assert_eq!(newcomer.next().await.unwrap()[2]["id"], changed.id.as_str());
    }
    // The last nudge ended what the relay knew of her spaces, so the next one
    // she joins counts at once.
    add_member(&pool, "annex", &carol.pubkey).await.unwrap();
    let elsewhere = nudge("annex", "members");
    assert!(api.publish(&elsewhere).await.0);
    assert_eq!(newcomer.next().await.unwrap()[2]["id"], elsewhere.id.as_str());

    // The space and its member rows are gone by the time the news goes out;
    // the people who were in it are told all the same.
    sqlx::query("DELETE FROM app.space_members WHERE space_id = 'club'").execute(&pool).await.unwrap();
    sqlx::query("DELETE FROM app.spaces WHERE id = 'club'").execute(&pool).await.unwrap();
    let deleted = nudge("club", "deleted");
    assert!(api.publish(&deleted).await.0);
    assert_eq!(member.next().await.unwrap()[2]["id"], deleted.id.as_str());
    assert_eq!(newcomer.next().await.unwrap()[2]["id"], deleted.id.as_str());

    // Nobody else hears of either: the public note is the first they get.
    let public = note(&alice, "for everyone", now());
    assert!(api.publish(&public).await.0);
    for reader in [outsider, &mut anonymous] {
        assert_eq!(reader.next().await.unwrap()[2]["id"], public.id.as_str());
    }
}

/// Between a space's end and the nudge about it something else can make the
/// relay read the members' spaces again. They are told all the same.
#[tokio::test]
async fn a_deleted_space_is_told_to_those_who_were_in_it_a_moment_ago() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let (alice, bob, mallory) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2), TestIdentity::from_seed(3));
    let backend = TestIdentity::from_seed(0x6f);
    for space in ["club", "annex"] {
        insert_platform_space(&pool, space, &alice.pubkey).await.unwrap();
        for who in [&alice, &bob] {
            add_member(&pool, space, &who.pubkey).await.unwrap();
        }
    }
    add_member(&pool, "annex", &mallory.pubkey).await.unwrap();
    let ingest = backend.pubkey.clone();
    let relay = TestRelay::start(pool.clone(), |c| c.ingest_pubkeys = vec![ingest]).await;

    let mut readers = Vec::new();
    for who in [&bob, &mallory] {
        let mut client = Client::connect(&relay.url()).await;
        client.auth(who).await;
        client.req("live", r##"{"kinds":[20900]},{"kinds":[9],"#h":["annex"]}"##).await;
        client.answer("live").await;
        readers.push(client);
    }
    let [member, outsider] = &mut readers[..] else { unreachable!() };

    let mut api = Client::connect(&relay.url()).await;
    let nudge = |space: &str, what: &str| {
        sign_event(&backend, 20900, vec![vec!["d".into(), space.into()], vec!["what".into(), what.into()]], "", now())
    };
    sqlx::query("DELETE FROM app.spaces WHERE id = 'club'").execute(&pool).await.unwrap();
    // A message in the other space, read with a view that no longer has the
    // club in it: the nudge before it ended the one from before.
    let changed = nudge("annex", "roles");
    let message = sign_event(&alice, 9, vec![vec!["h".into(), "annex".into()]], "hello", now());
    let deleted = nudge("club", "deleted");
    let after = nudge("annex", "meta");
    for event in [&changed, &message, &deleted, &after] {
        assert!(api.publish(event).await.0);
    }
    for (reader, told) in [(member, vec![&changed, &message, &deleted, &after]), (outsider, vec![&changed, &message, &after])] {
        for event in told {
            assert_eq!(reader.next().await.unwrap()[2]["id"], event.id.as_str());
        }
    }
}
