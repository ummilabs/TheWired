//! DB-backed tests for what a space's moderators can do to someone, as the
//! relay enforces it: a ban holds against every membership row and every way
//! back in, a mute stops posting (in the space or in one channel) and nothing
//! else, and a mention does not hand a space message to someone outside it.
//! Plus the operator tiers where the author can't be read off the event:
//! direct messages, which are signed by throwaway keys.
//!
//! Needs the test Postgres (`pnpm dev:infra`); skips with a warning otherwise.

mod common;

use common::{
    add_member, insert_ban, insert_channel, insert_platform_space, insert_role, insert_space, make_app_state,
    setup_test_pool, sign_event, TestIdentity,
};
use sqlx::PgPool;
use std::collections::HashSet;
use std::sync::Arc;
use thewired_relay::nostr::event::Event;
use thewired_relay::protocol::handler::handle_message;
use thewired_relay::protocol::subscription::SubscriptionManager;
use thewired_relay::server::AppState;
use tokio::sync::Mutex;

const SPACE: &str = "mod-space";
const GENERAL: &str = "mod-general";
const RANDOM: &str = "mod-random";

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

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

/// One client connection, optionally signed in.
struct Conn {
    subs: Arc<Mutex<SubscriptionManager>>,
    authed: Option<String>,
    memberships: HashSet<String>,
}

impl Conn {
    fn new(authed: Option<&str>) -> Self {
        Conn {
            subs: Arc::new(Mutex::new(SubscriptionManager::new())),
            authed: authed.map(str::to_string),
            memberships: HashSet::new(),
        }
    }

    async fn send(&mut self, relay: &Relay, msg: &str) -> Vec<serde_json::Value> {
        let live = &relay.state.broadcast_tx;
        handle_message(msg, &relay.state, &self.subs, &mut self.authed, &mut self.memberships, "c", live)
            .await
            .into_iter()
            .map(|r| serde_json::from_str(&r).expect("json frame"))
            .collect()
    }

