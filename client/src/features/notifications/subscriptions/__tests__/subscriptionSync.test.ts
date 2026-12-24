import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NostrEvent } from "@/types/nostr";

const APP = "wss://app.example";
vi.mock("@/lib/nostr/constants", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/constants")>()),
  APP_RELAY: "wss://app.example",
}));
const net = vi.hoisted(() => ({ appStatus: "connected" }));
const relays = vi.hoisted(() => ({
  subscribe: vi.fn(),
  closeSubscription: vi.fn(),
  getWriteRelays: vi.fn(() => [{ url: "wss://write.example" }]),
  onReconnect: vi.fn((_cb: (relayUrl: string) => void) => () => {}),
  getAllConnections: vi.fn(() => new Map([["wss://app.example", { getStatus: () => net.appStatus }]])),
}));
vi.mock("@/lib/nostr/relayManager", () => ({ relayManager: relays }));
// "Encryption" that tests can read: the plaintext behind a marker.
const crypto = vi.hoisted(() => ({
  nip44Encrypt: vi.fn(async (_pk: string, text: string) => `enc:${text}`),
  nip44Decrypt: vi.fn(async (_pk: string, text: string) => {
    if (!text.startsWith("enc:")) throw new Error("bad");
    return text.slice(4);
  }),
}));
vi.mock("@/lib/nostr/nip44", () => crypto);
const publishing = vi.hoisted(() => ({ signAndPublish: vi.fn() }));
vi.mock("@/lib/nostr/publish", () => publishing);
const verify = vi.hoisted(() => ({ verifyEventSync: vi.fn(() => true) }));
vi.mock("@/lib/nostr/verifyEvent", () => verify);
const server = vi.hoisted(() => ({ updateNotificationPreferences: vi.fn() }));
vi.mock("@/lib/api/notifications", () => server);

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { watchPubkey, unwatchPubkey, restoreNotificationState } from "@/store/slices/notificationSlice";
import { startSubscriptionSync, stopSubscriptionSync } from "../subscriptionSync";
import { NOTIFICATIONS_RECORD_D_TAG } from "../notificationsRecord";

const ME = "a".repeat(64);
const ADA = "b".repeat(64);
const BO = "c".repeat(64);
const NOW = 1_800_000_000;

type SubOpts = {
  onEvent: (e: NostrEvent, relay: string) => void;
  onEOSE: (subId: string, relay: string) => void;
  filters: unknown[];
  relayUrls: string[];
};
const last = <T,>(calls: T[]): T => calls[calls.length - 1];
const lastSub = (): SubOpts => last(relays.subscribe.mock.calls)[0] as SubOpts;

function copy(body: unknown, created_at: number, overrides: Partial<NostrEvent> = {}): NostrEvent {
  return {
    id: `id-${created_at}-${Math.random()}`,
    pubkey: ME,
    kind: 30078,
    created_at,
    tags: [["d", NOTIFICATIONS_RECORD_D_TAG]],
    content: `enc:${JSON.stringify(body)}`,
    sig: "s",
    ...overrides,
  };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** The body of the last record published. */
function published(): Record<string, unknown> {
  const unsigned = last(publishing.signAndPublish.mock.calls)[0] as { content: string };
  return JSON.parse(unsigned.content.slice(4));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  net.appStatus = "connected";
  relays.onReconnect.mockClear();
  let n = 0;
  relays.subscribe.mockReset().mockImplementation(() => `rsub-${++n}`);
  relays.closeSubscription.mockReset();
  crypto.nip44Decrypt.mockClear();
  publishing.signAndPublish.mockReset().mockImplementation(async (u: { created_at: number }) => ({ ...u, id: "pub", sig: "s" }));
  verify.verifyEventSync.mockReset().mockReturnValue(true);
  server.updateNotificationPreferences.mockReset().mockResolvedValue(undefined);
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
});

afterEach(() => {
  stopSubscriptionSync();
  vi.useRealTimers();
});

