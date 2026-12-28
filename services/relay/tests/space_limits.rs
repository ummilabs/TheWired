//! DB-backed tests for the limits a space's admin puts on a channel (admins
//! only, slow mode, hidden) or takes out of a role (send messages, add
//! reactions, attach files), as the relay enforces them on publish. The rules
//! themselves are unit-tested in `nostr::post_rules`; this is about finding the
//! right facts for them.
//!
//! Needs the test Postgres (`pnpm dev:infra`); skips with a warning otherwise.

mod common;

use common::{
    add_member, insert_channel, insert_override, insert_platform_space, insert_role, make_app_state, setup_test_pool,
    sign_event, sign_music_track, TestIdentity,
};
use sqlx::PgPool;
use std::collections::HashSet;
use std::sync::Arc;
use thewired_relay::db::slow_mode;
use thewired_relay::nostr::channel_gate::{ANSWER_KINDS, MAX_ANSWERS};
use thewired_relay::nostr::event::Event;
use thewired_relay::protocol::handler::handle_message;
use thewired_relay::protocol::subscription::SubscriptionManager;
use thewired_relay::server::AppState;
use tokio::sync::Mutex;

/// An event id the relay has never seen.
const UNKNOWN_ID: &str = "00000000000000000000000000000000000000000000000000000000000000e1";
const SPACE: &str = "lim-space";
const GENERAL: &str = "lim-general";
const NEWS: &str = "lim-news";
const MEMBER_ROLE: &str = "lim-member";

const HIDDEN: &str = "restricted: you can't post in this channel";
const ADMINS_ONLY: &str = "restricted: only admins can post in this channel";
const NO_SENDING: &str = "restricted: your role can't send messages here";
const NO_FILES: &str = "restricted: your role can't attach files here";
const NO_REACTIONS: &str = "restricted: your role can't add reactions here";
const SLOW: &str = "restricted: slow mode is on in this channel, you can post again in ";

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
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64
}

/// A space with its default channel `general` and a second one, `news`, and
/// the people in it: `owner` made it, `admin` has an admin role, `moderator` a
/// role with MANAGE_MESSAGES, and `eve` and `bob` only the Member role, which
/// may do all a new space's may.
struct Space {
    state: Arc<AppState>,
    pool: PgPool,
    owner: TestIdentity,
    admin: TestIdentity,
    moderator: TestIdentity,
    eve: TestIdentity,
    bob: TestIdentity,
}

impl Space {
    async fn new(pool: PgPool) -> Self {
        let (state, _) = make_app_state(pool.clone());
        let [owner, admin, moderator, eve, bob] = [1, 2, 3, 4, 5].map(TestIdentity::from_seed);
        insert_platform_space(&pool, SPACE, &owner.pubkey).await.unwrap();
        insert_channel(&pool, SPACE, GENERAL, "chat", true).await.unwrap();
        insert_channel(&pool, SPACE, NEWS, "chat", false).await.unwrap();
        let everyone = [&owner, &admin, &moderator, &eve, &bob];
        for who in everyone {
            add_member(&pool, SPACE, &who.pubkey).await.unwrap();
        }
        insert_role(&pool, SPACE, "lim-admin", true, &[], &[&admin.pubkey]).await.unwrap();
        insert_role(&pool, SPACE, "lim-mod", false, &["MANAGE_MESSAGES", "SEND_MESSAGES"], &[&moderator.pubkey]).await.unwrap();
        insert_role(
            &pool,
            SPACE,
            MEMBER_ROLE,
            false,
            &["SEND_MESSAGES", "ADD_REACTIONS", "ATTACH_FILES"],
            &everyone.map(|who| who.pubkey.as_str()),
        )
        .await
        .unwrap();
        sqlx::query("UPDATE app.space_roles SET is_default = true WHERE id = $1").bind(MEMBER_ROLE).execute(&pool).await.unwrap();
        Space { state, pool, owner, admin, moderator, eve, bob }
    }

    async fn sql(&self, sql: &str) {
        sqlx::raw_sql(sql).execute(&self.pool).await.unwrap();
    }