    /// Publish and return `(accepted, message)`.
    async fn publish(&mut self, relay: &Relay, ev: &Event) -> (bool, String) {
        let msg = format!(r#"["EVENT",{}]"#, serde_json::to_string(ev).unwrap());
        let ok = self.send(relay, &msg).await.into_iter().next().expect("OK frame");
        assert_eq!(ok[0], "OK", "{ok}");
        (ok[2].as_bool().unwrap(), ok[3].as_str().unwrap_or_default().to_string())
    }

    /// The ids a filter returns.
    async fn read(&mut self, relay: &Relay, filter: &str) -> Vec<String> {
        self.send(relay, &format!(r#"["REQ","r",{filter}]"#))
            .await
            .iter()
            .filter(|f| f[0] == "EVENT")
            .map(|f| f[2]["id"].as_str().unwrap().to_string())
            .collect()
    }
}

struct Relay {
    state: Arc<AppState>,
    pool: PgPool,
}

fn relay(pool: PgPool) -> Relay {
    let (state, _) = make_app_state(pool.clone());
    Relay { state, pool }
}

/// A platform space with two chat channels (`general` is the default) and the
/// given members.
async fn space(pool: &PgPool, owner: &TestIdentity, members: &[&TestIdentity]) {
    insert_platform_space(pool, SPACE, &owner.pubkey).await.unwrap();
    insert_channel(pool, SPACE, GENERAL, "chat", true).await.unwrap();
    insert_channel(pool, SPACE, RANDOM, "chat", false).await.unwrap();
    for who in std::iter::once(&owner).chain(members) {
        add_member(pool, SPACE, &who.pubkey).await.unwrap();
    }
}

async fn mute(pool: &PgPool, who: &TestIdentity, channel: Option<&str>, expires_at: i64) {
    sqlx::query(
        "INSERT INTO app.timed_mutes (id, space_id, pubkey, channel_id, muted_by, expires_at) \
         VALUES ($1, $2, $3, $4, 'mod', $5)",
    )
    .bind(format!("mute-{}-{expires_at}-{channel:?}", who.pubkey))
    .bind(SPACE)
    .bind(&who.pubkey)
    .bind(channel)
    .bind(expires_at)
    .execute(pool)
    .await
    .unwrap();
}

async fn act_on(pool: &PgPool, who: &TestIdentity, mode: &str) {
    sqlx::query("INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by, mode) VALUES ($1, 'admin', $2)")
        .bind(&who.pubkey)
        .bind(mode)
        .execute(pool)
        .await
        .unwrap();
}

/// What the backend's takedown does: the row goes, a copy stays with the
/// tombstone.
async fn take_down(pool: &PgPool, ev: &Event) {
    sqlx::query("DELETE FROM relay.events WHERE id = $1").bind(&ev.id).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO relay.tombstones (event_id, pubkey, kind, event, removed_by) VALUES ($1, $2, $3, $4, 'admin')")
        .bind(&ev.id)
        .bind(&ev.pubkey)
        .bind(ev.kind)
        .bind(serde_json::to_value(ev).unwrap())
        .execute(pool)
        .await
        .unwrap();
}

/// What its restore does before it re-publishes the copy, `ago` in Postgres'
/// words ("0 seconds").
async fn put_back(pool: &PgPool, ev: &Event, ago: &str) {
    sqlx::query("UPDATE relay.tombstones SET restored_at = NOW() - $2::interval, restored_by = 'admin' WHERE event_id = $1")
        .bind(&ev.id)
        .bind(ago)
        .execute(pool)
        .await
        .unwrap();
}

async fn stored(pool: &PgPool, id: &str) -> bool {
    let row: Option<(i32,)> =
        sqlx::query_as("SELECT 1 FROM relay.events WHERE id = $1").bind(id).fetch_optional(pool).await.unwrap();
    row.is_some()
}

/// An event in the space, tagged into `channel` when given.
fn post(who: &TestIdentity, kind: i32, channel: Option<&str>, extra: Vec<Vec<String>>, text: &str) -> Event {
    let mut tags = vec![vec!["h".to_string(), SPACE.to_string()]];
    if let Some(ch) = channel {
        tags.push(vec!["channel".into(), ch.into()]);
    }
    tags.extend(extra);
    sign_event(who, kind, tags, text, now())
}

fn p(who: &TestIdentity) -> Vec<String> {
    vec!["p".into(), who.pubkey.clone()]
}

// ── bans ────────────────────────────────────────────────────────────────

/// The backend deletes its own membership row on a ban, but not the relay's
/// (`relay.group_members`), and a leftover row in either must not matter.
#[tokio::test]
async fn a_ban_holds_whatever_membership_rows_are_left() {
    let pool = pool_or_skip!();
    let (owner, eve) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2));
    space(&pool, &owner, &[&eve]).await;
    let r = relay(pool);
    let mut as_owner = Conn::new(Some(&owner.pubkey));
    let mut as_eve = Conn::new(Some(&eve.pubkey));
    let hello = post(&owner, 9, Some(GENERAL), vec![], "members only");
    assert!(as_owner.publish(&r, &hello).await.0);
    let filter = format!(r##"{{"kinds":[9],"#h":["{SPACE}"]}}"##);
    assert_eq!(as_eve.read(&r, &filter).await, vec![hello.id.clone()], "a member reads it");

    // Both rows stay; only the ban is added.
    sqlx::query("INSERT INTO relay.groups (group_id, name) VALUES ($1, $1)").bind(SPACE).execute(&r.pool).await.unwrap();
    sqlx::query("INSERT INTO relay.group_members (group_id, pubkey) VALUES ($1, $2)")
        .bind(SPACE)
        .bind(&eve.pubkey)
        .execute(&r.pool)
        .await
        .unwrap();
    insert_ban(&r.pool, SPACE, &eve.pubkey, None).await.unwrap();

    assert!(as_eve.read(&r, &filter).await.is_empty(), "stored events are closed to them");
    let (members, _) = r.state.pool.live_space_view(&eve.pubkey).await.unwrap();
    assert!(members.is_empty(), "and so are live ones");
    let (ok, why) = as_eve.publish(&r, &post(&eve, 9, Some(GENERAL), vec![], "still here")).await;
    assert!(!ok);
    assert!(why.starts_with("auth-required:") && why.contains("not a member"), "older clients read this: {why}");
    assert!(why.contains("banned"), "{why}");

    // Nobody else is affected.
    assert_eq!(as_owner.read(&r, &filter).await, vec![hello.id]);
}

#[tokio::test]
async fn a_timed_ban_ends_by_itself() {
    let pool = pool_or_skip!();
    let (owner, eve) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2));
    space(&pool, &owner, &[&eve]).await;
    let r = relay(pool);
    let mut as_eve = Conn::new(Some(&eve.pubkey));

