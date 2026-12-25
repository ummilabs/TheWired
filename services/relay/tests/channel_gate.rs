//! DB-backed tests for the channel read gate (`nostr::channel_gate`): a member
//! of a platform space is not served the events of a channel they may not
//! view, nor chat from before they joined where they may not read back, by REQ
//! (and so NIP-50 search and negentropy, which share the SQL), and the
//! in-memory live check agrees with the SQL on every event.

mod common;

use common::{add_member, insert_channel, insert_override, insert_platform_space, insert_role, setup_test_pool, sign_event, TestIdentity};
use thewired_relay::db::Db;
use thewired_relay::nostr::channel_gate::{channel_visible, ChannelLimits};
use thewired_relay::nostr::event::Event;
use thewired_relay::nostr::filter::Filter;
use thewired_relay::nostr::wrap_gate::ReadCtx;

/// Every test truncates the shared test DB; run them one at a time.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const SPACE: &str = "cg-space";
const GENERAL: &str = "cg-general";
const STAFF: &str = "cg-staff";
const RANDOM: &str = "cg-random";

macro_rules! pool_or_skip {
    () => {
        match setup_test_pool().await {
            Ok(p) => p,
            Err(e) => {
                eprintln!("SKIP: relay integration test — DB unreachable ({e}).");
                return;
            }
        }
    };
}

struct World {
    pool: sqlx::PgPool,
    db: Db,
    owner: TestIdentity,
    member: TestIdentity,
    moderator: TestIdentity,
    /// Holds only the Mods role (the default role was taken away).
    mod_only: TestIdentity,
    author: TestIdentity,
}

/// A platform space: `general` (default chat), `staff`, `random`. The default
/// role `cg-member` grants VIEW_CHANNEL and SEND_MESSAGES; `cg-mods` grants
/// VIEW_CHANNEL. @everyone may not view `staff`; Mods may. Everyone is there
/// from the start, before anything is said.
async fn world(pool: sqlx::PgPool) -> World {
    let owner = TestIdentity::from_seed(0x61);
    let member = TestIdentity::from_seed(0x62);
    let moderator = TestIdentity::from_seed(0x63);
    let mod_only = TestIdentity::from_seed(0x64);
    let author = TestIdentity::from_seed(0x65);
    insert_platform_space(&pool, SPACE, &owner.pubkey).await.unwrap();
    insert_channel(&pool, SPACE, GENERAL, "chat", true).await.unwrap();
    insert_channel(&pool, SPACE, STAFF, "chat", false).await.unwrap();
    insert_channel(&pool, SPACE, RANDOM, "chat", false).await.unwrap();
    for who in [&owner, &member, &moderator, &mod_only, &author] {
        add_member(&pool, SPACE, &who.pubkey).await.unwrap();
    }
    insert_role(
        &pool,
        SPACE,
        "cg-member",
        false,
        &["VIEW_CHANNEL", "SEND_MESSAGES"],
        &[&member.pubkey, &moderator.pubkey, &author.pubkey],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE app.space_roles SET is_default = true WHERE id = 'cg-member'")
        .execute(&pool)
        .await
        .unwrap();
    insert_role(&pool, SPACE, "cg-mods", false, &["VIEW_CHANNEL"], &[&moderator.pubkey, &mod_only.pubkey])
        .await
        .unwrap();
    insert_override(&pool, "cg-member", STAFF, "VIEW_CHANNEL", "deny").await.unwrap();
    insert_override(&pool, "cg-mods", STAFF, "VIEW_CHANNEL", "allow").await.unwrap();
    World { db: Db::Pg(pool.clone()), pool, owner, member, moderator, mod_only, author }
}

async fn store(w: &World, kind: i32, channel: Option<&str>, text: &str) -> Event {
    let mut tags = vec![vec!["h".to_string(), SPACE.to_string()]];
    if let Some(ch) = channel {
        tags.push(vec!["channel".to_string(), ch.to_string()]);
    }
    let ev = sign_event(&w.author, kind, tags, text, 1_700_000_000);
    assert!(w.db.store_event(&ev).await.unwrap(), "setup: event not stored");
    ev
}

fn space_filter() -> Filter {
    Filter { h_tags: vec![SPACE.to_string()], ..Default::default() }
}

async fn served_to(w: &World, reader: &TestIdentity) -> Vec<String> {
    let mut ids: Vec<String> = w
        .db
        .query_events_ctx(&space_filter(), &ReadCtx::plain(Some(&reader.pubkey)))
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.id)
        .collect();
    ids.sort();
    ids
}