    async fn take_from_members(&self, permission: &str) {
        self.sql(&format!("DELETE FROM app.role_permissions WHERE role_id = '{MEMBER_ROLE}' AND permission = '{permission}'")).await;
    }

    async fn deny(&self, channel: &str, permission: &str) {
        insert_override(&self.pool, MEMBER_ROLE, channel, permission, "deny").await.unwrap();
    }

    /// Publish over a connection of its own; the answer's text when refused.
    async fn publish(&self, ev: &Event) -> Result<String, String> {
        let subs = Arc::new(Mutex::new(SubscriptionManager::new()));
        let mut authed = Some(ev.pubkey.clone());
        let mut memberships = HashSet::new();
        let msg = format!(r#"["EVENT",{}]"#, serde_json::to_string(ev).unwrap());
        let live = &self.state.broadcast_tx;
        let answer = handle_message(&msg, &self.state, &subs, &mut authed, &mut memberships, "c", live).await;
        let ok: serde_json::Value = serde_json::from_str(answer.first().expect("OK frame")).expect("json");
        assert_eq!((&ok[0], &ok[1]), (&"OK".into(), &ev.id.clone().into()), "{ok}");
        let text = ok[3].as_str().unwrap_or_default().to_string();
        if ok[2].as_bool().unwrap() { Ok(text) } else { Err(text) }
    }

    async fn ok(&self, ev: &Event) {
        assert_eq!(self.publish(ev).await, Ok(String::new()), "kind {} should go through", ev.kind);
    }

    async fn refused(&self, ev: &Event, why: &str) {
        assert_eq!(self.publish(ev).await, Err(why.to_string()), "kind {}", ev.kind);
    }

    /// Refused for slow mode; the unix second the answer names.
    async fn waits(&self, ev: &Event) -> i64 {
        let text = self.publish(ev).await.expect_err("should have to wait");
        assert!(text.starts_with(SLOW), "{text}");
        text.rsplit(' ').next().unwrap().parse().expect("ends with a time")
    }

    /// As if `seconds` had passed for whoever took a turn.
    async fn later(&self, seconds: i64) {
        self.sql(&format!("UPDATE relay.slow_mode_posts SET posted_at = posted_at - interval '{seconds} seconds'")).await;
    }
}

/// An event in the space, tagged into `channel` when given.
fn post(who: &TestIdentity, kind: i32, channel: Option<&str>, extra: &[&[&str]], text: &str) -> Event {
    let mut tags = vec![vec!["h".to_string(), SPACE.to_string()]];
    if let Some(ch) = channel {
        tags.push(vec!["channel".into(), ch.into()]);
    }
    tags.extend(extra.iter().map(|t| t.iter().map(|s| s.to_string()).collect()));
    sign_event(who, kind, tags, text, now())
}

fn say(who: &TestIdentity, channel: &str, text: &str) -> Event {
    post(who, 9, Some(channel), &[], text)
}

const FILE: &[&str] = &["imeta", "url https://x.test/a.jpg", "m image/jpeg"];

// ── channels ────────────────────────────────────────────────────────────

#[tokio::test]
async fn an_admins_only_channel_takes_posts_from_admins_only() {
    let s = Space::new(pool_or_skip!()).await;
    s.sql(&format!("UPDATE app.space_channels SET admin_only = true WHERE id = '{NEWS}'")).await;
    let news = say(&s.owner, NEWS, "doors at eight");
    s.ok(&news).await;
    s.ok(&say(&s.admin, NEWS, "nine, sorry")).await;
    for who in [&s.eve, &s.moderator] {
        s.refused(&say(who, NEWS, "can I bring a friend"), ADMINS_ONLY).await;
        s.refused(&post(who, 1068, Some(NEWS), &[], "who's coming"), ADMINS_ONLY).await;
    }
    // Answering what is there is not posting there.
    s.ok(&post(&s.eve, 7, None, &[&["e", &news.id]], "+")).await;
    s.ok(&post(&s.eve, 1018, None, &[&["e", &news.id]], "")).await;
    s.ok(&say(&s.eve, GENERAL, "see you there")).await;
}

/// An untagged message is filed under the default chat channel, so that
/// channel's settings are the ones that count.
#[tokio::test]
async fn an_untagged_message_follows_the_default_channel() {
    let s = Space::new(pool_or_skip!()).await;
    s.sql(&format!("UPDATE app.space_channels SET admin_only = true WHERE id = '{GENERAL}'")).await;
    s.refused(&post(&s.eve, 9, None, &[], "hi"), ADMINS_ONLY).await;
    s.refused(&post(&s.eve, 9, Some(""), &[], "hi"), ADMINS_ONLY).await;
    // A release that names no channel is in none of them.
    s.ok(&sign_music_track(&s.eve, &[SPACE], "first")).await;
}

/// Where the home channel is not a chat channel, clients show an untagged
/// message in the first chat channel, so that one's settings count.
#[tokio::test]
async fn without_a_default_chat_channel_an_untagged_message_follows_the_first_chat_channel() {
    let s = Space::new(pool_or_skip!()).await;
    insert_channel(&s.pool, SPACE, "lim-board", "notes", false).await.unwrap();
    s.sql(&format!(
        "UPDATE app.space_channels SET is_default = (id = 'lim-board'), \
                position = CASE id WHEN 'lim-board' THEN 0 WHEN '{NEWS}' THEN 1 ELSE 2 END \
          WHERE space_id = '{SPACE}'"
    ))
    .await;
    s.ok(&post(&s.eve, 9, None, &[], "hi")).await;
    s.sql(&format!("UPDATE app.space_channels SET admin_only = true WHERE id = '{NEWS}'")).await;
    s.refused(&post(&s.eve, 9, None, &[], "hi again"), ADMINS_ONLY).await;
    s.refused(&post(&s.eve, 1068, None, &[], "a poll"), ADMINS_ONLY).await;
    s.ok(&say(&s.eve, GENERAL, "over here then")).await;
}

#[tokio::test]
async fn nothing_goes_into_a_channel_the_author_cannot_see() {
    let s = Space::new(pool_or_skip!()).await;
    let plan = say(&s.owner, NEWS, "the plan");
    s.ok(&plan).await;
    s.deny(NEWS, "VIEW_CHANNEL").await;
    s.refused(&say(&s.eve, NEWS, "I know you're in there"), HIDDEN).await;
    s.refused(&post(&s.eve, 7, None, &[&["e", &plan.id]], "+"), HIDDEN).await;
    s.refused(&post(&s.eve, 7, Some(GENERAL), &[&["e", &plan.id]], "+"), HIDDEN).await;
    s.ok(&say(&s.admin, NEWS, "nobody does")).await;
    // Let back in by a role of their own.
    insert_override(&s.pool, "lim-mod", NEWS, "VIEW_CHANNEL", "allow").await.unwrap();
    s.ok(&say(&s.moderator, NEWS, "reading along")).await;
}

/// Naming a channel of another space buys nothing: that channel's settings
/// don't apply here, and neither does its openness.
#[tokio::test]
async fn a_channel_of_another_space_leaves_only_the_rights_in_this_one() {
    let s = Space::new(pool_or_skip!()).await;
    insert_platform_space(&s.pool, "lim-other", &s.bob.pubkey).await.unwrap();
    insert_channel(&s.pool, "lim-other", "lim-elsewhere", "chat", true).await.unwrap();
    insert_override(&s.pool, MEMBER_ROLE, "lim-elsewhere", "SEND_MESSAGES", "allow").await.unwrap();
    s.take_from_members("SEND_MESSAGES").await;
    s.refused(&say(&s.eve, "lim-elsewhere", "hello"), NO_SENDING).await;
}

// ── roles ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn without_the_right_to_send_a_member_posts_nothing() {
    let s = Space::new(pool_or_skip!()).await;
    let hello = say(&s.owner, GENERAL, "hello");
    s.ok(&hello).await;
    s.take_from_members("SEND_MESSAGES").await;
    for kind in [9, 1068, 1, 30023, 4290] {
        s.refused(&post(&s.eve, kind, None, &[&["d", "x"]], "hi"), NO_SENDING).await;
    }
    s.refused(&sign_music_track(&s.eve, &[SPACE], "demo"), NO_SENDING).await;
    // What they may still do, and who still may.
    s.ok(&post(&s.eve, 7, None, &[&["e", &hello.id]], "+")).await;
    s.ok(&post(&s.eve, 5, None, &[&["e", &hello.id]], "")).await;
    s.ok(&say(&s.moderator, GENERAL, "a role of mine has it")).await;
    s.ok(&say(&s.admin, GENERAL, "admins always do")).await;
    s.ok(&say(&s.owner, GENERAL, "so does whoever made the space")).await;
}