    insert_ban(&r.pool, SPACE, &eve.pubkey, Some(now() + 60)).await.unwrap();
    assert!(!as_eve.publish(&r, &post(&eve, 9, None, vec![], "a")).await.0);
    sqlx::query("UPDATE app.bans SET expires_at = $1").bind(now() - 1).execute(&r.pool).await.unwrap();
    let (ok, why) = as_eve.publish(&r, &post(&eve, 9, None, vec![], "b")).await;
    assert!(ok, "{why}");
}

/// A relay group with the same id as a banning space is another door in.
#[tokio::test]
async fn a_banned_account_cannot_rejoin_and_an_admin_cannot_add_it_by_accident() {
    let pool = pool_or_skip!();
    let (admin, eve, bob) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2), TestIdentity::from_seed(3));
    insert_space(&pool, SPACE).await.unwrap();
    sqlx::query("INSERT INTO relay.group_roles (group_id, pubkey, role) VALUES ($1, $2, 'admin')")
        .bind(SPACE)
        .bind(&admin.pubkey)
        .execute(&pool)
        .await
        .unwrap();
    insert_ban(&pool, SPACE, &eve.pubkey, None).await.unwrap();
    let r = relay(pool);

    let (ok, why) = Conn::new(Some(&eve.pubkey)).publish(&r, &post(&eve, 9021, None, vec![], "")).await;
    assert!(!ok, "a join request must be refused");
    assert!(why.contains("banned"), "{why}");
    let mut as_admin = Conn::new(Some(&admin.pubkey));
    // One banned name refuses the whole request, so nobody is half-added.
    let (ok, why) = as_admin.publish(&r, &post(&admin, 9000, None, vec![p(&bob), p(&eve)], "")).await;
    assert!(!ok, "adding them back must be refused");
    assert!(why.contains("banned"), "{why}");
    let count = "SELECT count(*) FROM relay.group_members WHERE group_id = $1";
    let (n,): (i64,) = sqlx::query_as(count).bind(SPACE).fetch_one(&r.pool).await.unwrap();
    assert_eq!(n, 0);

    // Someone who isn't banned gets in both ways.
    let (ok, why) = as_admin.publish(&r, &post(&admin, 9000, None, vec![p(&bob)], "")).await;
    assert!(ok, "{why}");
}

// ── mutes ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_muted_member_reads_but_posts_nothing() {
    let pool = pool_or_skip!();
    let (owner, eve) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2));
    space(&pool, &owner, &[&eve]).await;
    let until = now() + 600;
    mute(&pool, &eve, None, until).await;
    let r = relay(pool);
    let mut as_eve = Conn::new(Some(&eve.pubkey));
    let hello = post(&owner, 9, Some(GENERAL), vec![], "hi");
    assert!(Conn::new(Some(&owner.pubkey)).publish(&r, &hello).await.0, "others post as before");

    // Chat, reactions, notes, photos, videos, comments, articles, polls, and
    // the ones that are never stored (typing and the like).
    for kind in [9, 7, 1, 20, 22, 1111, 30023, 1068, 20001] {
        let ev = post(&eve, kind, Some(GENERAL), vec![vec!["d".into(), "x".into()]], "nope");
        let (ok, why) = as_eve.publish(&r, &ev).await;
        assert!(!ok, "kind {kind} got through");
        assert_eq!(why, format!("restricted: you are muted in this space until {until}"), "kind {kind}");
        assert!(!stored(&r.pool, &ev.id).await, "kind {kind} was stored");
    }

    // They still read, take back what they said, and report.
    let filter = format!(r##"{{"kinds":[9],"#h":["{SPACE}"]}}"##);
    assert_eq!(as_eve.read(&r, &filter).await, vec![hello.id.clone()]);
    for (kind, tags) in [(5, vec![vec!["e".to_string(), hello.id.clone()]]), (1984, vec![p(&owner)])] {
        let (ok, why) = as_eve.publish(&r, &post(&eve, kind, None, tags, "")).await;
        assert!(ok, "kind {kind}: {why}");
    }
    // Outside the space nothing changes.
    let (ok, why) = as_eve.publish(&r, &sign_event(&eve, 1, vec![], "my own profile", now())).await;
    assert!(ok, "{why}");
}