fn sorted(events: &[&Event]) -> Vec<String> {
    let mut ids: Vec<String> = events.iter().map(|e| e.id.clone()).collect();
    ids.sort();
    ids
}

/// The live check must agree with the SQL on every stored event.
async fn assert_parity(w: &World, reader: &TestIdentity, all: &[&Event]) {
    let limits = w.db.channel_limits(&reader.pubkey).await.unwrap();
    let served = served_to(w, reader).await;
    for ev in all {
        assert_eq!(
            channel_visible(ev, &limits),
            served.contains(&ev.id),
            "live and stored disagree on kind {} tags {:?}",
            ev.kind,
            ev.tags
        );
    }
}

#[tokio::test]
async fn an_everyone_deny_hides_a_channel_and_a_roles_allow_opens_it() {
    let _serial = SERIAL.lock().await;
    let w = world(pool_or_skip!()).await;
    let general = store(&w, 9, Some(GENERAL), "hello").await;
    let staff = store(&w, 9, Some(STAFF), "staff only").await;
    let untagged = store(&w, 9, None, "old client").await;

    let limits = w.db.channel_limits(&w.member.pubkey).await.unwrap();
    assert_eq!(limits.hidden, [STAFF.to_string()].into_iter().collect());
    assert!(limits.hidden_default_spaces.is_empty());
    // The live path's one-statement view agrees with both halves read apart.
    let (memberships, live_limits) = w.db.live_space_view(&w.member.pubkey).await.unwrap();
    assert_eq!(memberships, w.db.members_of(&w.member.pubkey).await.unwrap());
    assert_eq!(live_limits, limits);

    assert_eq!(served_to(&w, &w.member).await, sorted(&[&general, &untagged]));
    assert_eq!(served_to(&w, &w.moderator).await, sorted(&[&general, &staff, &untagged]));
    // Not holding the default role doesn't dodge @everyone, but Mods' allow wins.
    assert_eq!(served_to(&w, &w.mod_only).await, sorted(&[&general, &staff, &untagged]));
    // The owner sees everything with no role at all.
    assert_eq!(w.db.channel_limits(&w.owner.pubkey).await.unwrap(), ChannelLimits::default());
    assert_eq!(served_to(&w, &w.owner).await, sorted(&[&general, &staff, &untagged]));

    for reader in [&w.member, &w.moderator, &w.mod_only, &w.owner] {
        assert_parity(&w, reader, &[&general, &staff, &untagged]).await;
    }
}

#[tokio::test]
async fn untagged_chat_follows_the_default_channel_and_reactions_are_not_gated() {
    let _serial = SERIAL.lock().await;
    let w = world(pool_or_skip!()).await;
    insert_override(&w.pool, "cg-member", GENERAL, "VIEW_CHANNEL", "deny").await.unwrap();
    let general = store(&w, 9, Some(GENERAL), "hello").await;
    let random = store(&w, 9, Some(RANDOM), "random").await;
    let untagged = store(&w, 9, None, "old client").await;
    let poll = store(&w, 1068, None, "poll").await;
    let reaction = store(&w, 7, None, "+").await;
    let empty_tag = {
        let tags = vec![vec!["h".to_string(), SPACE.to_string()], vec!["channel".to_string()]];
        let ev = sign_event(&w.author, 9, tags, "odd", 1_700_000_001);
        assert!(w.db.store_event(&ev).await.unwrap());
        ev
    };

    let limits = w.db.channel_limits(&w.member.pubkey).await.unwrap();
    assert!(limits.hidden.contains(GENERAL));
    assert!(limits.hidden_default_spaces.contains(SPACE));
    // An empty channel tag is untagged (clients file it under the default chat).
    assert_eq!(served_to(&w, &w.member).await, sorted(&[&random, &reaction]));
    assert_parity(&w, &w.member, &[&general, &random, &untagged, &poll, &reaction, &empty_tag]).await;
}