#[tokio::test]
async fn a_right_can_be_denied_or_given_in_one_channel() {
    let s = Space::new(pool_or_skip!()).await;
    s.deny(NEWS, "SEND_MESSAGES").await;
    s.refused(&say(&s.eve, NEWS, "hi"), NO_SENDING).await;
    s.ok(&say(&s.eve, GENERAL, "hi")).await;
    // Everyone is denied; one of the moderator's own roles is allowed.
    s.refused(&say(&s.moderator, NEWS, "hi"), NO_SENDING).await;
    insert_override(&s.pool, "lim-mod", NEWS, "SEND_MESSAGES", "allow").await.unwrap();
    s.ok(&say(&s.moderator, NEWS, "hi again")).await;
    // Taken from everyone in the space, given back in one channel.
    s.take_from_members("SEND_MESSAGES").await;
    insert_override(&s.pool, MEMBER_ROLE, GENERAL, "SEND_MESSAGES", "allow").await.unwrap();
    s.ok(&say(&s.eve, GENERAL, "still here")).await;
    s.refused(&post(&s.eve, 30023, None, &[&["d", "x"]], "an article"), NO_SENDING).await;
}

/// Someone who holds no role has the Member role's rights, no more and no
/// less.
#[tokio::test]
async fn a_member_without_a_role_counts_as_having_the_member_role() {
    let s = Space::new(pool_or_skip!()).await;
    s.sql(&format!("DELETE FROM app.member_roles WHERE pubkey = '{}'", s.eve.pubkey)).await;
    s.ok(&post(&s.eve, 9, Some(GENERAL), &[FILE], "still a member")).await;
    s.take_from_members("ATTACH_FILES").await;
    s.refused(&post(&s.eve, 9, Some(GENERAL), &[FILE], "another"), NO_FILES).await;
    s.deny(GENERAL, "SEND_MESSAGES").await;
    s.refused(&say(&s.eve, GENERAL, "hi"), NO_SENDING).await;
}

