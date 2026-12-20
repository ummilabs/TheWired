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

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { setThreadFollow } from "@/store/slices/notificationSlice";
import { startThreadSubsSync } from "../threadSubsSync";
import { THREAD_SUBS_D_TAG } from "../threadSubsRecord";

const ME = "a".repeat(64);
const R1 = "1".repeat(64);
const R2 = "2".repeat(64);
const NOW = 1_800_000_000;

type SubOpts = {
  onEvent: (e: NostrEvent, relay: string) => void;
  onEOSE: (subId: string, relay: string) => void;
  filters: unknown[];
};
const last = <T,>(calls: T[]): T => calls[calls.length - 1];
const lastSub = (): SubOpts => last(relays.subscribe.mock.calls)[0] as SubOpts;

function copy(body: unknown, created_at: number): NostrEvent {
  return {
    id: `id-${created_at}-${Math.random()}`,
    pubkey: ME,
    kind: 30078,
    created_at,
    tags: [["d", THREAD_SUBS_D_TAG]],
    content: `enc:${JSON.stringify(body)}`,
    sig: "s",
  };
}

function published(): Record<string, unknown> {
  const unsigned = last(publishing.signAndPublish.mock.calls)[0] as { content: string };
  return JSON.parse(unsigned.content.slice(4));
}

let stop: () => void = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  net.appStatus = "connected";
  let n = 0;
  relays.subscribe.mockReset().mockImplementation(() => `rsub-${++n}`);
  relays.closeSubscription.mockReset();
  publishing.signAndPublish.mockReset().mockImplementation(async (u: { created_at: number }) => ({ ...u, id: "pub", sig: "s" }));
  verify.verifyEventSync.mockReset().mockReturnValue(true);
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
});

afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("the shared thread list", () => {
  it("asks for its own record", () => {
    stop = startThreadSubsSync(ME);
    expect(lastSub().filters).toEqual([{ kinds: [30078], authors: [ME], "#d": [THREAD_SUBS_D_TAG] }]);
  });

  it("merges a follow from another device with one made here, and publishes the union", async () => {
    store.dispatch(setThreadFollow({ rootId: R1, on: true, at: NOW - 10 }));
    stop = startThreadSubsSync(ME);
    lastSub().onEvent(copy({ v: 1, threads: { [R2]: NOW - 100 } }, NOW - 100), APP);
    lastSub().onEOSE("rsub-1", APP);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(store.getState().notifications.threadSubs).toEqual({ [R1]: NOW - 10, [R2]: NOW - 100 });
    expect(published()).toEqual({ v: 1, threads: { [R1]: NOW - 10, [R2]: NOW - 100 } });
  });

  it("an unfollow made later elsewhere wins over a follow made earlier here", async () => {
    store.dispatch(setThreadFollow({ rootId: R1, on: true, at: NOW - 50 }));
    stop = startThreadSubsSync(ME);
    lastSub().onEvent(copy({ v: 1, threads: { [R1]: -(NOW - 20) } }, NOW - 20), APP);
    lastSub().onEOSE("rsub-1", APP);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(store.getState().notifications.threadSubs).toEqual({ [R1]: -(NOW - 20) });
    expect(publishing.signAndPublish).not.toHaveBeenCalled();
  });

  it("publishes nothing when there is nothing anywhere, and nothing before the app relay answered", async () => {
    stop = startThreadSubsSync(ME);
    lastSub().onEOSE("rsub-1", APP);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publishing.signAndPublish).not.toHaveBeenCalled();

    stop();
    stop = startThreadSubsSync(ME);
    store.dispatch(setThreadFollow({ rootId: R1, on: true, at: NOW }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publishing.signAndPublish).not.toHaveBeenCalled();
    lastSub().onEOSE("rsub-2", APP);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(published()).toEqual({ v: 1, threads: { [R1]: NOW } });
  });

  it("repairs a copy relays keep that lost a follow another copy holds", async () => {
    stop = startThreadSubsSync(ME);
    lastSub().onEvent(copy({ v: 1, threads: { [R1]: NOW - 300 } }, NOW - 300), "wss://write.example");
    lastSub().onEvent(copy({ v: 1, threads: { [R2]: NOW - 200 } }, NOW - 200), APP);
    lastSub().onEOSE("rsub-1", APP);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(published()).toEqual({ v: 1, threads: { [R1]: NOW - 300, [R2]: NOW - 200 } });
  });
});