#[tokio::test]
async fn the_ingest_role_and_spaces_without_roles_are_not_limited() {
    let _serial = SERIAL.lock().await;
    let w = world(pool_or_skip!()).await;
    let staff = store(&w, 9, Some(STAFF), "staff only").await;

    let ingest = ReadCtx { serve_all_spaces: true, ..ReadCtx::plain(Some(&w.member.pubkey)) };
    let ids: Vec<String> = w.db.query_events_ctx(&space_filter(), &ingest).await.unwrap().into_iter().map(|e| e.id).collect();
    assert!(ids.contains(&staff.id));

    // A space with channels but no roles at all (legacy): nothing is hidden.
    let other = TestIdentity::from_seed(0x66);
    insert_platform_space(&w.pool, "cg-legacy", &other.pubkey).await.unwrap();
    insert_channel(&w.pool, "cg-legacy", "cg-legacy-chat", "chat", true).await.unwrap();
    add_member(&w.pool, "cg-legacy", &w.member.pubkey).await.unwrap();
    let limits = w.db.channel_limits(&w.member.pubkey).await.unwrap();
    assert!(!limits.hidden.contains("cg-legacy-chat"));
}

#[tokio::test]
async fn a_deleted_channels_history_stays_closed() {
    let _serial = SERIAL.lock().await;
    let w = world(pool_or_skip!()).await;
    let staff = store(&w, 9, Some(STAFF), "staff only").await;
    let random = store(&w, 9, Some(RANDOM), "random").await;
    let general = store(&w, 9, Some(GENERAL), "hello").await;
    // The staff channel is deleted (its overrides go with it), and an event
    // names a channel that only another space has.
    sqlx::query("DELETE FROM app.channel_overrides WHERE channel_id = $1").bind(STAFF).execute(&w.pool).await.unwrap();
    sqlx::query("DELETE FROM app.space_channels WHERE id = $1").bind(STAFF).execute(&w.pool).await.unwrap();
    let other = TestIdentity::from_seed(0x67);
    insert_platform_space(&w.pool, "cg-other", &other.pubkey).await.unwrap();
    insert_channel(&w.pool, "cg-other", "cg-other-chat", "chat", true).await.unwrap();
    let borrowed = store(&w, 9, Some("cg-other-chat"), "wrong space").await;

    let all = [&staff, &random, &general, &borrowed];
    assert_eq!(served_to(&w, &w.member).await, sorted(&[&random, &general]));
    assert_eq!(served_to(&w, &w.moderator).await, sorted(&[&random, &general]));
    // The owner still has the whole record.
    assert_eq!(served_to(&w, &w.owner).await, sorted(&all));
    for reader in [&w.member, &w.moderator, &w.owner] {
        assert_parity(&w, reader, &all).await;
    }

    // Shared into two spaces (music): the one channel tag names a channel of
    // the uploading space only, so it is not judged against the other.
    add_member(&w.pool, "cg-other", &w.member.pubkey).await.unwrap();
    let shared = {
        let tags = vec![
            vec!["h".to_string(), "cg-other".to_string()],
            vec!["h".to_string(), SPACE.to_string()],
            vec!["channel".to_string(), RANDOM.to_string()],
        ];
        let ev = sign_event(&w.author, 31683, tags, "", 1_700_000_002);
        assert!(w.db.store_event(&ev).await.unwrap());
        ev
    };
    assert!(served_to(&w, &w.member).await.contains(&shared.id));
    assert_parity(&w, &w.member, &[&shared]).await;
}

#[tokio::test]
async fn only_channel_overrides_hide_a_channel() {
    let _serial = SERIAL.lock().await;
    let w = world(pool_or_skip!()).await;
    // The space-level VIEW_CHANNEL grant was never enforced; taking it away
    // from @everyone (or a default role seeded with no permissions at all)
    // must not blank the space. Only the staff override still hides.
    sqlx::query("DELETE FROM app.role_permissions WHERE role_id = 'cg-member'")
        .execute(&w.pool)
        .await
        .unwrap();
    let limits = w.db.channel_limits(&w.member.pubkey).await.unwrap();
    assert_eq!(limits.hidden, [STAFF.to_string()].into_iter().collect());
    assert!(limits.hidden_default_spaces.is_empty());
    assert!(w.db.channel_limits(&w.moderator.pubkey).await.unwrap().hidden.is_empty());
}

// ── reading back ────────────────────────────────────────────────────────