/// Spaces from before there were roles say nothing about what a member may do,
/// so nothing is missing. Their channels' own settings still hold.
#[tokio::test]
async fn a_space_without_roles_limits_nobody_by_role() {
    let s = Space::new(pool_or_skip!()).await;
    insert_platform_space(&s.pool, "lim-old", &s.owner.pubkey).await.unwrap();
    insert_channel(&s.pool, "lim-old", "lim-old-chat", "chat", true).await.unwrap();
    add_member(&s.pool, "lim-old", &s.eve.pubkey).await.unwrap();
    let tags = |text: &str| {
        let tags = vec![vec!["h".into(), "lim-old".into()], FILE.iter().map(|t| t.to_string()).collect()];
        sign_event(&s.eve, 9, tags, text, now())
    };
    s.ok(&tags("one")).await;
    s.sql("UPDATE app.space_channels SET admin_only = true WHERE id = 'lim-old-chat'").await;
    s.refused(&tags("two"), ADMINS_ONLY).await;
}

/// A NIP-29 group of the relay's own has neither channels nor these roles.
#[tokio::test]
async fn a_native_group_has_no_such_limits() {
    let s = Space::new(pool_or_skip!()).await;
    s.sql(&format!(
        "INSERT INTO relay.groups (group_id, name) VALUES ('lim-native', 'x'); \
         INSERT INTO relay.group_members (group_id, pubkey) VALUES ('lim-native', '{}');",
        s.eve.pubkey
    ))
    .await;
    for (kind, text) in [(9, "one"), (9, "two"), (1068, "three")] {
        let tags = vec![vec!["h".into(), "lim-native".into()], FILE.iter().map(|t| t.to_string()).collect()];
        s.ok(&sign_event(&s.eve, kind, tags, text, now())).await;
    }
}

