import { describe, it, expect } from "vitest";
import {
  notificationSlice,
  attentionOf,
  MAX_NOTIFICATIONS,
  MAX_GROUP_ACTORS,
  MAX_WATCHED,
  type InAppNotification,
} from "../notificationSlice";
import { createTestStore } from "@/__tests__/helpers/createTestStore";

const {
  incrementUnread,
  incrementMention,
  clearChannelUnread,
  clearSpaceUnread,
  addNotification,
  removeNotification,
  markNotificationRead,
  markAllNotificationsRead,
  clearAllNotifications,
  setSpaceMute,
  removeSpaceMute,
  setPreferences,
  updateLastRead,
  setUnreadDivider,
  clearUnreadDivider,
  setChannelNotifMode,
  setActivitySeenAt,
  restoreNotificationState,
  watchPubkey,
  unwatchPubkey,
  mergeWatchedRecord,
  watchedEditsPublished,
  setThreadFollow,
  mergeThreadSubs,
} = notificationSlice.actions;

function makeNotification(overrides: Partial<InAppNotification> = {}): InAppNotification {
  return {
    id: "notif-1",
    type: "chat",
    title: "New message",
    body: "Hello",
    timestamp: Date.now(),
    ...overrides,
  };
}

describe("notificationSlice", () => {
  // ─── Unread counts ─────────────────────────────

  it("increments channel and space unread", () => {
    const store = createTestStore();
    store.dispatch(incrementUnread({ spaceId: "s1", channelId: "s1:ch1" }));
    const state = store.getState().notifications;
    expect(state.channelUnread["s1:ch1"]).toBe(1);
    expect(state.spaceUnread["s1"]).toBe(1);
  });

  it("accumulates unread counts", () => {
    const store = createTestStore();
    store.dispatch(incrementUnread({ spaceId: "s1", channelId: "s1:ch1" }));
    store.dispatch(incrementUnread({ spaceId: "s1", channelId: "s1:ch1" }));
    store.dispatch(incrementUnread({ spaceId: "s1", channelId: "s1:ch2" }));
    const state = store.getState().notifications;
    expect(state.channelUnread["s1:ch1"]).toBe(2);
    expect(state.channelUnread["s1:ch2"]).toBe(1);
    expect(state.spaceUnread["s1"]).toBe(3);
  });

  it("clears channel unread and subtracts from space", () => {
    const store = createTestStore();
    store.dispatch(incrementUnread({ spaceId: "s1", channelId: "s1:ch1" }));
    store.dispatch(incrementUnread({ spaceId: "s1", channelId: "s1:ch1" }));
    store.dispatch(incrementUnread({ spaceId: "s1", channelId: "s1:ch2" }));
    store.dispatch(clearChannelUnread("s1:ch1"));
    const state = store.getState().notifications;
    expect(state.channelUnread["s1:ch1"]).toBeUndefined();
    expect(state.spaceUnread["s1"]).toBe(1); // Only ch2's count remains
  });

  it("clears all unread for a space", () => {
    const store = createTestStore();
    store.dispatch(incrementUnread({ spaceId: "s1", channelId: "s1:ch1" }));
    store.dispatch(incrementUnread({ spaceId: "s1", channelId: "s1:ch2" }));
    store.dispatch(clearSpaceUnread("s1"));
    const state = store.getState().notifications;
    expect(state.spaceUnread["s1"]).toBeUndefined();
    expect(state.channelUnread["s1:ch1"]).toBeUndefined();
    expect(state.channelUnread["s1:ch2"]).toBeUndefined();
  });

  // ─── Mentions ──────────────────────────────────

  it("increments mention counts", () => {
    const store = createTestStore();
    store.dispatch(incrementMention({ spaceId: "s1", channelId: "s1:ch1" }));
    const state = store.getState().notifications;
    expect(state.channelMentions["s1:ch1"]).toBe(1);
    expect(state.spaceMentions["s1"]).toBe(1);
  });

  // ─── Notifications ─────────────────────────────

  it("adds a notification", () => {
    const store = createTestStore();
    store.dispatch(addNotification(makeNotification()));
    expect(store.getState().notifications.notifications).toHaveLength(1);
  });

  it("deduplicates notifications by id (skips if exists)", () => {
    const store = createTestStore();
    store.dispatch(addNotification(makeNotification({ body: "v1" })));
    store.dispatch(addNotification(makeNotification({ body: "v2" })));
    const notifs = store.getState().notifications.notifications;
    expect(notifs).toHaveLength(1);
    expect(notifs[0].body).toBe("v1"); // First one preserved, second skipped
  });

  it("caps notifications at MAX_NOTIFICATIONS, dropping the oldest", () => {
    const store = createTestStore();
    for (let i = 0; i < MAX_NOTIFICATIONS + 5; i++) {
      store.dispatch(
        addNotification(makeNotification({ id: `n-${i}`, timestamp: i })),
      );
    }
    const ids = store.getState().notifications.notifications.map((n) => n.id);
    expect(ids).toHaveLength(MAX_NOTIFICATIONS);
    expect(ids[0]).toBe("n-5");

    // A dropped entry sent again by a relay does not come back as new.
    store.dispatch(addNotification(makeNotification({ id: "n-0", timestamp: 999 })));
    expect(store.getState().notifications.notifications.some((n) => n.id === "n-0")).toBe(false);
  });

  it("remembers the events that no longer fit in a group, so they are not counted twice", () => {
    const store = createTestStore();
    const entry = (i: number) =>
      makeNotification({ id: `r-${i}`, type: "reaction", groupKey: "reaction:note", quiet: true, timestamp: i });
    for (let i = 0; i < 60; i++) store.dispatch(addNotification(entry(i)));
    const group = () => store.getState().notifications.notifications[0];
    expect(group().count).toBe(60);
    store.dispatch(addNotification(entry(3))); // fell out of the entry's ids
    expect(group().count).toBe(60);
  });

  it("over the cap drops a read entry first, then a quiet one, never the newest", () => {
    const store = createTestStore();
    store.dispatch(addNotification(makeNotification({ id: "dm-old" })));
    store.dispatch(addNotification(makeNotification({ id: "quiet-old", quiet: true })));
    store.dispatch(addNotification(makeNotification({ id: "read-old" })));
    store.dispatch(markNotificationRead("read-old"));
    for (let i = 0; i < MAX_NOTIFICATIONS - 3; i++) {
      store.dispatch(addNotification(makeNotification({ id: `n-${i}` })));
    }
    store.dispatch(addNotification(makeNotification({ id: "next-1" })));
    let ids = store.getState().notifications.notifications.map((n) => n.id);
    expect(ids).not.toContain("read-old");
    expect(ids).toContain("dm-old");

    store.dispatch(addNotification(makeNotification({ id: "next-2", quiet: true })));
    ids = store.getState().notifications.notifications.map((n) => n.id);
    expect(ids).not.toContain("quiet-old");
    expect(ids).toContain("dm-old");
    expect(ids).toContain("next-2");
  });

  describe("groups", () => {
    const reaction = (id: string, actor: string, extra: Partial<InAppNotification> = {}) =>
      makeNotification({
        id,
        type: "reaction",
        actorPubkey: actor,
        groupKey: "reaction:note1",
        quiet: true,
        silent: true,
        timestamp: Number(id.replace(/\D/g, "")) || 1,
        ...extra,
      });

    it("folds an event into the unread entry with the same key and moves it to the top", () => {
      const store = createTestStore();
      store.dispatch(addNotification(reaction("r1", "ada")));
      store.dispatch(addNotification(makeNotification({ id: "dm" })));
      store.dispatch(addNotification(reaction("r2", "bo")));
      store.dispatch(addNotification(reaction("r3", "ada")));

      const list = store.getState().notifications.notifications;
      expect(list.map((n) => n.id)).toEqual(["dm", "r1"]);
      expect(list[1]).toMatchObject({ count: 3, actors: ["ada", "bo"], sourceIds: ["r1", "r2", "r3"] });
    });

    it("never counts a re-delivered event twice", () => {
      const store = createTestStore();
      store.dispatch(addNotification(reaction("r1", "ada")));
      store.dispatch(addNotification(reaction("r2", "bo")));
      store.dispatch(addNotification(reaction("r2", "bo")));
      store.dispatch(addNotification(reaction("r1", "ada")));

      expect(store.getState().notifications.notifications[0].count).toBe(2);
    });

    it("starts a new entry once the group was read", () => {
      const store = createTestStore();
      store.dispatch(addNotification(reaction("r1", "ada")));
      store.dispatch(markNotificationRead("r1"));
      store.dispatch(addNotification(reaction("r2", "bo")));

      expect(store.getState().notifications.notifications.map((n) => n.id)).toEqual(["r1", "r2"]);
    });

    it("folds read events (a first run's backlog) into a read entry, never into an unread one", () => {
      const store = createTestStore();
      store.dispatch(addNotification(reaction("r1", "ada", { read: true })));
      store.dispatch(addNotification(reaction("r2", "bo", { read: true })));
      store.dispatch(addNotification(reaction("r3", "cy")));

      const list = store.getState().notifications.notifications;
      expect(list.map((n) => [n.id, n.count ?? 1, !!n.read])).toEqual([
        ["r1", 2, true],
        ["r3", 1, false],
      ]);
    });

    it("keeps at most MAX_GROUP_ACTORS actors, newest first", () => {
      const store = createTestStore();
      ["a", "b", "c", "d", "e"].forEach((actor, i) => store.dispatch(addNotification(reaction(`r${i + 1}`, actor))));

      const g = store.getState().notifications.notifications[0];
      expect(g.actors).toEqual(["e", "d", "c"]);
      expect(g.actors).toHaveLength(MAX_GROUP_ACTORS);
      expect(g.count).toBe(5);
    });

    it("a live event makes a group caught up on silently toast again", () => {
      const store = createTestStore();
      const reply = (id: string, silent: boolean) =>
        makeNotification({ id, type: "reply", groupKey: "reply:n", silent, toastShown: silent });
      store.dispatch(addNotification(reply("p1", true)));
      store.dispatch(addNotification(reply("p2", false)));

      const g = store.getState().notifications.notifications[0];
      expect(g.silent).toBe(false);
      expect(g.toastShown).toBe(false);
    });

    it("dismissing a group remembers every event folded into it", () => {
      const store = createTestStore();
      store.dispatch(addNotification(reaction("r1", "ada")));
      store.dispatch(addNotification(reaction("r2", "bo")));
      store.dispatch(removeNotification("r1"));
      store.dispatch(addNotification(reaction("r2", "bo")));

      expect(store.getState().notifications.notifications).toHaveLength(0);
      expect(store.getState().notifications.dismissedNotifIds).toEqual(["r1", "r2"]);
    });
  });

  describe("attentionOf", () => {
    it("counts loud unread events and flags waiting quiet ones; read and ephemeral ones count for nothing", () => {
      expect(
        attentionOf([
          makeNotification({ id: "a" }),
          makeNotification({ id: "b", count: 3 }),
          makeNotification({ id: "c", quiet: true }),
          makeNotification({ id: "d", read: true }),
          makeNotification({ id: "e", ephemeral: true }),
        ]),
      ).toEqual({ count: 4, quiet: true });
      expect(attentionOf([])).toEqual({ count: 0, quiet: false });
    });
  });

  describe("subscriptions", () => {
    const ADA = "a".repeat(64);
    const BO = "b".repeat(64);

    it("subscribing and unsubscribing stamp the list after every stamp seen", () => {
      const store = createTestStore();
      store.dispatch(watchPubkey({ pubkey: ADA, at: 100 }));
      store.dispatch(watchPubkey({ pubkey: ADA, at: 200 })); // already: no change
      expect(store.getState().notifications.watched).toEqual({ [ADA]: { since: 100 } });
      expect(store.getState().notifications.watchedAt).toBe(100);
      store.dispatch(watchedEditsPublished({ [ADA]: { on: true, at: 100 } }));

      // A record from a device whose clock runs ahead…
      store.dispatch(mergeWatchedRecord({ watched: { [ADA]: { since: 100 } }, updatedAt: 500 }));
      // …and a local edit still wins the next merge.
      store.dispatch(unwatchPubkey({ pubkey: ADA, at: 300 }));
      expect(store.getState().notifications.watchedAt).toBe(501);
    });

    it("with nothing pending, a record replaces the list only when it is newer, and only with well-formed entries", () => {
      const store = createTestStore();
      store.dispatch(restoreNotificationState({ watched: { [ADA]: { since: 1 } }, watchedAt: 100 }));
      store.dispatch(mergeWatchedRecord({ watched: { [BO]: { since: 5 } }, updatedAt: 100 }));
      expect(Object.keys(store.getState().notifications.watched)).toEqual([ADA]);

      store.dispatch(
        mergeWatchedRecord({
          watched: { [BO]: { since: 5 }, "not-a-key": { since: 1 }, ["c".repeat(64)]: { since: "x" } },
          updatedAt: 101,
        }),
      );
      expect(store.getState().notifications.watched).toEqual({ [BO]: { since: 5 }, ["c".repeat(64)]: { since: 0 } });
    });

    it("replays unpublished edits onto a record newer than the list they were made on", () => {
      const store = createTestStore();
      const CY = "c".repeat(64);
      // A fresh install: subscribe before the record is read.
      store.dispatch(watchPubkey({ pubkey: CY, at: 1000 }));
      store.dispatch(mergeWatchedRecord({ watched: { [ADA]: { since: 1 }, [BO]: { since: 2 } }, updatedAt: 900 }));
      let n = store.getState().notifications;
      expect(Object.keys(n.watched).sort()).toEqual([ADA, BO, CY]);
      // Stamped after both the record and my edit: the merge is a list neither held.
      expect(n.watchedAt).toBe(1001);

      // Another edit, then a record from elsewhere newer than the last one.
      store.dispatch(unwatchPubkey({ pubkey: ADA, at: 1001 }));
      store.dispatch(
        mergeWatchedRecord({ watched: { [ADA]: { since: 1 }, [BO]: { since: 2 }, ["d".repeat(64)]: { since: 3 } }, updatedAt: 950 }),
      );
      n = store.getState().notifications;
      expect(Object.keys(n.watched).sort()).toEqual([BO, CY, "d".repeat(64)]);
      expect(n.watched[CY]).toEqual({ since: 1000 });

      // A copy no newer than the list the edits sit on changes nothing.
      store.dispatch(mergeWatchedRecord({ watched: {}, updatedAt: 950 }));
      expect(Object.keys(store.getState().notifications.watched)).toHaveLength(3);
    });

    it("takes a record that already holds every pending edit as it stands", () => {
      const store = createTestStore();
      store.dispatch(watchPubkey({ pubkey: ADA, at: 1000 }));
      store.dispatch(mergeWatchedRecord({ watched: { [ADA]: { since: 999 } }, updatedAt: 1000 }));
      const n = store.getState().notifications;
      expect(n.watched).toEqual({ [ADA]: { since: 999 } });
      expect(n.watchedAt).toBe(1000);
      expect(n.watchedEdits).toEqual({});
    });

    it("clears only the edits that went out", () => {
      const store = createTestStore();
      store.dispatch(watchPubkey({ pubkey: ADA, at: 10 }));
      store.dispatch(watchPubkey({ pubkey: BO, at: 11 }));
      const sent = { ...store.getState().notifications.watchedEdits };
      store.dispatch(unwatchPubkey({ pubkey: ADA, at: 12 })); // after the publish began
      store.dispatch(watchedEditsPublished(sent));
      expect(store.getState().notifications.watchedEdits).toEqual({ [ADA]: { on: false, at: 12 } });
    });

    it("follows and unfollows threads as stamps that merge with other devices", () => {
      const store = createTestStore();
      const ROOT = "e".repeat(64);
      store.dispatch(setThreadFollow({ rootId: ROOT, on: true, at: 100 }));
      store.dispatch(setThreadFollow({ rootId: "not-an-id", on: true, at: 100 }));
      expect(store.getState().notifications.threadSubs).toEqual({ [ROOT]: 100 });

      // Unfollowed on another device later; followed here earlier: the later edit wins.
      store.dispatch(mergeThreadSubs({ map: { [ROOT]: -150 }, floor: 0 }));
      expect(store.getState().notifications.threadSubs).toEqual({ [ROOT]: -150 });
      store.dispatch(setThreadFollow({ rootId: ROOT, on: true, at: 120 }));
      expect(store.getState().notifications.threadSubs[ROOT]).toBe(151);
    });

    it("refuses keys that are not pubkeys and more than MAX_WATCHED people", () => {
      const store = createTestStore();
      store.dispatch(watchPubkey({ pubkey: "npub1xyz", at: 1 }));
      for (let i = 0; i <= MAX_WATCHED; i++) {
        store.dispatch(watchPubkey({ pubkey: i.toString(16).padStart(64, "0"), at: 1 }));
      }
      expect(Object.keys(store.getState().notifications.watched)).toHaveLength(MAX_WATCHED);
    });
  });

  it("the activity mark only moves forward and survives a restore", () => {
    const store = createTestStore();
    store.dispatch(setActivitySeenAt(100));
    store.dispatch(setActivitySeenAt(50));
    expect(store.getState().notifications.activitySeenAt).toBe(100);
    store.dispatch(restoreNotificationState({ activitySeenAt: 200 }));
    expect(store.getState().notifications.activitySeenAt).toBe(200);
  });

  it("removes a notification", () => {
    const store = createTestStore();
    store.dispatch(addNotification(makeNotification()));
    store.dispatch(removeNotification("notif-1"));
    expect(store.getState().notifications.notifications).toHaveLength(0);
  });

  it("marks a notification as read", () => {
    const store = createTestStore();
    store.dispatch(addNotification(makeNotification()));
    store.dispatch(markNotificationRead("notif-1"));
    expect(store.getState().notifications.notifications[0].read).toBe(true);
  });

  it("marks all notifications as read", () => {
    const store = createTestStore();
    store.dispatch(addNotification(makeNotification({ id: "n1" })));
    store.dispatch(addNotification(makeNotification({ id: "n2" })));
    store.dispatch(markAllNotificationsRead());
    store.getState().notifications.notifications.forEach((n) => {
      expect(n.read).toBe(true);
    });
  });

  it("clears all notifications", () => {
    const store = createTestStore();
    store.dispatch(addNotification(makeNotification()));
    store.dispatch(clearAllNotifications());
    expect(store.getState().notifications.notifications).toHaveLength(0);
  });

  // ─── Space mute ────────────────────────────────

  it("sets and removes space mute", () => {
    const store = createTestStore();
    store.dispatch(setSpaceMute({ spaceId: "s1", mute: { muted: true } }));
    expect(store.getState().notifications.spaceMutes["s1"]).toEqual({
      muted: true,
    });
    store.dispatch(removeSpaceMute("s1"));
    expect(store.getState().notifications.spaceMutes["s1"]).toBeUndefined();
  });

  // ─── Preferences ───────────────────────────────

  it("merges notification preferences", () => {
    const store = createTestStore();
    store.dispatch(setPreferences({ dnd: true, sound: true }));
    const prefs = store.getState().notifications.preferences;
    expect(prefs.dnd).toBe(true);
    expect(prefs.sound).toBe(true);
    // Other defaults should remain
    expect(prefs.enabled).toBe(true);
  });

  // ─── Unread dividers ───────────────────────────

  it("sets and clears unread divider timestamps", () => {
    const store = createTestStore();
    store.dispatch(setUnreadDivider({ channelId: "ch1", timestamp: 1000 }));
    expect(store.getState().notifications.unreadDividerTimestamps["ch1"]).toBe(1000);
    store.dispatch(clearUnreadDivider("ch1"));
    expect(store.getState().notifications.unreadDividerTimestamps["ch1"]).toBeUndefined();
  });

  // ─── Last read timestamps ──────────────────────

  it("updates last read timestamp", () => {
    const store = createTestStore();
    store.dispatch(updateLastRead({ contextId: "s1:ch1", timestamp: 5000 }));
    expect(store.getState().notifications.lastReadTimestamps["s1:ch1"]).toBe(5000);
  });

  // ─── Channel notification mode ─────────────────

  it("sets channel notification mode", () => {
    const store = createTestStore();
    store.dispatch(
      setChannelNotifMode({ channelId: "s1:ch1", mode: "mentions" }),
    );
    expect(store.getState().notifications.channelNotifSettings["s1:ch1"]).toBe(
      "mentions",
    );
  });

  it("removes channel setting when mode is 'default'", () => {
    const store = createTestStore();
    store.dispatch(
      setChannelNotifMode({ channelId: "s1:ch1", mode: "mentions" }),
    );
    store.dispatch(
      setChannelNotifMode({ channelId: "s1:ch1", mode: "default" }),
    );
    expect(
      store.getState().notifications.channelNotifSettings["s1:ch1"],
    ).toBeUndefined();
  });
});