/// Someone who joins now, after all that is stored already.
async fn newcomer(w: &World, seed: u8, roles: &[&str]) -> TestIdentity {
    let who = TestIdentity::from_seed(seed);
    add_member(&w.pool, SPACE, &who.pubkey).await.unwrap();
    for role in roles {
        sqlx::query("INSERT INTO app.member_roles (space_id, pubkey, role_id) VALUES ($1, $2, $3)")
            .bind(SPACE)
            .bind(&who.pubkey)
            .bind(role)
            .execute(&w.pool)
            .await
            .unwrap();
    }
    who
}

async fn grant_history(w: &World, role: &str) {
    sqlx::query("INSERT INTO app.role_permissions (role_id, permission) VALUES ($1, 'READ_MESSAGE_HISTORY')")
        .bind(role)
        .execute(&w.pool)
        .await
        .unwrap();
}

/// `cg-member` doesn't have READ_MESSAGE_HISTORY here.
#[tokio::test]
async fn without_the_right_to_read_back_chat_starts_when_you_joined() {
    let _serial = SERIAL.lock().await;
    let w = world(pool_or_skip!()).await;
    let general = store(&w, 9, Some(GENERAL), "before").await;
    let untagged = store(&w, 9, None, "before, untagged").await;
    let poll = store(&w, 1068, Some(RANDOM), "before, a poll").await;
    // Not chat: an article and a reaction are not messages to read back.
    let article = store(&w, 30023, Some(RANDOM), "an article").await;
    let reaction = store(&w, 7, None, "+").await;
    // An encrypted space's chat is chat; the grant of its key is not.
    let sealed = store(&w, 4290, None, "sealed before").await;
    let key_grant = store(&w, 4291, None, "sealed key").await;
    let late = newcomer(&w, 0x71, &["cg-member"]).await;
    // By the relay's clock: these carry the same old date as the ones above.
    let after = store(&w, 9, Some(GENERAL), "after").await;
    let after_untagged = store(&w, 9, None, "after, untagged").await;
    let after_sealed = store(&w, 4290, None, "sealed after").await;

    let theirs = [&article, &reaction, &key_grant, &after, &after_untagged, &after_sealed];
    assert_eq!(served_to(&w, &late).await, sorted(&theirs));
    // Every way to ask for it: by id, by search, by comparing lists of ids.
    let ctx = ReadCtx::plain(Some(&late.pubkey));
    for old in [&general, &untagged, &poll, &sealed] {
        let by_id = Filter { ids: vec![old.id.clone()], ..Default::default() };
        assert!(w.db.query_events_ctx(&by_id, &ctx).await.unwrap().is_empty());
    }
    let search = Filter { search: Some("before".into()), ..space_filter() };
    assert!(w.db.query_events_ctx(&search, &ctx).await.unwrap().is_empty());
    let mut listed: Vec<String> =
        w.db.query_event_ids(&space_filter(), &ctx, 100).await.unwrap().into_iter().map(|(_, id)| id).collect();
    listed.sort();
    assert_eq!(listed, sorted(&theirs));
    // Whoever was there before, and whoever runs the space, has it all.
    let mut all = vec![&general, &untagged, &poll, &sealed];
    all.extend(theirs);
    for reader in [&w.member, &w.author, &w.owner] {
        assert_eq!(served_to(&w, reader).await, sorted(&all));
    }
    // Live, nothing is from before they joined.
    let limits = w.db.channel_limits(&late.pubkey).await.unwrap();
    assert!(channel_visible(&after, &limits) && channel_visible(&after_untagged, &limits));
}