#[tokio::test]
async fn reactions_and_files_have_rights_of_their_own() {
    let s = Space::new(pool_or_skip!()).await;
    let (hello, news) = (say(&s.owner, GENERAL, "hello"), say(&s.owner, NEWS, "news"));
    s.ok(&hello).await;
    s.ok(&news).await;
    s.deny(NEWS, "ADD_REACTIONS").await;
    s.ok(&post(&s.eve, 7, None, &[&["e", &hello.id]], "+")).await;
    s.refused(&post(&s.eve, 7, None, &[&["e", &news.id]], "+"), NO_REACTIONS).await;
    // Saying it is about another channel doesn't move the message.
    s.refused(&post(&s.eve, 7, Some(GENERAL), &[&["e", &news.id]], "🔥"), NO_REACTIONS).await;
    s.take_from_members("ADD_REACTIONS").await;
    s.refused(&post(&s.eve, 7, None, &[&["e", &hello.id]], "🔥"), NO_REACTIONS).await;
    s.refused(&post(&s.eve, 7, None, &[&["e", UNKNOWN_ID]], "🔥"), NO_REACTIONS).await;

    s.take_from_members("ATTACH_FILES").await;
    s.refused(&post(&s.eve, 9, Some(GENERAL), &[FILE], "look"), NO_FILES).await;
    s.ok(&say(&s.eve, GENERAL, "https://x.test/a.jpg")).await;
    let mut track = sign_music_track(&s.eve, &[SPACE], "with-a-cover").tags;
    track.push(FILE.iter().map(|t| t.to_string()).collect());
    s.ok(&sign_event(&s.eve, 31683, track, "", now())).await;
}

/// Every message a reaction or a vote answers is looked up in each space it
/// names, so it may name a thread's worth and no more.
#[tokio::test]
async fn a_reaction_answers_a_handful_of_messages_at_most() {
    let s = Space::new(pool_or_skip!()).await;
    let hello = say(&s.owner, GENERAL, "hello");
    s.ok(&hello).await;
    // The last one is the message; the others are a thread nobody has.
    let naming = |n: usize| -> Vec<Vec<String>> {
        (0..n).map(|i| vec!["e".to_string(), if i + 1 == n { hello.id.clone() } else { format!("{i:064x}") }]).collect()
    };
    let answer = |kind: i32, n: usize| {
        let mut tags = vec![vec!["h".to_string(), SPACE.to_string()]];
        tags.extend(naming(n));
        sign_event(&s.eve, kind, tags, "+", now())
    };
    s.ok(&answer(7, MAX_ANSWERS)).await;
    for kind in ANSWER_KINDS {
        s.refused(&answer(kind, MAX_ANSWERS + 1), "invalid: a reaction or a vote in a space answers at most 8 messages").await;
    }
    // A message may name as many as it likes: it is posted where it says.
    let mut tags = vec![vec!["h".to_string(), SPACE.to_string()], vec!["channel".to_string(), GENERAL.to_string()]];
    tags.extend(naming(MAX_ANSWERS + 4));
    s.ok(&sign_event(&s.eve, 9, tags, "a long thread", now())).await;
}

/// An edit changes a message where it stands, whatever channel it names.
#[tokio::test]
async fn an_edit_is_posted_where_the_message_is() {
    let s = Space::new(pool_or_skip!()).await;
    let old = say(&s.eve, NEWS, "typo");
    s.ok(&old).await;
    s.sql(&format!("UPDATE app.space_channels SET admin_only = true WHERE id = '{NEWS}'")).await;
    let edit = |channel| post(&s.eve, 9, Some(channel), &[&["e", &old.id, "", "edit"]], "an ad");
    s.refused(&edit(NEWS), ADMINS_ONLY).await;
    s.refused(&edit(GENERAL), ADMINS_ONLY).await;
}