#[tokio::test]
async fn a_channel_mute_covers_that_channel_only() {
    let pool = pool_or_skip!();
    let (owner, eve) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2));
    space(&pool, &owner, &[&eve]).await;
    mute(&pool, &eve, Some(GENERAL), now() + 600).await;
    let r = relay(pool);
    let mut as_eve = Conn::new(Some(&eve.pubkey));

    assert!(!as_eve.publish(&r, &post(&eve, 9, Some(GENERAL), vec![], "a")).await.0, "in the muted channel");
    // An older client doesn't name the channel; its chat is filed under the default one.
    assert!(!as_eve.publish(&r, &post(&eve, 9, None, vec![], "b")).await.0, "untagged chat");
    let (ok, why) = as_eve.publish(&r, &post(&eve, 9, Some(RANDOM), vec![], "c")).await;
    assert!(ok, "another channel: {why}");
}

/// The apps put the space on a reaction or a vote, but not the channel: it is
/// where the message is that it answers.
#[tokio::test]
async fn a_channel_mute_covers_reactions_and_votes_there() {
    let pool = pool_or_skip!();
    let (owner, eve) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2));
    space(&pool, &owner, &[&eve]).await;
    let until = now() + 600;
    mute(&pool, &eve, Some(GENERAL), until).await;
    let r = relay(pool);
    let (mut as_owner, mut as_eve) = (Conn::new(Some(&owner.pubkey)), Conn::new(Some(&eve.pubkey)));
    let (here, untagged, poll, elsewhere) = (
        post(&owner, 9, Some(GENERAL), vec![], "here"),
        post(&owner, 9, None, vec![], "an older client"),
        post(&owner, 1068, Some(GENERAL), vec![], "a poll"),
        post(&owner, 9, Some(RANDOM), vec![], "elsewhere"),
    );
    for ev in [&here, &untagged, &poll, &elsewhere] {
        assert!(as_owner.publish(&r, ev).await.0);
    }
    let answer = |kind: i32, to: &str, text: &str| post(&eve, kind, None, vec![vec!["e".into(), to.into()]], text);

    for (what, ev) in [
        ("a reaction", answer(7, &here.id, "+")),
        ("a reaction to an untagged message", answer(7, &untagged.id, "+")),
        ("a vote", answer(1018, &poll.id, "")),
    ] {
        let (ok, why) = as_eve.publish(&r, &ev).await;
        assert!(!ok, "{what} got through");
        assert_eq!(why, format!("restricted: you are muted in this space until {until}"), "{what}");
    }
    // Naming another channel doesn't move it there.
    for kind in [7, 1018] {
        let to = if kind == 7 { &here.id } else { &poll.id };
        let ev = post(&eve, kind, Some(RANDOM), vec![vec!["e".into(), to.clone()]], "+");
        assert!(!as_eve.publish(&r, &ev).await.0, "a kind {kind} that names another channel");
    }
    // Somewhere else, or to something the relay doesn't hold.
    for (what, ev) in [("another channel", answer(7, &elsewhere.id, "+")), ("unknown", answer(7, &"9".repeat(64), "+"))] {
        let (ok, why) = as_eve.publish(&r, &ev).await;
        assert!(ok, "{what}: {why}");
    }
    // Anyone who isn't muted there reacts as before.
    let (ok, why) = as_owner.publish(&r, &post(&owner, 7, None, vec![vec!["e".into(), here.id.clone()]], "+")).await;
    assert!(ok, "{why}");
}

