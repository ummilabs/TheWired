import { describe, it, expect } from "vitest";
import { identitySlice } from "../identitySlice";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { lunaVega, niaOkafor } from "@/__tests__/fixtures/testUsers";

const {
  login,
  logout,
  setProfile,
  markProfileChecked,
  setRelayList,
  setDMRelayList,
  setFollowList,
  setMuteList,
  startMuteOp,
  endMuteOp,
  setPinnedNotes,
  setKnownFollowers,
  addKnownFollower,
  setAccounts,
  setSwitchingAccount,
} = identitySlice.actions;

describe("identitySlice", () => {
  // ─── login / logout ────────────────────────────

  it("sets pubkey and signerType on login", () => {
    const store = createTestStore();
    store.dispatch(login({ pubkey: lunaVega.pubkey, signerType: "tauri_keystore" }));
    const state = store.getState().identity;
    expect(state.pubkey).toBe(lunaVega.pubkey);
    expect(state.signerType).toBe("tauri_keystore");
  });

  it("resets state to initial on logout", () => {
    const store = createTestStore();
    store.dispatch(login({ pubkey: lunaVega.pubkey, signerType: "nip07" }));
    store.dispatch(logout());
    const state = store.getState().identity;
    expect(state.pubkey).toBeNull();
    expect(state.signerType).toBeNull();
    expect(state.profile).toBeNull();
  });

  // ─── setProfile ────────────────────────────────

  it("sets profile when createdAt is newer", () => {
    const store = createTestStore();
    store.dispatch(
      setProfile({
        profile: { name: "Luna", about: "test" },
        createdAt: 100,
      }),
    );
    expect(store.getState().identity.profile?.name).toBe("Luna");
    expect(store.getState().identity.profileCreatedAt).toBe(100);
  });

  it("rejects profile when createdAt is older", () => {
    const store = createTestStore();
    store.dispatch(setProfile({ profile: { name: "Luna" }, createdAt: 200 }));
    store.dispatch(setProfile({ profile: { name: "Old" }, createdAt: 100 }));
    expect(store.getState().identity.profile?.name).toBe("Luna");
    expect(store.getState().identity.profileCreatedAt).toBe(200);
  });

  it("rejects profile with equal createdAt (strict greater-than guard)", () => {
    const store = createTestStore();
    store.dispatch(setProfile({ profile: { name: "V1" }, createdAt: 100 }));
    store.dispatch(setProfile({ profile: { name: "V2" }, createdAt: 100 }));
    // The slice uses strict > check, so equal timestamps are rejected
    expect(store.getState().identity.profile?.name).toBe("V1");
  });

  // ─── profileChecked (a relay has answered) ─────

  it("starts with profileChecked false", () => {
    const store = createTestStore();
    expect(store.getState().identity.profileChecked).toBe(false);
  });

  it("marks profileChecked true once a profile is set", () => {
    const store = createTestStore();
    store.dispatch(setProfile({ profile: { name: "Luna" }, createdAt: 100 }));
    expect(store.getState().identity.profileChecked).toBe(true);
  });

  it("the copy kept on this computer is shown, and does not count as an answer", () => {
    const store = createTestStore();
    store.dispatch(setProfile({ profile: { name: "Kept" }, createdAt: 200, isKept: true }));
    expect(store.getState().identity.profile?.name).toBe("Kept");
    expect(store.getState().identity.profileChecked).toBe(false);

    // A relay that is behind has answered all the same.
    store.dispatch(setProfile({ profile: { name: "Stale" }, createdAt: 100 }));
    expect(store.getState().identity.profile?.name).toBe("Kept");
    expect(store.getState().identity.profileChecked).toBe(true);
  });

  it("markProfileChecked says that a relay has answered without a profile", () => {
    const store = createTestStore();
    store.dispatch(markProfileChecked());
    expect(store.getState().identity.profileChecked).toBe(true);
    expect(store.getState().identity.profile).toBeNull();
    expect(store.getState().identity.profileCreatedAt).toBe(0);
  });

  it("resets profileChecked on logout", () => {
    const store = createTestStore();
    store.dispatch(markProfileChecked());
    store.dispatch(logout());
    expect(store.getState().identity.profileChecked).toBe(false);
  });

  // ─── setRelayList ──────────────────────────────

  it("sets relay list when createdAt is newer", () => {
    const store = createTestStore();
    const entries = [{ url: "wss://r1.com", mode: "read+write" as const }];
    store.dispatch(setRelayList({ entries, createdAt: 100 }));
    expect(store.getState().identity.relayList).toHaveLength(1);
  });

  it("rejects relay list when createdAt is older", () => {
    const store = createTestStore();
    const e1 = [{ url: "wss://r1.com", mode: "read+write" as const }];
    const e2 = [{ url: "wss://r2.com", mode: "read" as const }];
    store.dispatch(setRelayList({ entries: e1, createdAt: 200 }));
    store.dispatch(setRelayList({ entries: e2, createdAt: 100 }));
    expect(store.getState().identity.relayList[0].url).toBe("wss://r1.com");
  });

  it("accepts relay list with createdAt 0 from initial state (cache load)", () => {
    const store = createTestStore();
    const entries = [{ url: "wss://cached.com", mode: "read+write" as const }];
    store.dispatch(setRelayList({ entries, createdAt: 0 }));
    expect(store.getState().identity.relayList).toHaveLength(1);
    expect(store.getState().identity.relayList[0].url).toBe("wss://cached.com");
  });

  it("allows relay event to override cache (equal createdAt 0)", () => {
    const store = createTestStore();
    const cached = [{ url: "wss://cached.com", mode: "read+write" as const }];
    const fromRelay = [{ url: "wss://relay.com", mode: "read" as const }];
    store.dispatch(setRelayList({ entries: cached, createdAt: 0 }));
    store.dispatch(setRelayList({ entries: fromRelay, createdAt: 1000 }));
    expect(store.getState().identity.relayList[0].url).toBe("wss://relay.com");
  });

  // ─── setFollowList ─────────────────────────────

  it("sets follow list with timestamp guard", () => {
    const store = createTestStore();
    store.dispatch(setFollowList({ follows: ["pk1", "pk2"], createdAt: 100 }));
    expect(store.getState().identity.followList).toEqual(["pk1", "pk2"]);
  });

  it("rejects older follow list", () => {
    const store = createTestStore();
    store.dispatch(setFollowList({ follows: ["pk1"], createdAt: 200 }));
    store.dispatch(setFollowList({ follows: ["pk2"], createdAt: 100 }));
    expect(store.getState().identity.followList).toEqual(["pk1"]);
  });

  it("accepts follow list with createdAt 0 from initial state (cache load)", () => {
    const store = createTestStore();
    // Simulates loginFlow step 5c: cached follow list dispatched with createdAt: 0
    store.dispatch(setFollowList({ follows: ["pk1", "pk2"], createdAt: 0 }));
    expect(store.getState().identity.followList).toEqual(["pk1", "pk2"]);
    expect(store.getState().identity.followListCreatedAt).toBe(0);
  });

  it("allows relay event to override cached follow list", () => {
    const store = createTestStore();
    // Cache load
    store.dispatch(setFollowList({ follows: ["pk1"], createdAt: 0 }));
    // Relay event arrives with real timestamp
    store.dispatch(setFollowList({ follows: ["pk1", "pk2", "pk3"], createdAt: 1700000000 }));
    expect(store.getState().identity.followList).toEqual(["pk1", "pk2", "pk3"]);
    expect(store.getState().identity.followListCreatedAt).toBe(1700000000);
  });

  it("does not let stale relay event overwrite optimistic follow update", () => {
    const store = createTestStore();
    // Relay data loaded
    store.dispatch(setFollowList({ follows: ["pk1"], createdAt: 1700000000 }));
    // User follows someone new — optimistic update with current timestamp
    store.dispatch(setFollowList({ follows: ["pk1", "pk2"], createdAt: 1700000100 }));
    // Stale relay event arrives
    store.dispatch(setFollowList({ follows: ["pk1"], createdAt: 1700000000 }));
    expect(store.getState().identity.followList).toEqual(["pk1", "pk2"]);
  });

  // ─── mutes that are being saved ────────────────

  describe("mutes that are being saved", () => {
    const mute = (value: string, on = true) => ({ entry: { type: "word" as const, value }, on });
    const words = (store: ReturnType<typeof createTestStore>) => store.getState().identity.muteList.map((m) => m.value);

    it("stay on screen when a list without them arrives, each until it is saved itself", () => {
      const store = createTestStore();
      store.dispatch(startMuteOp(mute("one")));
      store.dispatch(startMuteOp(mute("two")));
      store.dispatch(endMuteOp({ ...mute("one"), saved: true }));
      store.dispatch(setMuteList({ mutes: [mute("one").entry], createdAt: 5 }));
      expect(words(store)).toEqual(["one", "two"]);
      store.dispatch(endMuteOp({ ...mute("two"), saved: true }));
      store.dispatch(setMuteList({ mutes: [], createdAt: 6 }));
      expect(words(store)).toEqual([]);
    });

    it("on, off and on again: the first one failing does not undo the last", () => {
      const store = createTestStore();
      store.dispatch(startMuteOp(mute("gm")));
      store.dispatch(startMuteOp(mute("gm", false)));
      store.dispatch(startMuteOp(mute("gm")));
      store.dispatch(endMuteOp({ ...mute("gm"), saved: false }));
      expect(words(store)).toEqual(["gm"]);
    });
  });

  // ─── setMuteList ───────────────────────────────

  it("sets mute list with timestamp guard", () => {
    const store = createTestStore();
    store.dispatch(
      setMuteList({
        mutes: [{ type: "pubkey", value: "pk1" }],
        createdAt: 100,
      }),
    );
    expect(store.getState().identity.muteList).toHaveLength(1);
  });

  it("rejects older mute list", () => {
    const store = createTestStore();
    store.dispatch(
      setMuteList({
        mutes: [{ type: "pubkey", value: "new" }],
        createdAt: 200,
      }),
    );
    store.dispatch(
      setMuteList({
        mutes: [{ type: "pubkey", value: "old" }],
        createdAt: 100,
      }),
    );
    expect(store.getState().identity.muteList[0].value).toBe("new");
  });

  // ─── setPinnedNotes ────────────────────────────

  it("sets pinned notes with timestamp guard", () => {
    const store = createTestStore();
    store.dispatch(setPinnedNotes({ noteIds: ["n1", "n2"], createdAt: 100 }));
    expect(store.getState().identity.pinnedNoteIds).toEqual(["n1", "n2"]);
  });

  it("accepts pinned notes with createdAt 0 from initial state (cache load)", () => {
    const store = createTestStore();
    store.dispatch(setPinnedNotes({ noteIds: ["n1"], createdAt: 0 }));
    expect(store.getState().identity.pinnedNoteIds).toEqual(["n1"]);
  });

  // ─── setDMRelayList ────────────────────────────

  it("sets DM relay list with timestamp guard", () => {
    const store = createTestStore();
    store.dispatch(
      setDMRelayList({ relays: ["wss://dm.com"], createdAt: 100 }),
    );
    expect(store.getState().identity.dmRelayList).toEqual(["wss://dm.com"]);
  });

  it("accepts DM relay list with createdAt 0 from initial state (cache load)", () => {
    const store = createTestStore();
    store.dispatch(setDMRelayList({ relays: ["wss://dm-cached.com"], createdAt: 0 }));
    expect(store.getState().identity.dmRelayList).toEqual(["wss://dm-cached.com"]);
  });

  it("accepts mute list with createdAt 0 from initial state (cache load)", () => {
    const store = createTestStore();
    store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: "pk1" }], createdAt: 0 }));
    expect(store.getState().identity.muteList).toHaveLength(1);
  });

  // ─── Known followers ──────────────────────────

  it("sets known followers", () => {
    const store = createTestStore();
    store.dispatch(setKnownFollowers(["pk1", "pk2"]));
    expect(store.getState().identity.knownFollowers).toEqual(["pk1", "pk2"]);
  });

  it("adds a known follower with dedup", () => {
    const store = createTestStore();
    store.dispatch(setKnownFollowers(["pk1"]));
    store.dispatch(addKnownFollower("pk2"));
    store.dispatch(addKnownFollower("pk1")); // duplicate
    expect(store.getState().identity.knownFollowers).toEqual(["pk1", "pk2"]);
  });

  // ─── Multi-account ─────────────────────────────

  it("sets accounts list", () => {
    const store = createTestStore();
    const accounts = [
      { pubkey: lunaVega.pubkey, signerType: "tauri_keystore" as const, addedAt: 1000 },
      { pubkey: niaOkafor.pubkey, signerType: "tauri_keystore" as const, addedAt: 2000 },
    ];
    store.dispatch(setAccounts(accounts));
    expect(store.getState().identity.accounts).toHaveLength(2);
  });

  it("sets switchingAccount flag", () => {
    const store = createTestStore();
    store.dispatch(setSwitchingAccount(true));
    expect(store.getState().identity.switchingAccount).toBe(true);
    store.dispatch(setSwitchingAccount(false));
    expect(store.getState().identity.switchingAccount).toBe(false);
  });
});