/// A post shared into several spaces needs a yes from each.
#[tokio::test]
async fn one_space_that_says_no_is_enough() {
    let s = Space::new(pool_or_skip!()).await;
    insert_platform_space(&s.pool, "lim-second", &s.owner.pubkey).await.unwrap();
    add_member(&s.pool, "lim-second", &s.eve.pubkey).await.unwrap();
    s.ok(&sign_music_track(&s.eve, &[SPACE, "lim-second"], "both")).await;
    s.take_from_members("SEND_MESSAGES").await;
    s.refused(&sign_music_track(&s.eve, &["lim-second", SPACE], "again"), NO_SENDING).await;
    s.ok(&sign_music_track(&s.eve, &["lim-second"], "one")).await;
}

/// What an operator took down by mistake goes back as it was, even if its
/// author couldn't post it today.
#[tokio::test]
async fn what_an_operator_puts_back_is_not_judged_again() {
    let s = Space::new(pool_or_skip!()).await;
    let hello = say(&s.eve, GENERAL, "hello");
    s.sql(&format!("UPDATE app.space_channels SET admin_only = true, slow_mode_seconds = 60 WHERE id = '{GENERAL}'")).await;
    s.refused(&hello, ADMINS_ONLY).await;
    sqlx::query(
        "INSERT INTO relay.tombstones (event_id, pubkey, kind, event, removed_by, restored_at, restored_by) \
         VALUES ($1, $2, 9, $3, 'admin', now(), 'admin')",
    )
    .bind(&hello.id)
    .bind(&hello.pubkey)
    .bind(serde_json::to_value(&hello).unwrap())
    .execute(&s.pool)
    .await
    .unwrap();
    s.ok(&hello).await;
}

// ── slow mode ───────────────────────────────────────────────────────────

async fn slowed(pool: PgPool, seconds: i64) -> Space {
    let s = Space::new(pool).await;
    s.sql(&format!("UPDATE app.space_channels SET slow_mode_seconds = {seconds} WHERE id = '{GENERAL}'")).await;
    s
}

#[tokio::test]
async fn slow_mode_takes_one_message_per_person_and_interval() {
    let s = slowed(pool_or_skip!(), 30).await;
    let first = say(&s.eve, GENERAL, "one");
    s.ok(&first).await;
    let until = s.waits(&say(&s.eve, GENERAL, "two")).await;
    assert!((now() + 28..=now() + 31).contains(&until), "ends about 30 seconds from now");
    // Polls and untagged messages land in the same place.
    s.waits(&post(&s.eve, 1068, Some(GENERAL), &[], "a poll")).await;
    s.waits(&post(&s.eve, 9, None, &[], "untagged")).await;
    // Everyone has a turn of their own, and other channels none to take.
    s.ok(&say(&s.bob, GENERAL, "me first")).await;
    s.ok(&say(&s.eve, NEWS, "one")).await;
    s.ok(&say(&s.eve, NEWS, "two")).await;
    s.ok(&post(&s.eve, 7, None, &[&["e", &first.id]], "+")).await;
    // Asking again and again doesn't push the end away.
    s.later(20).await;
    assert_eq!(s.waits(&say(&s.eve, GENERAL, "three")).await, until - 20);
    s.later(10).await;
    s.ok(&say(&s.eve, GENERAL, "four")).await;
    s.waits(&say(&s.eve, GENERAL, "five")).await;
}

#[tokio::test]
async fn who_looks_after_a_slowed_channel_does_not_wait() {
    let s = slowed(pool_or_skip!(), 30).await;
    for who in [&s.owner, &s.admin, &s.moderator] {
        s.ok(&say(who, GENERAL, "one")).await;
        s.ok(&say(who, GENERAL, "two")).await;
    }
    // Not their channel to look after any more.
    insert_override(&s.pool, "lim-mod", GENERAL, "MANAGE_MESSAGES", "deny").await.unwrap();
    s.ok(&say(&s.moderator, GENERAL, "three")).await;
    s.waits(&say(&s.moderator, GENERAL, "four")).await;
}

#[tokio::test]
async fn a_turn_is_not_won_back_by_deleting_nor_lost_by_repeating() {
    let s = slowed(pool_or_skip!(), 30).await;
    let first = say(&s.eve, GENERAL, "one");
    s.ok(&first).await;
    // The same event again (a client that missed the answer).
    assert_eq!(s.publish(&first).await, Ok("duplicate:".into()));
    s.ok(&post(&s.eve, 5, None, &[&["e", &first.id]], "")).await;
    s.waits(&say(&s.eve, GENERAL, "two")).await;
}