/// A moderator who is muted can't use their tools either: the backend drops
/// every permission but reading, and the relay's delete has to agree.
#[tokio::test]
async fn a_muted_moderator_cannot_delete_other_peoples_messages() {
    let pool = pool_or_skip!();
    let (owner, mia, bob) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2), TestIdentity::from_seed(3));
    space(&pool, &owner, &[&mia, &bob]).await;
    insert_role(&pool, SPACE, "mods", false, &["MANAGE_MESSAGES"], &[&mia.pubkey]).await.unwrap();
    let r = relay(pool);
    let (mut as_mia, mut as_bob) = (Conn::new(Some(&mia.pubkey)), Conn::new(Some(&bob.pubkey)));
    let remove = |target: &Event, salt: &str| post(&mia, 9005, None, vec![vec!["e".into(), target.id.clone()]], salt);

    let (first, second, third) = (
        post(&bob, 9, Some(GENERAL), vec![], "one"),
        post(&bob, 9, Some(RANDOM), vec![], "two"),
        post(&bob, 9, Some(GENERAL), vec![], "three"),
    );
    for ev in [&first, &second, &third] {
        assert!(as_bob.publish(&r, ev).await.0);
    }

    // Muted in #random: that channel only.
    mute(&r.pool, &mia, Some(RANDOM), now() + 600).await;
    assert!(!as_mia.publish(&r, &remove(&second, "a")).await.0, "deleted where they are muted");
    assert!(stored(&r.pool, &second.id).await);
    let (ok, why) = as_mia.publish(&r, &remove(&first, "b")).await;
    assert!(ok, "{why}");

    // Muted everywhere: nowhere.
    mute(&r.pool, &mia, None, now() + 600).await;
    assert!(!as_mia.publish(&r, &remove(&third, "c")).await.0);
    assert!(stored(&r.pool, &third.id).await);

    // Over: as before.
    sqlx::query("UPDATE app.timed_mutes SET expires_at = $1").bind(now() - 1).execute(&r.pool).await.unwrap();
    let (ok, why) = as_mia.publish(&r, &remove(&third, "d")).await;
    assert!(ok, "{why}");
    assert!(!stored(&r.pool, &third.id).await);
}

#[tokio::test]
async fn the_longest_mute_counts_and_expired_ones_do_not() {
    let pool = pool_or_skip!();
    let (owner, eve) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2));
    space(&pool, &owner, &[&eve]).await;
    let t = now();
    mute(&pool, &eve, None, t - 5).await;
    let r = relay(pool);
    let mut as_eve = Conn::new(Some(&eve.pubkey));
    let (ok, why) = as_eve.publish(&r, &post(&eve, 9, None, vec![], "expired")).await;
    assert!(ok, "{why}");

    mute(&r.pool, &eve, None, t + 60).await;
    mute(&r.pool, &eve, Some(GENERAL), t + 600).await;
    let (_, why) = as_eve.publish(&r, &post(&eve, 9, Some(GENERAL), vec![], "x")).await;
    assert!(why.ends_with(&(t + 600).to_string()), "{why}");
    let (_, why) = as_eve.publish(&r, &post(&eve, 9, Some(RANDOM), vec![], "y")).await;
    assert!(why.ends_with(&(t + 60).to_string()), "{why}");
}

// ── mentions ────────────────────────────────────────────────────────────

/// A `p` tag on a chat message says who it talks about. It used to open the
/// message to that person whether or not they were in the space, so someone
/// who was banned kept receiving every message that mentioned them.
#[tokio::test]
async fn a_mention_does_not_open_a_space_message_to_an_outsider() {
    let pool = pool_or_skip!();
    let (owner, eve) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2));
    space(&pool, &owner, &[&eve]).await;
    let r = relay(pool);
    let mut as_owner = Conn::new(Some(&owner.pubkey));
    let about_eve = post(&owner, 9, Some(GENERAL), vec![p(&eve)], "about @eve");
    let reaction = post(&owner, 7, Some(GENERAL), vec![p(&eve), vec!["e".into(), about_eve.id.clone()]], "+");
    assert!(as_owner.publish(&r, &about_eve).await.0);
    assert!(as_owner.publish(&r, &reaction).await.0);

    let mut as_eve = Conn::new(Some(&eve.pubkey));
    let about_me = format!(r##"{{"kinds":[7,9],"#p":["{}"]}}"##, eve.pubkey);
    assert_eq!(as_eve.read(&r, &about_me).await.len(), 2, "a member sees both");

    sqlx::query("DELETE FROM app.space_members WHERE pubkey = $1").bind(&eve.pubkey).execute(&r.pool).await.unwrap();
    assert!(as_eve.read(&r, &about_me).await.is_empty(), "someone removed sees neither");
    let by_id = format!(r#"{{"ids":["{}"]}}"#, about_eve.id);
    assert!(as_eve.read(&r, &by_id).await.is_empty(), "nor by asking for it by id");
}

/// The same for every other kind that can name someone, but for the few that
/// are shared by name: a release, a space key, and the removal itself.
#[tokio::test]
async fn being_named_opens_a_space_event_only_where_it_is_shared_by_name() {
    let pool = pool_or_skip!();
    let (owner, eve) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2));
    space(&pool, &owner, &[]).await;
    let r = relay(pool);
    let mut as_eve = Conn::new(Some(&eve.pubkey));
    for (kind, opens) in [
        (31683, true), (33123, true), (30119, true), (4291, true), (9001, true),
        (1063, false), (9000, false), (9735, false), (30311, false), (30312, false), (31686, false), (39002, false),
    ] {
        let event = post(&owner, kind, None, vec![p(&eve), vec!["d".into(), kind.to_string()]], "names eve");
        assert!(r.state.pool.store_event(&event).await.unwrap());
        let by_id = format!(r#"{{"ids":["{}"]}}"#, event.id);
        assert_eq!(!as_eve.read(&r, &by_id).await.is_empty(), opens, "kind {kind}");
    }
}

