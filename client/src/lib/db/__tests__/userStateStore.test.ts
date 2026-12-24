import { describe, it, expect, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import {
  saveUserState,
  saveUserStateUnless,
  getUserState,
  deleteUserState,
  clearAllUserState,
  clearAccountState,
  setActivePubkey,
  updateUserState,
} from "../userStateStore";
import { getDB } from "../database";
import { addLocalEventId, getLocalEventIds, removeLocalEventId } from "../musicStore";

beforeEach(async () => {
  const db = await getDB();
  await db.clear("user_state");
  setActivePubkey(null);
});

describe("userStateStore", () => {
  it("saves and loads user state", async () => {
    await saveUserState("test_key", { value: 42 });
    const result = await getUserState<{ value: number }>("test_key");
    expect(result).toEqual({ value: 42 });
  });

  it("returns undefined for missing keys", async () => {
    const result = await getUserState("nonexistent");
    expect(result).toBeUndefined();
  });

  it("saves unless what is there now stays", async () => {
    const newer = (mine: number) => (stored: number) => stored > mine;
    await saveUserStateUnless("n", 5, newer(5));
    expect(await getUserState("n")).toBe(5); // nothing was there
    await saveUserStateUnless("n", 3, newer(3));
    expect(await getUserState("n")).toBe(5);
    await saveUserStateUnless("n", 8, newer(8));
    expect(await getUserState("n")).toBe(8);
  });

  it("two such saves at once: the one that should stay does, whichever comes last", async () => {
    const newer = (mine: number) => (stored: number) => stored > mine;
    await Promise.all([1, 9, 4].map((n) => saveUserStateUnless("n", n, newer(n))));
    expect(await getUserState("n")).toBe(9);
  });

  it("deletes user state", async () => {
    await saveUserState("test_key", "hello");
    await deleteUserState("test_key");
    const result = await getUserState("test_key");
    expect(result).toBeUndefined();
  });

  it("clears all user state", async () => {
    await saveUserState("key1", "val1");
    await saveUserState("key2", "val2");
    await clearAllUserState();
    expect(await getUserState("key1")).toBeUndefined();
    expect(await getUserState("key2")).toBeUndefined();
  });

  // ─── Per-account key prefixing ─────────────────

  it("prefixes keys with active pubkey", async () => {
    setActivePubkey("pk123");
    await saveUserState("spaces", ["space1"]);
    // Direct DB check: key should be prefixed
    const db = await getDB();
    const stored = await db.get("user_state", "pk123:spaces");
    expect(stored).toBeDefined();
    expect(stored!.data).toEqual(["space1"]);
  });

  it("loads prefixed state when pubkey is set", async () => {
    setActivePubkey("pk123");
    await saveUserState("spaces", ["space1"]);
    const result = await getUserState("spaces");
    expect(result).toEqual(["space1"]);
  });

  it("isolates state between accounts", async () => {
    setActivePubkey("pk-alice");
    await saveUserState("spaces", ["alice-space"]);

    setActivePubkey("pk-bob");
    await saveUserState("spaces", ["bob-space"]);

    setActivePubkey("pk-alice");
    expect(await getUserState("spaces")).toEqual(["alice-space"]);

    setActivePubkey("pk-bob");
    expect(await getUserState("spaces")).toEqual(["bob-space"]);
  });

  it("shared keys are not prefixed", async () => {
    setActivePubkey("pk123");
    await saveUserState("session", { token: "abc" });
    // Should be stored without prefix
    const db = await getDB();
    const stored = await db.get("user_state", "session");
    expect(stored).toBeDefined();
    expect(stored!.data).toEqual({ token: "abc" });
  });

  it("clearAccountState only removes that account's keys", async () => {
    setActivePubkey("pk-alice");
    await saveUserState("spaces", ["alice"]);
    await saveUserState("dm_state", { msgs: [] });

    setActivePubkey("pk-bob");
    await saveUserState("spaces", ["bob"]);

    await clearAccountState("pk-alice");

    // Alice's data should be gone
    setActivePubkey("pk-alice");
    expect(await getUserState("spaces")).toBeUndefined();

    // Bob's data should remain
    setActivePubkey("pk-bob");
    expect(await getUserState("spaces")).toEqual(["bob"]);
  });

  it("updateUserState applies every one of several changes made at once", async () => {
    const add = (n: number) => updateUserState<number[]>("numbers", (current = []) => [...current, n]);
    await Promise.all([add(1), add(2), add(3)]);
    expect(await getUserState("numbers")).toEqual([1, 2, 3]);
  });

  it("updateUserState writes under the account that was active when it was called", async () => {
    setActivePubkey("pk-alice");
    const writing = updateUserState("spaces", () => ["alice-space"]);
    setActivePubkey("pk-bob");
    await writing;
    expect(await getUserState("spaces")).toBeUndefined();
    setActivePubkey("pk-alice");
    expect(await getUserState("spaces")).toEqual(["alice-space"]);
  });
});

/**
 * Music kept only on this computer has no copy on a relay, and nothing in the
 * event itself says so: only this list does. The event stays in the cache when
 * its owner logs out, so the list has to stay with it, or the upkeep would take
 * the music for something that can be fetched again.
 */
describe("the list of releases that exist only on this computer", () => {
  it("is kept by a logout, which clears everything else", async () => {
    setActivePubkey("pk-alice");
    await addLocalEventId("track-1");
    await saveUserState("dm_state", { private: true });
    setActivePubkey(null);
    await saveUserState("session", { accounts: [] });

    await clearAllUserState();

    expect(await (await getDB()).getAllKeys("user_state")).toEqual(["pk-alice:music_local_ids"]);
    setActivePubkey("pk-alice");
    expect([...(await getLocalEventIds())]).toEqual(["track-1"]);
  });

  it("is kept when its account is removed, which clears the rest of that account", async () => {
    setActivePubkey("pk-alice");
    await addLocalEventId("track-1");
    await saveUserState("dm_state", { private: true });
    await clearAccountState("pk-alice");
    expect(await (await getDB()).getAllKeys("user_state")).toEqual(["pk-alice:music_local_ids"]);
  });

  // The tracks of a new album are saved three at a time.
  it("holds every track of an album whose tracks were saved at the same time", async () => {
    await Promise.all(["t1", "t2", "t3"].map(addLocalEventId));
    expect([...(await getLocalEventIds())].sort()).toEqual(["t1", "t2", "t3"]);
    await Promise.all(["t1", "t3"].map(removeLocalEventId));
    expect([...(await getLocalEventIds())]).toEqual(["t2"]);
  });
});