#[tokio::test]
async fn reading_back_is_a_right_of_roles_and_channels() {
    let _serial = SERIAL.lock().await;
    let w = world(pool_or_skip!()).await;
    let general = store(&w, 9, Some(GENERAL), "general").await;
    let untagged = store(&w, 9, None, "untagged").await;
    let random = store(&w, 9, Some(RANDOM), "random").await;
    let member = newcomer(&w, 0x71, &["cg-member"]).await;
    let roleless = newcomer(&w, 0x72, &[]).await;
    let moderator = newcomer(&w, 0x73, &["cg-member", "cg-mods"]).await;
    let mod_only = newcomer(&w, 0x74, &["cg-mods"]).await;
    for who in [&member, &roleless, &moderator, &mod_only] {
        assert!(served_to(&w, who).await.is_empty(), "no role has it yet");
    }

    grant_history(&w, "cg-member").await;
    for who in [&member, &roleless, &moderator] {
        assert_eq!(served_to(&w, who).await, sorted(&[&general, &untagged, &random]), "the Member role has it");
    }
    assert!(served_to(&w, &mod_only).await.is_empty(), "their one role doesn't");

    // Closed in one channel, to all but moderators.
    insert_override(&w.pool, "cg-member", GENERAL, "READ_MESSAGE_HISTORY", "deny").await.unwrap();
    insert_override(&w.pool, "cg-mods", GENERAL, "READ_MESSAGE_HISTORY", "allow").await.unwrap();
    for who in [&member, &roleless] {
        assert_eq!(served_to(&w, who).await, sorted(&[&random]));
    }
    // A channel's setting says nothing about chat that names no channel to
    // the relay: there the right in the space holds.
    let sealed = store(&w, 4290, None, "sealed").await;
    sqlx::query("UPDATE relay.events SET first_seen = now() - interval '1 day' WHERE id = $1")
        .bind(&sealed.id)
        .execute(&w.pool)
        .await
        .unwrap();
    assert!(served_to(&w, &member).await.contains(&sealed.id));
    assert!(!served_to(&w, &mod_only).await.contains(&sealed.id));
    sqlx::query("DELETE FROM relay.events WHERE id = $1").bind(&sealed.id).execute(&w.pool).await.unwrap();
    assert_eq!(served_to(&w, &moderator).await, sorted(&[&general, &untagged, &random]));
    assert_eq!(served_to(&w, &mod_only).await, sorted(&[&general, &untagged]));

    // An admin role reads everything; so does anyone in a space that has no
    // roles to say otherwise.
    insert_role(&w.pool, SPACE, "cg-admin", true, &[], &[&mod_only.pubkey]).await.unwrap();
    assert_eq!(served_to(&w, &mod_only).await, sorted(&[&general, &untagged, &random]));
    sqlx::query("DELETE FROM app.space_roles").execute(&w.pool).await.unwrap();
    assert_eq!(served_to(&w, &roleless).await, sorted(&[&general, &untagged, &random]));
}

// ── live, on the production server path ──────────────────────────────────

mod live {
    use super::*;
    use common::test_db_url;
    use futures::stream::{SplitSink, SplitStream};
    use futures::{SinkExt, StreamExt};
    use std::time::Duration;
    use thewired_relay::config::Config;
    use thewired_relay::server;
    use tokio::time::{sleep, timeout, Instant};
    use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

    type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
    type Tx = SplitSink<Ws, Message>;
    type Rx = SplitStream<Ws>;