// ── operator tiers and direct messages ──────────────────────────────────

/// A gift wrap to `to`, signed by a throwaway key.
fn wrap(to: &TestIdentity, seed: u8) -> Event {
    sign_event(&TestIdentity::from_seed(seed), 1059, vec![p(to)], "sealed", now())
}

#[tokio::test]
async fn a_suspended_account_cannot_send_direct_messages_from_its_own_session() {
    let pool = pool_or_skip!();
    let (eve, bob) = (TestIdentity::from_seed(2), TestIdentity::from_seed(3));
    act_on(&pool, &eve, "suspended").await;
    let r = relay(pool);

    let dm = wrap(&bob, 0x41);
    let (ok, why) = Conn::new(Some(&eve.pubkey)).publish(&r, &dm).await;
    assert!(!ok);
    assert!(why.starts_with("blocked:"), "{why}");
    assert!(!stored(&r.pool, &dm.id).await);
    // Anyone else's go through.
    let (ok, why) = Conn::new(Some(&bob.pubkey)).publish(&r, &wrap(&eve, 0x42)).await;
    assert!(ok, "{why}");
}

/// A shadowed account must not be able to tell, so its messages are answered
/// like any other and its own copy is kept.
#[tokio::test]
async fn a_shadowed_accounts_direct_messages_reach_only_itself() {
    let pool = pool_or_skip!();
    let (eve, bob) = (TestIdentity::from_seed(2), TestIdentity::from_seed(3));
    act_on(&pool, &eve, "shadowed").await;
    let r = relay(pool);
    let mut as_eve = Conn::new(Some(&eve.pubkey));

    let (to_bob, own_copy) = (wrap(&bob, 0x41), wrap(&eve, 0x42));
    assert_eq!(as_eve.publish(&r, &to_bob).await, (true, String::new()));
    assert_eq!(as_eve.publish(&r, &own_copy).await, (true, String::new()));
    assert!(!stored(&r.pool, &to_bob.id).await, "bob never gets it");
    assert!(stored(&r.pool, &own_copy.id).await, "eve's other devices show it as sent");
    // Sent again, both are answered alike.
    for ev in [&to_bob, &own_copy] {
        assert_eq!(as_eve.publish(&r, ev).await, (true, "duplicate:".to_string()));
    }
    // Naming herself first doesn't make a message to bob her own copy.
    let to_both = sign_event(&TestIdentity::from_seed(0x44), 1059, vec![p(&eve), p(&bob)], "sealed", now());
    assert!(as_eve.publish(&r, &to_both).await.0);
    assert!(!stored(&r.pool, &to_both.id).await);
    // The answer to a broken event is the honest one, as for anyone.
    let mut forged = wrap(&bob, 0x43);
    forged.content = "changed".into();
    assert!(!as_eve.publish(&r, &forged).await.0);
}

/// What a shadowed account writes reaches nobody, but the space it moderates
/// still works: a message it deletes is gone, so everyone has to hear of it.
#[tokio::test]
async fn a_shadowed_moderators_delete_is_seen_by_everyone() {
    let pool = pool_or_skip!();
    let (owner, mia, bob) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2), TestIdentity::from_seed(3));
    space(&pool, &owner, &[&mia, &bob]).await;
    insert_role(&pool, SPACE, "mods", false, &["MANAGE_MESSAGES", "SEND_MESSAGES"], &[&mia.pubkey]).await.unwrap();
    act_on(&pool, &mia, "shadowed").await;
    let r = relay(pool);
    let (mut as_mia, mut as_bob) = (Conn::new(Some(&mia.pubkey)), Conn::new(Some(&bob.pubkey)));
    let spam = post(&bob, 9, Some(GENERAL), vec![], "spam");
    let words = post(&mia, 9, Some(GENERAL), vec![], "nobody reads this");
    let remove = post(&mia, 9005, None, vec![vec!["e".into(), spam.id.clone()]], "");
    assert!(as_bob.publish(&r, &spam).await.0);
    assert!(as_mia.publish(&r, &words).await.0);

    let mut live = r.state.broadcast_tx.subscribe();
    let (ok, why) = as_mia.publish(&r, &remove).await;
    assert!(ok, "{why}");
    assert!(!stored(&r.pool, &spam.id).await);
    assert_eq!(live.try_recv().expect("sent to live subscribers").id, remove.id);

    let filter = format!(r##"{{"kinds":[9,9005],"#h":["{SPACE}"]}}"##);
    assert_eq!(as_bob.read(&r, &filter).await, vec![remove.id.clone()], "the delete, not the words");
}