describe("the shared subscription list", () => {
  it("asks the app relay and the write relays for the record, and leaves the subscription open", () => {
    startSubscriptionSync(ME);
    expect(lastSub().filters).toEqual([{ kinds: [30078], authors: [ME], "#d": [NOTIFICATIONS_RECORD_D_TAG] }]);
    expect(lastSub().relayUrls).toEqual([APP, "wss://write.example"]);
  });

  it("takes a newer list from the record, and keeps mine against an older one", async () => {
    // A list published in an earlier session: nothing pending.
    store.dispatch(restoreNotificationState({ watched: { [ADA]: { since: 1 } }, watchedAt: NOW - 100 }));
    startSubscriptionSync(ME);

    lastSub().onEvent(copy({ v: 1, updatedAt: NOW - 200, watched: { [BO]: { since: 1 } } }, NOW - 200), APP);
    await settle();
    expect(Object.keys(store.getState().notifications.watched)).toEqual([ADA]);

    lastSub().onEvent(copy({ v: 1, updatedAt: NOW - 50, watched: { [BO]: { since: 1 } } }, NOW - 50), APP);
    await settle();
    expect(store.getState().notifications.watched).toEqual({ [BO]: { since: 1 } });
    expect(store.getState().notifications.watchedAt).toBe(NOW - 50);
  });

  it("a subscribe made before the record was read adds to the record's list, never replaces it", async () => {
    const CY = "d".repeat(64);
    startSubscriptionSync(ME);
    store.dispatch(watchPubkey({ pubkey: CY, at: NOW }));
    // Twenty people subscribed on another device, stamped earlier.
    const theirs = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [i.toString(16).padStart(64, "0"), { since: 5 }]),
    );
    lastSub().onEvent(copy({ v: 1, updatedAt: NOW - 500, watched: theirs }, NOW - 500), APP);
    lastSub().onEOSE("rsub-1", APP);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(Object.keys(published().watched as object)).toHaveLength(21);
    expect(server.updateNotificationPreferences).toHaveBeenCalledWith({
      watchedPubkeys: expect.arrayContaining([CY, ...Object.keys(theirs)]),
    });
    expect(store.getState().notifications.watchedEdits).toEqual({});
  });

  it("republishes the merge when the copy relays keep lost part of it", async () => {
    const X = "e".repeat(64);
    startSubscriptionSync(ME);
    // Mine, with X, stamped 300…
    lastSub().onEvent(copy({ v: 1, updatedAt: NOW - 300, watched: { [X]: { since: 1 } } }, NOW - 300), "wss://write.example");
    // …and a later copy from an app that had not read it: an older list,
    // a newer space setting.
    const modes = { s1: { mode: "nothing", updatedAt: NOW - 90 } };
    lastSub().onEvent(copy({ v: 1, updatedAt: NOW - 600, watched: {}, spaceModes: modes }, NOW - 100), APP);
    lastSub().onEOSE("rsub-1", APP);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(publishing.signAndPublish).toHaveBeenCalledTimes(1);
    expect(published()).toEqual({ v: 1, updatedAt: NOW - 300, watched: { [X]: { since: 1 } }, spaceModes: modes });
    expect(Object.keys(store.getState().notifications.watched)).toEqual([X]);
  });

  it("publishes nothing when the copy relays keep is the whole merge", async () => {
    startSubscriptionSync(ME);
    const body = { v: 1, updatedAt: NOW - 300, watched: { [BO]: { since: 1 } } };
    lastSub().onEvent(copy({ v: 1, updatedAt: NOW - 400, watched: {} }, NOW - 400), APP);
    lastSub().onEvent(copy(body, NOW - 300), APP);
    lastSub().onEOSE("rsub-1", APP);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publishing.signAndPublish).not.toHaveBeenCalled();
  });

  it("publishes a newer list of mine only after the app relay answered, keeping every other field", async () => {
    startSubscriptionSync(ME);
    const theirs = {
      v: 1,
      updatedAt: NOW - 500,
      prefs: { replies: false },
      spaceModes: { s1: { mode: "nothing", suppressEveryone: false, updatedAt: 7 } },
      somethingNew: [1, 2],
      watched: {},
    };
    lastSub().onEvent(copy(theirs, NOW - 500), APP);
    await settle();
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publishing.signAndPublish).not.toHaveBeenCalled();

    lastSub().onEOSE("rsub-1", "wss://write.example"); // not the authority
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publishing.signAndPublish).not.toHaveBeenCalled();

    lastSub().onEOSE("rsub-1", APP);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(publishing.signAndPublish).toHaveBeenCalledTimes(1);
    expect(published()).toEqual({
      ...theirs,
      updatedAt: NOW,
      watched: { [ADA]: { since: NOW } },
    });
    const [unsigned, targets] = publishing.signAndPublish.mock.calls[0] as [{ created_at: number; tags: string[][] }, string[]];
    expect(unsigned.tags).toEqual([["d", NOTIFICATIONS_RECORD_D_TAG]]);
    expect(unsigned.created_at).toBeGreaterThan(NOW - 500);
    expect(targets).toEqual([APP, "wss://write.example"]);
  });

  it("then tells the push server the same list", async () => {
    startSubscriptionSync(ME);
    lastSub().onEOSE("rsub-1", APP);
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW }));
    store.dispatch(watchPubkey({ pubkey: BO, at: NOW }));
    await vi.advanceTimersByTimeAsync(2_000);

    expect(server.updateNotificationPreferences).toHaveBeenCalledWith({ watchedPubkeys: [ADA, BO] });
  });

  it("asks the push server again a minute after it failed", async () => {
    server.updateNotificationPreferences.mockRejectedValueOnce(new Error("offline"));
    startSubscriptionSync(ME);
    lastSub().onEOSE("rsub-1", APP);
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(server.updateNotificationPreferences).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.updateNotificationPreferences).toHaveBeenCalledTimes(2);
  });

  it("starts a record when there is none anywhere", async () => {
    startSubscriptionSync(ME);
    lastSub().onEOSE("rsub-1", APP);
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(published()).toEqual({ v: 1, updatedAt: NOW, watched: { [ADA]: { since: NOW } } });
  });

  it("waits for a copy still being decrypted when the answer comes", async () => {
    let release!: (text: string) => void;
    crypto.nip44Decrypt.mockImplementationOnce(() => new Promise((r) => (release = r)));
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW - 1000 }));
    startSubscriptionSync(ME);
    lastSub().onEvent(copy({}, NOW - 10), APP);
    lastSub().onEOSE("rsub-1", APP);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publishing.signAndPublish).not.toHaveBeenCalled();

    // Once read, my unpublished subscribe goes on top of it.
    release(JSON.stringify({ v: 1, updatedAt: NOW - 10, prefs: { a: true }, watched: { [BO]: { since: 2 } } }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publishing.signAndPublish).toHaveBeenCalledTimes(1);
    expect(published()).toMatchObject({ prefs: { a: true }, watched: { [BO]: { since: 2 }, [ADA]: { since: NOW - 1000 } } });
  });

  it("never publishes over a copy it cannot read, or one from a later version", async () => {
    startSubscriptionSync(ME);
    lastSub().onEvent(copy({}, NOW - 10, { content: "garbage" }), APP);
    lastSub().onEOSE("rsub-1", APP);
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publishing.signAndPublish).not.toHaveBeenCalled();

    stopSubscriptionSync();
    startSubscriptionSync(ME);
    lastSub().onEvent(copy({ v: 2, updatedAt: NOW - 10, watched: {} }, NOW - 10), APP);
    lastSub().onEOSE("rsub-2", APP);
    store.dispatch(watchPubkey({ pubkey: BO, at: NOW }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publishing.signAndPublish).not.toHaveBeenCalled();
  });

  it("ignores copies that are not this account's record or not validly signed", async () => {
    startSubscriptionSync(ME);
    const body = { v: 1, updatedAt: NOW, watched: { [BO]: { since: 1 } } };
    lastSub().onEvent(copy(body, NOW, { pubkey: ADA }), APP);
    lastSub().onEvent(copy(body, NOW, { tags: [["d", "other"]] }), APP);
    verify.verifyEventSync.mockReturnValueOnce(false);
    lastSub().onEvent(copy(body, NOW), APP);
    await settle();
    expect(store.getState().notifications.watched).toEqual({});
  });

  it("publishes nothing while the app relay has not answered, and asks again later", async () => {
    startSubscriptionSync(ME);
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW }));
    await vi.advanceTimersByTimeAsync(8_000 + 30_000);
    expect(publishing.signAndPublish).not.toHaveBeenCalled();
    expect(relays.subscribe).toHaveBeenCalledTimes(2);
    expect(relays.closeSubscription).toHaveBeenCalledWith("rsub-1");

    lastSub().onEOSE("rsub-2", APP);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(publishing.signAndPublish).toHaveBeenCalledTimes(1);
  });

  it("an unsubscribe is published like a subscribe", async () => {
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW - 100 }));
    startSubscriptionSync(ME);
    lastSub().onEvent(copy({ v: 1, updatedAt: NOW - 100, watched: { [ADA]: { since: NOW - 100 } } }, NOW - 100), APP);
    lastSub().onEOSE("rsub-1", APP);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(publishing.signAndPublish).not.toHaveBeenCalled();

    store.dispatch(unwatchPubkey({ pubkey: ADA, at: NOW }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(published()).toMatchObject({ watched: {}, updatedAt: NOW });
  });

  it("stops: closes the subscription and publishes nothing for the old account", async () => {
    const stop = startSubscriptionSync(ME);
    lastSub().onEOSE("rsub-1", APP);
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW }));
    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(relays.closeSubscription).toHaveBeenCalledWith("rsub-1");
    expect(publishing.signAndPublish).not.toHaveBeenCalled();
  });

  it("a copy that lands while a publish is out is folded onto it, not lost", async () => {
    store.dispatch(restoreNotificationState({ watched: { [ADA]: { since: 1 } }, watchedAt: NOW - 100 }));
    startSubscriptionSync(ME);
    lastSub().onEvent(copy({ v: 1, updatedAt: NOW - 100, prefs: { p: "old" }, watched: { [ADA]: { since: 1 } } }, NOW - 100), APP);
    lastSub().onEOSE("rsub-1", APP);
    await settle();

    // The first publish waits on the signer…
    let release!: () => void;
    publishing.signAndPublish.mockImplementationOnce(
      (u: { created_at: number }) => new Promise((r) => (release = () => r({ ...u, id: "pub1", sig: "s" }))),
    );
    store.dispatch(watchPubkey({ pubkey: BO, at: NOW }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(publishing.signAndPublish).toHaveBeenCalledTimes(1);

    // …while another device changes its preferences.
    vi.setSystemTime((NOW + 5) * 1000);
    lastSub().onEvent(copy({ v: 1, updatedAt: NOW + 5, prefs: { p: "new" }, watched: { [ADA]: { since: 1 } } }, NOW + 5), APP);
    await settle();
    release();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(published()).toMatchObject({ prefs: { p: "new" } });
    expect(Object.keys(published().watched as object).sort()).toEqual([ADA, BO].sort());
  });

  it.each([
    ["after", 3],
    ["before", -1],
  ])(
    "a list from another device that lands while my publish waits on the signer (signed %s mine) is published merged",
    async (_when, offset) => {
      const ZED = "d".repeat(64);
      store.dispatch(restoreNotificationState({ watched: { [ADA]: { since: 1 } }, watchedAt: NOW - 100 }));
      startSubscriptionSync(ME);
      lastSub().onEvent(copy({ v: 1, updatedAt: NOW - 100, watched: { [ADA]: { since: 1 } } }, NOW - 100), APP);
      lastSub().onEOSE("rsub-1", APP);
      await settle();

      let release!: () => void;
      let signedAt = 0;
      publishing.signAndPublish.mockImplementationOnce(
        (u: { created_at: number }) =>
          new Promise((r) => {
            signedAt = u.created_at;
            release = () => r({ ...u, id: "pub1", sig: "s" });
          }),
      );
      store.dispatch(watchPubkey({ pubkey: BO, at: NOW }));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(publishing.signAndPublish).toHaveBeenCalledTimes(1);

      // Another device subscribed to someone two seconds before my edit.
      lastSub().onEvent(
        copy({ v: 1, updatedAt: NOW - 2, watched: { [ADA]: { since: 1 }, [ZED]: { since: NOW - 2 } } }, signedAt + offset),
        APP,
      );
      await settle();
      release();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(Object.keys(store.getState().notifications.watched).sort()).toEqual([ADA, BO, ZED].sort());
      expect(Object.keys(published().watched as object).sort()).toEqual([ADA, BO, ZED].sort());
      expect(store.getState().notifications.watchedEdits).toEqual({});
    },
  );

  describe("while the app relay is out of reach", () => {
    const ZED = "d".repeat(64);
    const reconnect = () => {
      net.appStatus = "connected";
      for (const [cb] of relays.onReconnect.mock.calls) cb(APP);
    };

    it("an edit waits, and goes out merged with what another device published meanwhile", async () => {
      store.dispatch(restoreNotificationState({ watched: { [ADA]: { since: 1 } }, watchedAt: NOW - 100 }));
      startSubscriptionSync(ME);
      lastSub().onEvent(copy({ v: 1, updatedAt: NOW - 100, watched: { [ADA]: { since: 1 } } }, NOW - 100), APP);
      lastSub().onEOSE("rsub-1", APP);
      await settle();

      net.appStatus = "disconnected";
      // Meanwhile a phone subscribes to someone; the relay has that copy.
      store.dispatch(watchPubkey({ pubkey: BO, at: NOW }));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(publishing.signAndPublish).not.toHaveBeenCalled();
      expect(Object.keys(store.getState().notifications.watchedEdits)).toEqual([BO]);

      // Back: the record is asked for again, and nothing goes out before the answer.
      reconnect();
      expect(relays.closeSubscription).toHaveBeenCalledWith("rsub-1");
      expect(relays.subscribe).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(publishing.signAndPublish).not.toHaveBeenCalled();

      lastSub().onEvent(
        copy({ v: 1, updatedAt: NOW - 60, prefs: { p: "new" }, watched: { [ADA]: { since: 1 }, [ZED]: { since: NOW - 60 } } }, NOW - 60),
        APP,
      );
      lastSub().onEOSE("rsub-2", APP);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(publishing.signAndPublish).toHaveBeenCalledTimes(1);
      expect(published()).toMatchObject({ prefs: { p: "new" } });
      expect(Object.keys(published().watched as object).sort()).toEqual([ADA, BO, ZED].sort());
    });

    it("a reconnect of another relay asks for nothing again", async () => {
      startSubscriptionSync(ME);
      lastSub().onEOSE("rsub-1", APP);
      for (const [cb] of relays.onReconnect.mock.calls) cb("wss://write.example");
      expect(relays.subscribe).toHaveBeenCalledTimes(1);
    });

    it("an edit made before the drop but not yet out waits too", async () => {
      startSubscriptionSync(ME);
      lastSub().onEOSE("rsub-1", APP);
      await settle();
      store.dispatch(watchPubkey({ pubkey: BO, at: NOW }));
      net.appStatus = "disconnected"; // inside the publish debounce
      await vi.advanceTimersByTimeAsync(5_000);
      expect(publishing.signAndPublish).not.toHaveBeenCalled();

      reconnect();
      lastSub().onEOSE("rsub-2", APP);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(publishing.signAndPublish).toHaveBeenCalledTimes(1);
      expect(Object.keys(published().watched as object)).toEqual([BO]);
    });
  });
});