    fn now() -> i64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64
    }

    async fn boot(pool: sqlx::PgPool, ingest: &str) -> String {
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let config = Config {
            port,
            database_url: test_db_url(),
            rust_env: "test".to_string(),
            ingest_pubkeys: vec![ingest.to_string()],
            ..Config::default()
        };
        tokio::spawn(async move {
            if let Err(e) = server::run(config, Db::Pg(pool)).await {
                eprintln!("relay server exited: {e}");
            }
        });
        let url = format!("ws://127.0.0.1:{port}");
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
                Ok(_) => return url,
                Err(_) if Instant::now() < deadline => sleep(Duration::from_millis(50)).await,
                Err(e) => panic!("could not connect to {url}: {e}"),
            }
        }
    }

    async fn read_until(rx: &mut Rx, pred: impl Fn(&serde_json::Value) -> bool, t: Duration) -> Option<serde_json::Value> {
        let deadline = Instant::now() + t;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let msg = match timeout(remaining, rx.next()).await {
                Ok(Some(Ok(m))) => m,
                _ => return None,
            };
            if let Message::Text(t) = msg {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&t) {
                    if pred(&v) {
                        return Some(v);
                    }
                }
            }
        }
    }

    fn typ(v: &serde_json::Value) -> &str {
        v.get(0).and_then(|x| x.as_str()).unwrap_or_default()
    }

    /// Connect, AUTH as `who`, and open a live `#h` subscription `sub`.
    async fn reader(url: &str, who: &TestIdentity, sub: &str) -> (Tx, Rx) {
        reader_of(url, who, sub, &[serde_json::json!({ "#h": [SPACE], "since": now() - 5 })]).await
    }

    /// The same with other filters.
    async fn reader_of(url: &str, who: &TestIdentity, sub: &str, filters: &[serde_json::Value]) -> (Tx, Rx) {
        let (ws, _) = connect_async(url).await.expect("connect");
        let (mut tx, mut rx) = ws.split();
        let auth = read_until(&mut rx, |v| typ(v) == "AUTH", Duration::from_secs(5)).await.expect("AUTH challenge");
        let challenge = auth[1].as_str().unwrap().to_string();
        let ev = sign_event(who, 22242, vec![vec!["relay".into(), url.to_string()], vec!["challenge".into(), challenge]], "", now());
        tx.send(Message::Text(format!(r#"["AUTH",{}]"#, serde_json::to_string(&ev).unwrap()).into())).await.unwrap();
        let ok = read_until(&mut rx, |v| typ(v) == "OK", Duration::from_secs(5)).await.expect("OK for AUTH");
        assert_eq!(ok[2].as_bool(), Some(true), "AUTH rejected: {ok}");
        let mut req = vec![serde_json::json!("REQ"), serde_json::json!(sub)];
        req.extend_from_slice(filters);
        tx.send(Message::Text(serde_json::Value::from(req).to_string().into())).await.unwrap();
        read_until(&mut rx, |v| typ(v) == "EOSE", Duration::from_secs(5)).await.expect("EOSE");
        (tx, rx)
    }

    async fn publish(tx: &mut Tx, rx: &mut Rx, ev: &Event) {
        tx.send(Message::Text(format!(r#"["EVENT",{}]"#, serde_json::to_string(ev).unwrap()).into())).await.unwrap();
        let id = ev.id.clone();
        let ok = read_until(rx, |v| typ(v) == "OK" && v[1].as_str() == Some(&id), Duration::from_secs(5))
            .await
            .expect("OK for EVENT");
        assert_eq!(ok[2].as_bool(), Some(true), "publish rejected: {ok}");
    }

    fn chat(author: &TestIdentity, channel: &str, text: &str) -> Event {
        sign_event(
            author,
            9,
            vec![vec!["h".into(), SPACE.into()], vec!["channel".into(), channel.into()]],
            text,
            now(),
        )
    }

    /// The next live EVENT `rx` receives on `sub`, within a short wait.
    async fn next_live(rx: &mut Rx, sub: &str) -> Option<String> {
        read_until(rx, |v| typ(v) == "EVENT" && v[1].as_str() == Some(sub), Duration::from_secs(2))
            .await
            .and_then(|v| v[2]["id"].as_str().map(String::from))
    }

    #[tokio::test]
    async fn live_events_skip_hidden_channels_and_the_nudge_applies_new_rules_at_once() {
        let _serial = SERIAL.lock().await;
        let w = world(pool_or_skip!()).await;
        let ingest = TestIdentity::from_seed(0x6f);
        let url = boot(w.pool.clone(), &ingest.pubkey).await;

        let (mut m_tx, mut m_rx) = reader(&url, &w.member, "m").await;
        let (_mod_tx, mut mod_rx) = reader(&url, &w.moderator, "mod").await;
        let (mut a_tx, mut a_rx) = reader(&url, &w.owner, "a").await;

        // The owner posts: they may anywhere. A staff message reaches the
        // moderator, not the member; the general one after it reaches both (so
        // the member's socket is live).
        let staff = chat(&w.owner, STAFF, "staff only");
        publish(&mut a_tx, &mut a_rx, &staff).await;
        let general = chat(&w.owner, GENERAL, "hello");
        publish(&mut a_tx, &mut a_rx, &general).await;
        assert_eq!(next_live(&mut mod_rx, "mod").await.as_deref(), Some(staff.id.as_str()));
        assert_eq!(next_live(&mut mod_rx, "mod").await.as_deref(), Some(general.id.as_str()));
        assert_eq!(next_live(&mut m_rx, "m").await.as_deref(), Some(general.id.as_str()));

        // #general is hidden from @everyone now. The backend's nudge ends the
        // member's cached limits, well inside the 30 s cache lifetime.
        insert_override(&w.pool, "cg-member", GENERAL, "VIEW_CHANNEL", "deny").await.unwrap();
        let nudge = sign_event(
            &ingest,
            20900,
            vec![vec!["d".into(), SPACE.into()], vec!["what".into(), "roles".into()]],
            "",
            now(),
        );
        let (mut i_tx, mut i_rx) = reader(&url, &ingest, "i").await;
        publish(&mut i_tx, &mut i_rx, &nudge).await;
        let hidden_now = chat(&w.owner, GENERAL, "after the change");
        publish(&mut a_tx, &mut a_rx, &hidden_now).await;
        let random = chat(&w.owner, RANDOM, "random");
        publish(&mut a_tx, &mut a_rx, &random).await;
        // The member's next live chat is #random, not the hidden #general one.
        let mut seen = Vec::new();
        let mut got_random = false;
        while let Some(id) = next_live(&mut m_rx, "m").await {
            if id == random.id {
                got_random = true;
                break;
            }
            seen.push(id);
        }
        assert!(got_random, "the member's socket stopped delivering");
        assert!(!seen.contains(&hidden_now.id), "hidden channel delivered live after the nudge");
        // Stored reads agree.
        let _ = m_tx.send(Message::Close(None)).await;
        assert!(!served_to(&w, &w.member).await.contains(&hidden_now.id));
    }
    /// Someone who joins while connected is never sent a hidden channel live.
    /// The live path judges space events with memberships and channel limits
    /// read in one statement; read on separate clocks, the membership set
    /// could learn of the join while the limits (read before it) still knew
    /// nothing of the space, and #staff passed for up to 30 s.
    #[tokio::test]
    async fn a_member_who_joins_while_connected_never_gets_hidden_channels_live() {
        let _serial = SERIAL.lock().await;
        let w = world(pool_or_skip!()).await;
        let ingest = TestIdentity::from_seed(0x6f);
        let url = boot(w.pool.clone(), &ingest.pubkey).await;
        let newcomer = TestIdentity::from_seed(0x68);

        // Not a member yet when they AUTH.
        let t0 = Instant::now();
        let (_n_tx, mut n_rx) = reader(&url, &newcomer, "n").await;
        let (mut a_tx, mut a_rx) = reader(&url, &w.owner, "a").await;
        let (mut i_tx, mut i_rx) = reader(&url, &ingest, "i").await;

        // A space event passes the socket 8 s later: its space view is read
        // now (member of nothing).
        sleep(Duration::from_secs(8)).await;
        let first = chat(&w.owner, GENERAL, "before the join");
        publish(&mut a_tx, &mut a_rx, &first).await;
        let t1 = Instant::now();
        assert_eq!(next_live(&mut n_rx, "n").await, None, "a non-member was sent a space event");

        // They join: member row, default role, the backend's nudge.
        add_member(&w.pool, SPACE, &newcomer.pubkey).await.unwrap();
        sqlx::query("INSERT INTO app.member_roles (space_id, pubkey, role_id) VALUES ($1, $2, 'cg-member')")
            .bind(SPACE)
            .bind(&newcomer.pubkey)
            .execute(&w.pool)
            .await
            .unwrap();
        let nudge = sign_event(
            &ingest,
            20900,
            vec![vec!["d".into(), SPACE.into()], vec!["what".into(), "members".into()]],
            "",
            now(),
        );
        publish(&mut i_tx, &mut i_rx, &nudge).await;
        let (memberships, limits) = w.db.live_space_view(&newcomer.pubkey).await.unwrap();
        assert!(memberships.contains(SPACE) && limits.hidden.contains(STAFF), "setup: #staff hidden from the newcomer");

        // 30 s after AUTH, inside 30 s of the view: where the two caches used
        // to disagree.
        tokio::time::sleep_until(t0 + Duration::from_secs(31)).await;
        let staff = chat(&w.owner, STAFF, "staff only, after the join");
        publish(&mut a_tx, &mut a_rx, &staff).await;
        assert_eq!(next_live(&mut n_rx, "n").await, None, "a hidden channel was sent live to a new member");

        // Once the view is re-read the join applies: #general arrives, #staff doesn't.
        tokio::time::sleep_until(t1 + Duration::from_secs(31)).await;
        let staff_later = chat(&w.owner, STAFF, "staff only, later");
        publish(&mut a_tx, &mut a_rx, &staff_later).await;
        let general = chat(&w.owner, GENERAL, "general, later");
        publish(&mut a_tx, &mut a_rx, &general).await;
        assert_eq!(next_live(&mut n_rx, "n").await.as_deref(), Some(general.id.as_str()));
    }

    /// A join or a removal in a relay group counts from the next event on. The
    /// socket's space view is otherwise re-read only every 30 s, and nothing
    /// tells it about these groups: the backend's nudge is for its own spaces.
    #[tokio::test]
    async fn joining_and_being_removed_from_a_relay_group_count_at_once() {
        const GROUP: &str = "cg-native";
        let _serial = SERIAL.lock().await;
        let w = world(pool_or_skip!()).await;
        let url = boot(w.pool.clone(), &TestIdentity::from_seed(0x6f).pubkey).await;
        let (admin, guest) = (TestIdentity::from_seed(0x69), TestIdentity::from_seed(0x6a));
        // The guest also follows the admin's public notes: they mark the end
        // of what a step can have sent, so nothing has to wait for silence.
        let filters = [
            serde_json::json!({ "#h": [GROUP], "since": now() - 5 }),
            serde_json::json!({ "kinds": [1], "authors": [admin.pubkey] }),
        ];
        let (mut a_tx, mut a_rx) = reader_of(&url, &admin, "a", &filters).await;
        let (mut g_tx, mut g_rx) = reader_of(&url, &guest, "g", &filters).await;
        let h = |extra: &[&str]| {
            let mut tags = vec![vec!["h".to_string(), GROUP.to_string()]];
            if !extra.is_empty() {
                tags.push(extra.iter().map(|x| x.to_string()).collect());
            }
            tags
        };
        let say = |text: &str| sign_event(&admin, 9, h(&[]), text, now());
        /// What the guest was sent up to the marker, as (id, kind).
        async fn sent_until(rx: &mut Rx, marker: &str) -> Vec<(String, i64)> {
            let mut out = Vec::new();
            loop {
                let v = read_until(rx, |v| typ(v) == "EVENT", Duration::from_secs(5)).await.expect("the marker");
                let id = v[2]["id"].as_str().unwrap().to_string();
                if id == marker {
                    return out;
                }
                out.push((id, v[2]["kind"].as_i64().unwrap()));
            }
        }
        let kinds = |sent: &[(String, i64)]| sent.iter().map(|(_, k)| *k).collect::<Vec<_>>();

        publish(&mut a_tx, &mut a_rx, &sign_event(&admin, 9007, h(&[]), "group", now())).await;
        sqlx::query("UPDATE relay.groups SET is_private = true WHERE group_id = $1")
            .bind(GROUP)
            .execute(&w.pool)
            .await
            .unwrap();

        // Before: nothing of it. This also makes the socket read its view.
        publish(&mut a_tx, &mut a_rx, &say("members only")).await;
        let mark = sign_event(&admin, 1, vec![], "one", now());
        publish(&mut a_tx, &mut a_rx, &mark).await;
        assert!(!kinds(&sent_until(&mut g_rx, &mark.id).await).contains(&9), "someone outside got a group message");

        // They join: the member list that names them, and the next message.
        publish(&mut g_tx, &mut g_rx, &sign_event(&guest, 9021, h(&[]), "", now())).await;
        let hello = say("hello");
        publish(&mut a_tx, &mut a_rx, &hello).await;
        let mark = sign_event(&admin, 1, vec![], "two", now());
        publish(&mut a_tx, &mut a_rx, &mark).await;
        let sent = sent_until(&mut g_rx, &mark.id).await;
        assert!(kinds(&sent).contains(&39002), "the new member list: {sent:?}");
        assert!(sent.iter().any(|(id, _)| *id == hello.id), "the first message after joining: {sent:?}");

        // They are removed: they are told so, and that is the last of it.
        let removal = sign_event(&admin, 9001, h(&["p", &guest.pubkey]), "", now());
        publish(&mut a_tx, &mut a_rx, &removal).await;
        publish(&mut a_tx, &mut a_rx, &say("without them")).await;
        let mark = sign_event(&admin, 1, vec![], "three", now());
        publish(&mut a_tx, &mut a_rx, &mark).await;
        assert_eq!(sent_until(&mut g_rx, &mark.id).await, vec![(removal.id.clone(), 9001)]);
    }
}