// ── undoing a takedown ──────────────────────────────────────────────────

/// The backend puts a removed post back by publishing the kept copy. It was
/// let in once: that its author has since been muted, banned, removed from the
/// space or suspended must not keep the operator from undoing the takedown.
#[tokio::test]
async fn a_post_the_operator_puts_back_is_let_in_whatever_became_of_its_author() {
    let pool = pool_or_skip!();
    let owner = TestIdentity::from_seed(1);
    let people: Vec<TestIdentity> = (2..=5).map(TestIdentity::from_seed).collect();
    let [muted, banned, gone, suspended] = &people[..] else { unreachable!() };
    space(&pool, &owner, &[muted, banned, gone, suspended]).await;
    let r = relay(pool);
    let mut backend = Conn::new(None);
    let posts: Vec<Event> = people.iter().map(|who| post(who, 9, Some(GENERAL), vec![], "said once")).collect();
    for ev in &posts {
        assert!(backend.publish(&r, ev).await.0);
        take_down(&r.pool, ev).await;
    }

    mute(&r.pool, muted, None, now() + 3600).await;
    insert_ban(&r.pool, SPACE, &banned.pubkey, None).await.unwrap();
    for out in [banned, gone] {
        sqlx::query("DELETE FROM app.space_members WHERE space_id = $1 AND pubkey = $2")
            .bind(SPACE)
            .bind(&out.pubkey)
            .execute(&r.pool)
            .await
            .unwrap();
    }
    act_on(&r.pool, suspended, "suspended").await;

    for ev in &posts {
        let (ok, why) = backend.publish(&r, ev).await;
        assert!(!ok && why.contains("removed by the relay operator"), "down until it is put back: {why}");
        put_back(&r.pool, ev, "0 seconds").await;
        let (ok, why) = backend.publish(&r, ev).await;
        assert!(ok, "{why}");
        assert!(stored(&r.pool, &ev.id).await);
    }
    // Back in place, but a suspended author's posts stay out of sight.
    assert!(r.state.is_shadowed_for(&suspended.pubkey, None));
    assert!(!r.state.is_shadowed_for(&muted.pubkey, None));

    // It lets that one event in, not its author.
    for who in &people {
        let (ok, _) = backend.publish(&r, &post(who, 9, Some(GENERAL), vec![], "and again")).await;
        assert!(!ok);
    }
}

/// Only while it is being put back, and never past a deletion.
#[tokio::test]
async fn a_post_put_back_earlier_is_a_post_like_any_other() {
    let pool = pool_or_skip!();
    let (owner, eve) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2));
    space(&pool, &owner, &[&eve]).await;
    let r = relay(pool);
    let mut conn = Conn::new(None);
    let ev = post(&eve, 9, Some(GENERAL), vec![], "said once");
    assert!(conn.publish(&r, &ev).await.0);
    take_down(&r.pool, &ev).await;
    insert_ban(&r.pool, SPACE, &eve.pubkey, None).await.unwrap();

    put_back(&r.pool, &ev, "5 minutes").await;
    let (ok, why) = conn.publish(&r, &ev).await;
    assert!(!ok && why.contains("banned"), "{why}");

    put_back(&r.pool, &ev, "0 seconds").await;
    assert!(conn.publish(&r, &ev).await.0);
    let delete = sign_event(&eve, 5, vec![vec!["e".into(), ev.id.clone()]], "", now());
    assert!(conn.publish(&r, &delete).await.0);
    assert!(!stored(&r.pool, &ev.id).await);
    let (ok, why) = conn.publish(&r, &ev).await;
    assert!(!ok && why.starts_with("deleted:"), "{why}");
}