/// A message refused for another reason must not cost its author the turn.
#[tokio::test]
async fn a_message_refused_anyway_leaves_the_turn_alone() {
    let s = slowed(pool_or_skip!(), 30).await;
    s.take_from_members("ATTACH_FILES").await;
    s.refused(&post(&s.eve, 9, Some(GENERAL), &[FILE], "look"), NO_FILES).await;
    s.ok(&say(&s.eve, GENERAL, "then just words")).await;
}

#[tokio::test]
async fn an_edit_of_ones_own_message_takes_no_turn() {
    let s = slowed(pool_or_skip!(), 30).await;
    let (first, bobs) = (say(&s.eve, GENERAL, "tpyo"), say(&s.bob, GENERAL, "hi"));
    s.ok(&first).await;
    s.ok(&bobs).await;
    s.ok(&post(&s.eve, 9, Some(GENERAL), &[&["e", &first.id, "", "edit"]], "typo")).await;
    // Only words that say so don't make it one.
    s.waits(&post(&s.eve, 9, Some(GENERAL), &[&["e", &bobs.id, "", "edit"]], "not mine")).await;
    s.waits(&post(&s.eve, 9, Some(GENERAL), &[&["e", UNKNOWN_ID, "", "edit"]], "made up")).await;
}

/// Only where the message is. An "edit" of one in another channel would be a
/// message of its own here for a client that doesn't fold edits.
#[tokio::test]
async fn an_edit_of_a_message_elsewhere_waits_for_its_turn() {
    let s = slowed(pool_or_skip!(), 30).await;
    let elsewhere = say(&s.eve, NEWS, "over here");
    s.ok(&elsewhere).await;
    // Untagged chat is in the default chat channel, the slowed one.
    let untagged = post(&s.eve, 9, None, &[], "one");
    s.ok(&untagged).await;
    s.ok(&post(&s.eve, 9, Some(GENERAL), &[&["e", &untagged.id, "", "edit"]], "one, mended")).await;
    s.waits(&post(&s.eve, 9, Some(GENERAL), &[&["e", &elsewhere.id, "", "edit"]], "two")).await;
}

/// Two devices, or two tabs, at the same moment.
#[tokio::test]
async fn of_several_sent_at_once_one_gets_the_turn() {
    let s = slowed(pool_or_skip!(), 30).await;
    let messages: Vec<Event> = (0..8).map(|i| say(&s.eve, GENERAL, &format!("race {i}"))).collect();
    let answers = futures::future::join_all(messages.iter().map(|m| s.publish(m))).await;
    assert_eq!(answers.iter().filter(|a| a.is_ok()).count(), 1, "{answers:?}");
    let (stored,): (i64,) = sqlx::query_as("SELECT count(*) FROM relay.events").fetch_one(&s.pool).await.unwrap();
    assert_eq!(stored, 1);
}

/// Let through, but storing it failed: the client sends the same event again.
#[tokio::test]
async fn the_message_that_took_the_turn_may_come_again() {
    let s = slowed(pool_or_skip!(), 30).await;
    let first = say(&s.eve, GENERAL, "one");
    s.ok(&first).await;
    sqlx::query("DELETE FROM relay.events WHERE id = $1").bind(&first.id).execute(&s.pool).await.unwrap();
    s.ok(&first).await;
    s.waits(&say(&s.eve, GENERAL, "two")).await;
}

#[tokio::test]
async fn turns_long_over_are_forgotten() {
    let s = slowed(pool_or_skip!(), 21_600).await;
    s.ok(&say(&s.eve, GENERAL, "one")).await;
    s.later(21_000).await;
    assert_eq!(slow_mode::prune(&s.pool).await.unwrap(), 0);
    s.waits(&say(&s.eve, GENERAL, "two")).await;
    s.later(90_000).await;
    assert_eq!(slow_mode::prune(&s.pool).await.unwrap(), 1);
}
