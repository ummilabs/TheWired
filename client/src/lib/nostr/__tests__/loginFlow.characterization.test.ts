/**
 * Characterization of the login path: what `loginFlow` does today, recorded
 * as one ordered log of every store dispatch and every call it makes on its
 * collaborators (relay manager, subscription manager, signers, IndexedDB
 * state, persistence listeners, feature bootstraps).
 *
 * These are characterization traces, not a specification. They were recorded
 * from the code as it was, to prove that moving it changed nothing, so they
 * pin what the login path does, right or wrong. A log that changes means
 * behaviour changed. In a refactor that is a failure. In a fix or a feature it
 * is expected: re-record with `vitest -u` and read the diff, which is the
 * behaviour change. A log marked `KNOWN DEFECT` records behaviour that is
 * wrong today; fixing the defect is supposed to change it.
 *
 * They pin
 *  - login with each signer type (NIP-07, OS keychain, NIP-46 bunker),
 *  - session restore (multi-account, legacy, unavailable signer, re-entrancy),
 *  - the bootstrap order: what is hydrated from cache, what is subscribed,
 *    and what must be loaded before which subscription opens,
 *  - the relay-list (kind 10002) and DM-relay (kind 10050) bootstraps,
 *  - account switch, add, remove,
 *  - what a saved session forgets when a stored key is removed with nobody
 *    signed in (`features/identity/forgetSignedOutAccount.ts`, loaded on demand),
 *  - cleanup and logout: what is torn down, and in which order.
 *
 * The real `loginFlow`, store, slices and IndexedDB user state run; every
 * collaborator with a side effect is a logging stub. Stubs that stand for
 * I/O (IndexedDB, IPC, network) resolve on a later macrotask, as the real
 * ones do.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, onTestFinished, vi } from "vitest";

// Node's macrotask scheduler (jsdom's DOM typings do not declare it).
declare function setImmediate(callback: () => void): unknown;
// Nor its process, which hears of a rejection nobody caught.
declare const process: Record<"on" | "off", (event: "unhandledRejection", heard: () => void) => void>;

const h = vi.hoisted(() => {
  const log: string[] = [];
  /** 64-hex ids and pubkeys print as `#<hex without leading zeros>`. */
  const alias = (s: string) => s.replace(/[0-9a-f]{64}/g, (m) => "#" + (m.replace(/^0+/, "") || "0"));
  const fmt = (v: unknown): string => {
    if (typeof v === "function") return "<fn>";
    const json = JSON.stringify(v, (_k, val) => {
      if (typeof val === "function") return "<fn>";
      if (val instanceof Map) return { map: [...val.entries()] };
      if (val && typeof val === "object" && !Array.isArray(val) && typeof val.id === "string" && typeof val.sig === "string") {
        return `event:${val.id}`;
      }
      if (val && typeof val === "object" && typeof val.addressableId === "string" && Object.keys(val).length > 4) {
        return { addressableId: val.addressableId };
      }
      return val;
    });
    const out = alias(json ?? "undefined");
    return out.length > 260 ? `${out.slice(0, 260)}…` : out;
  };
  const call = (name: string, ...args: unknown[]) => {
    while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
    log.push(`${name}(${args.map(fmt).join(", ")})`);
  };
  /** Resolve on a later macrotask, like IndexedDB / IPC / the network. */
  const io = <T,>(value?: T): Promise<T> => new Promise((resolve) => setImmediate(() => resolve(value as T)));
  /** A persistence "start" stub: logs, and returns a stop function that logs. */
  const starter = (name: string) => (...args: unknown[]) => {
    call(name, ...args);
    return () => call(`stop:${name}`);
  };
  /** Wrap the named function exports of a real module so each call is logged. */
  const spyOn = <M extends Record<string, unknown>>(real: M, names: string[]): M => {
    const out: Record<string, unknown> = { ...real };
    for (const name of names) {
      const fn = real[name] as (...a: unknown[]) => unknown;
      out[name] = (...args: unknown[]) => {
        call(name, ...args);
        return fn(...args);
      };
    }
    return out as M;
  };

  interface Sub {
    via: "relayManager" | "subscriptionManager";
    params: {
      filters: Array<Record<string, unknown>>;
      relayUrls?: string[];
      onEvent?: (event: unknown, relayUrl?: string) => void;
      onEOSE?: (subId: string, relayUrl: string, answer?: unknown[]) => void;
    };
  }
  const cfg = {
    /** What the active signer answers for getPublicKey. */
    signerPubkey: "",
    detect: "nip07" as "nip07" | "tauri" | null,
    bootstrapFails: false,
    bunkerOffline: false,
    /** Accounts the keystore holds no key for: switching to one fails. */
    missingKeys: [] as string[],
    /** The keystore cannot store a new key: generate and import fail. */
    keyNotSaved: false,
    secretPubkeys: {} as Record<string, string>,
    generatedPubkey: "",
    storedProfile: undefined as unknown,
    spaces: [] as unknown[],
    mySpaces: [] as unknown[] | Error,
    /** Spaces that hide their member list from the viewer. */
    closedSpaces: [] as string[],
    /** What the server says about the viewer in a space (default: out, no ban). */
    standing: {} as Record<string, unknown>,
    /** What this device stored of the bell and the unread counts. */
    storedNotifications: null as null | Record<string, unknown>,
    members: new Map<string, unknown[]>(),
    channels: {} as Record<string, unknown[]>,
    categories: {} as Record<string, unknown>,
    eventsByKind: {} as Record<number, unknown[]>,
    heldProjectKeys: [] as string[],
    turnedOff: [] as string[],
    secrets: new Map<string, string>(),
    keychainLocked: false,
    connections: new Map<string, unknown>(),
    subs: [] as Sub[],
    relayCallbacks: null as null | Record<string, (...a: never[]) => void>,
    reconnectHandlers: [] as Array<() => void>,
    projectKeyListener: null as null | ((pk: string) => void),
    authUrlHandler: null as null | ((url: string) => void),
    /** What the DM flush writes. The real one writes the whole DM state. */
    writeDMState: null as null | (() => void),
  };
  return { log, fmt, call, io, starter, spyOn, cfg };
});

// ── Relay layer ──────────────────────────────────────────────────────────────
vi.mock("@/lib/nostr/relayManager", () => {
  const base: Record<string, unknown> = {
    setGlobalCallbacks: (cb: Record<string, (...a: never[]) => void>) => {
      h.call("relayManager.setGlobalCallbacks", Object.keys(cb));
      h.cfg.relayCallbacks = cb;
    },
    onReconnect: (fn: () => void) => {
      h.call("relayManager.onReconnect");
      h.cfg.reconnectHandlers.push(fn);
      return () => {
        h.call("stop:relayManager.onReconnect");
        h.cfg.reconnectHandlers = h.cfg.reconnectHandlers.filter((f) => f !== fn);
      };
    },
    connectToBootstrapAndWait: async () => {
      h.call("relayManager.connectToBootstrapAndWait");
      await h.io();
      if (h.cfg.bootstrapFails) throw new Error("offline (test)");
    },
    subscribe: (params: never) => {
      const p = params as { filters: Array<Record<string, unknown>>; relayUrls?: string[] };
      h.cfg.subs.push({ via: "relayManager", params });
      h.call("relayManager.subscribe", { filters: p.filters, relayUrls: p.relayUrls });
      return `rm-sub-${h.cfg.subs.length}`;
    },
    getAllConnections: () => h.cfg.connections,
    isReqOpen: () => true,
  };
  const relayManager = new Proxy(base, {
    get(target, key: string) {
      if (key in target) return target[key];
      if (key === "then") return undefined;
      return (...args: unknown[]) => h.call(`relayManager.${key}`, ...args);
    },
  });
  return { relayManager };
});
vi.mock("@/lib/nostr/subscriptionManager", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/subscriptionManager")>()),
  subscriptionManager: {
    subscribe: (params: never) => {
      const p = params as { filters: Array<Record<string, unknown>>; relayUrls?: string[] };
      h.cfg.subs.push({ via: "subscriptionManager", params });
      h.call("subscriptionManager.subscribe", { filters: p.filters, relayUrls: p.relayUrls });
      return `sm-sub-${h.cfg.subs.length}`;
    },
    closeAll: () => h.call("subscriptionManager.closeAll"),
  },
}));
vi.mock("@/lib/nostr/groupSubscriptions", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/groupSubscriptions")>()),
  startBackgroundChatSubs: (spaces: Array<{ id: string }>) => h.call("startBackgroundChatSubs", spaces.map((s) => s.id)),
  openBgChatSub: (space: { id: string }) => h.call("openBgChatSub", space.id),
  closeBgChatSub: (id: string) => h.call("closeBgChatSub", id),
  stopAllBgChatSubs: () => h.call("stopAllBgChatSubs"),
}));
vi.mock("@/lib/nostr/publishOutbox", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/publishOutbox")>()),
  publishOutbox: {
    handleOK: (...a: unknown[]) => h.call("publishOutbox.handleOK", ...a),
    replay: async () => h.call("publishOutbox.replay"),
    setHostVerdictHandler: () => {},
  },
}));
vi.mock("@/lib/nostr/kickHandler", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/kickHandler")>()),
  handlePotentialKick: async (...a: unknown[]) => h.call("handlePotentialKick", ...a),
}));
vi.mock("@/lib/nostr/relayList", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/relayList")>()),
  loadAndApplyDisabledRelays: async () => {
    h.call("loadAndApplyDisabledRelays");
    await h.io();
    if (h.cfg.turnedOff.length > 0) (await import("@/store")).store.dispatch(setDisabledRelays(h.cfg.turnedOff));
  },
}));
vi.mock("@/lib/nostr/dmRelayList", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/dmRelayList")>()),
  clearDMRelayCache: () => h.call("clearDMRelayCache"),
}));
vi.mock("@/lib/nostr/dmRelayListEnsure", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/dmRelayListEnsure")>()),
  keepOwnDMRelayList: async (...a: unknown[]) => {
    h.call("keepOwnDMRelayList", ...a);
    await h.io();
  },
}));
vi.mock("@/lib/nostr/publish", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/publish")>()),
  signAndPublish: async (unsigned: { kind: number; tags: string[][] }, relays: string[]) => {
    h.call("signAndPublish", { kind: unsigned.kind, tags: unsigned.tags }, relays);
    await h.io();
    return { ...unsigned, id: "published", sig: "" };
  },
}));
vi.mock("@/lib/nostr/eventPipeline", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/eventPipeline")>()),
  resetEventPipelineCaches: () => h.call("resetEventPipelineCaches"),
  processIncomingEvent: async () => {},
  flushEventPipeline: () => {},
}));
// The events here carry no real signature.
vi.mock("@/lib/nostr/verifyEvent", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/verifyEvent")>()),
  verifyEventSync: () => true,
}));
vi.mock("@/lib/nostr/verifyWorkerBridge", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/verifyWorkerBridge")>()),
  verifyBridge: {
    verify: async () => true,
    drainPending: () => h.call("verifyBridge.drainPending"),
    terminate: () => {},
  },
}));
vi.mock("@/lib/nostr/profileCache", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/profileCache")>()),
  profileCache: {
    clear: () => h.call("profileCache.clear"),
    handleProfileEvent: (e: unknown, relay?: string) => h.call("profileCache.handleProfileEvent", e, relay),
  },
}));

// ── Signers ──────────────────────────────────────────────────────────────────
function fakeSigner(kind: string) {
  return {
    getPublicKey: async () => {
      h.call(`${kind}.getPublicKey`);
      await h.io();
      return h.cfg.signerPubkey;
    },
    signEvent: async (e: unknown) => e,
  };
}
vi.mock("@/lib/nostr/signer", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/signer")>()),
  detectSigner: async () => {
    h.call("detectSigner");
    await h.io();
    return h.cfg.detect;
  },
  createSigner: async (type: string) => {
    h.call("createSigner", type);
    await h.io();
    return fakeSigner(`${type}Signer`);
  },
}));
vi.mock("@/lib/nostr/tauriSigner", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/tauriSigner")>()),
  TauriSigner: {
    switchAccount: async (pubkey: string) => {
      h.call("TauriSigner.switchAccount", pubkey);
      await h.io();
      if (h.cfg.missingKeys.includes(pubkey)) throw new Error("No key found for account (test)");
      h.cfg.signerPubkey = pubkey; // the Rust-side active key
    },
    importKey: async (secret: string) => {
      h.call("TauriSigner.importKey", secret);
      await h.io();
      if (h.cfg.keyNotSaved) throw new Error("Couldn't save the key on this computer (test)");
      h.cfg.signerPubkey = h.cfg.secretPubkeys[secret];
      return h.cfg.signerPubkey;
    },
    pubkeyForSecret: async (secret: string) => {
      h.call("TauriSigner.pubkeyForSecret", secret);
      await h.io();
      return h.cfg.secretPubkeys[secret];
    },
    generateKey: async () => {
      h.call("TauriSigner.generateKey");
      await h.io();
      if (h.cfg.keyNotSaved) throw new Error("Couldn't save the key on this computer (test)");
      h.cfg.signerPubkey = h.cfg.generatedPubkey;
      return h.cfg.generatedPubkey;
    },
    clearActive: async () => {
      h.call("TauriSigner.clearActive");
      await h.io();
    },
    logOut: async (pubkey: string) => {
      h.call("TauriSigner.logOut", pubkey);
      await h.io();
    },
  },
}));
vi.mock("@/lib/nostr/nip46Signer", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/nip46Signer")>()),
  Nip46Signer: {
    connect: async (uri: string, secret: Uint8Array, opts: { onAuthUrl: (u: string) => void; knownUserPubkey?: string }) => {
      h.call("Nip46Signer.connect", uri, `bytes:${secret.length}`, { knownUserPubkey: opts.knownUserPubkey });
      h.cfg.authUrlHandler = opts.onAuthUrl;
      await h.io();
      if (h.cfg.bunkerOffline) throw new Error("bunker offline (test)");
      return { ...fakeSigner("nip46Signer"), close: async () => h.call("nip46Signer.close") };
    },
  },
}));
vi.mock("@/lib/nostr/secretStore", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/secretStore")>()),
  setSecret: async (key: string, value: string) => {
    h.call("setSecret", key, value);
    await h.io();
    h.cfg.secrets.set(key, value);
  },
  getSecret: async (key: string) => {
    h.call("getSecret", key);
    await h.io();
    if (h.cfg.keychainLocked) throw "the keychain could not be read (-25308)";
    return h.cfg.secrets.get(key) ?? null;
  },
  deleteSecret: async (key: string) => {
    h.call("deleteSecret", key);
    await h.io();
    h.cfg.secrets.delete(key);
  },
  purgeWebSecrets: () => h.call("purgeWebSecrets"),
}));
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/core")>()),
  invoke: async (cmd: string, args?: unknown) => {
    h.call("invoke", cmd, args);
    await h.io();
  },
}));

// ── IndexedDB-backed state ───────────────────────────────────────────────────
vi.mock("@/lib/db/userStateStore", async (orig) =>
  h.spyOn(await orig<typeof import("@/lib/db/userStateStore")>(), [
    "setActivePubkey", "saveUserState", "getUserState", "getUserStateWithTime",
    "clearAllUserState", "clearAccountState", "migrateUnprefixedState",
  ]),
);
vi.mock("@/lib/db/eviction", () => ({ runUpkeep: async () => h.call("runUpkeep") }));
vi.mock("@/lib/db/profileStore", async (orig) => ({
  ...(await orig<typeof import("@/lib/db/profileStore")>()),
  getProfile: async (pubkey: string) => {
    h.call("getProfile", pubkey);
    await h.io();
    return h.cfg.storedProfile;
  },
}));
vi.mock("@/lib/db/spaceStore", async (orig) => ({
  ...(await orig<typeof import("@/lib/db/spaceStore")>()),
  loadSpaces: async () => {
    h.call("loadSpaces");
    await h.io();
    return h.cfg.spaces;
  },
  saveSpaces: async (spaces: Array<{ id: string }>) => {
    h.call("saveSpaces", spaces.map((s) => s.id));
    await h.io();
  },
  addSpaceToStore: async (space: { id: string }) => {
    h.call("addSpaceToStore", space.id);
    await h.io();
  },
  updateSpaceInStore: async (space: { id: string }) => {
    h.call("updateSpaceInStore", space.id);
    await h.io();
  },
  removeSpaceFromStore: async (id: string) => {
    h.call("removeSpaceFromStore", id);
    await h.io();
  },
}));
vi.mock("@/lib/db/spaceMembersStore", async (orig) => ({
  ...(await orig<typeof import("@/lib/db/spaceMembersStore")>()),
  loadAllMembers: async () => {
    h.call("loadAllMembers");
    await h.io();
    return h.cfg.members;
  },
}));
vi.mock("@/lib/db/channelStore", async (orig) => ({
  ...(await orig<typeof import("@/lib/db/channelStore")>()),
  loadChannels: async (spaceId: string) => {
    h.call("loadChannels", spaceId);
    await h.io();
    return h.cfg.channels[spaceId];
  },
  loadCategories: async (spaceId: string) => {
    h.call("loadCategories", spaceId);
    await h.io();
    return h.cfg.categories[spaceId];
  },
}));
vi.mock("@/lib/db/lastChannelCache", async (orig) => ({
  ...(await orig<typeof import("@/lib/db/lastChannelCache")>()),
  initLastChannelCache: async () => {
    h.call("initLastChannelCache");
    await h.io();
  },
  clearLastChannelCache: () => h.call("clearLastChannelCache"),
}));
vi.mock("@/lib/db/eventStore", async (orig) => ({
  ...(await orig<typeof import("@/lib/db/eventStore")>()),
  getEventsByKind: async (kind: number, limit: number) => {
    h.call("getEventsByKind", kind, limit);
    await h.io();
    return h.cfg.eventsByKind[kind] ?? [];
  },
}));
vi.mock("@/lib/api/spaces", async (orig) => ({
  ...(await orig<typeof import("@/lib/api/spaces")>()),
  fetchMySpaces: async () => {
    h.call("fetchMySpaces");
    await h.io();
    if (h.cfg.mySpaces instanceof Error) throw h.cfg.mySpaces;
    return { data: h.cfg.mySpaces };
  },
  getSpace: async (id: string) => {
    h.call("getSpace", id);
    await h.io();
    return { data: { id } };
  },
}));
vi.mock("@/lib/api/moderation", async (orig) => ({
  ...(await orig<typeof import("@/lib/api/moderation")>()),
  fetchMyStanding: async (spaceId: string) => {
    h.call("fetchMyStanding", spaceId);
    await h.io();
    return h.cfg.standing[spaceId] ?? { member: false, ban: null, mutes: [] };
  },
}));
vi.mock("@/store/thunks/spaceMembers", async (orig) => ({
  ...(await orig<typeof import("@/store/thunks/spaceMembers")>()),
  syncSpaceMembers: (spaceId: string) =>
    h.cfg.closedSpaces.includes(spaceId)
      ? async () => { throw new Error("Space not found"); }
      : { type: "thunk/syncSpaceMembers", payload: spaceId },
}));
vi.mock("@/store/thunks/channelLayout", async (orig) => ({
  ...(await orig<typeof import("@/store/thunks/channelLayout")>()),
  hydrateChannelLayout: (p: { spaceId: string; channels: unknown[]; revision?: number }) => ({
    type: "thunk/hydrateChannelLayout",
    payload: { spaceId: p.spaceId, channels: p.channels.length, revision: p.revision },
  }),
}));

// ── Feature bootstraps and persistence listeners ─────────────────────────────
vi.mock("@/features/dm/dmPersistence", async (orig) => ({
  ...(await orig<typeof import("@/features/dm/dmPersistence")>()),
  loadDMState: async () => {
    h.call("loadDMState");
    await h.io();
  },
  startDMPersistence: h.starter("startDMPersistence"),
  cancelPendingSave: () => h.call("dm.cancelPendingSave"),
  flushPendingSave: () => {
    h.call("dm.flushPendingSave");
    h.cfg.writeDMState?.();
  },
  wireSelfWrapOutboxAcks: () => h.call("wireSelfWrapOutboxAcks"),
}));
vi.mock("@/features/dm/dmReadState", async (orig) => ({
  ...(await orig<typeof import("@/features/dm/dmReadState")>()),
  loadDMReadState: () => h.call("loadDMReadState"),
  startDMReadStateSync: h.starter("startDMReadStateSync"),
  cancelPendingSave: () => h.call("dmReadState.cancelPendingSave"),
  flushPendingSave: () => h.call("dmReadState.flushPendingSave"),
}));
vi.mock("@/features/dm/dmSync", async (orig) => ({
  ...(await orig<typeof import("@/features/dm/dmSync")>()),
  startGiftWrapReconciliation: h.starter("startGiftWrapReconciliation"),
}));
vi.mock("@/lib/nostr/followerPersistence", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/followerPersistence")>()),
  loadFollowerState: async () => {
    h.call("loadFollowerState");
    await h.io();
  },
  startFollowerPersistence: h.starter("startFollowerPersistence"),
  cancelPendingSave: () => h.call("follower.cancelPendingSave"),
  flushPendingSave: () => h.call("follower.flushPendingSave"),
}));
vi.mock("@/lib/nostr/friendRequestPersistence", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/friendRequestPersistence")>()),
  loadFriendRequestState: async () => {
    h.call("loadFriendRequestState");
    await h.io();
  },
  startFriendRequestPersistence: h.starter("startFriendRequestPersistence"),
  cancelPendingSave: () => h.call("friendRequest.cancelPendingSave"),
  flushPendingSave: () => h.call("friendRequest.flushPendingSave"),
}));
vi.mock("@/features/notifications/notificationPersistence", async (orig) => ({
  ...(await orig<typeof import("@/features/notifications/notificationPersistence")>()),
  loadNotificationState: async () => {
    h.call("loadNotificationState");
    await h.io();
    if (!h.cfg.storedNotifications) return;
    const [{ store }, { restoreNotificationState }] = await Promise.all([import("@/store"), import("@/store/slices/notificationSlice")]);
    store.dispatch(restoreNotificationState(structuredClone(h.cfg.storedNotifications)));
  },
  startNotificationPersistence: h.starter("startNotificationPersistence"),
  cancelPendingSave: () => h.call("notification.cancelPendingSave"),
  flushPendingSave: () => h.call("notification.flushPendingSave"),
}));
vi.mock("@/features/notifications/activity/notificationFeed", async (orig) => ({
  ...(await orig<typeof import("@/features/notifications/activity/notificationFeed")>()),
  startNotificationFeed: h.starter("startNotificationFeed"),
}));
vi.mock("@/features/status/listening", async (orig) => ({
  ...(await orig<typeof import("@/features/status/listening")>()),
  startListening: h.starter("startListening"),
}));
const oldPresence = vi.hoisted(() => ({ clearOldPresenceLater: vi.fn() }));
vi.mock("@/features/voice/clearOldPresence", () => oldPresence);
vi.mock("@/features/music/librarySync", async (orig) => ({
  ...(await orig<typeof import("@/features/music/librarySync")>()),
  startMusicLibrarySync: h.starter("startMusicLibrarySync"),
  drainMusicLibrarySync: async () => {
    h.call("drainMusicLibrarySync");
    await h.io();
  },
  flushMusicLibrarySync: () => h.call("flushMusicLibrarySync"),
  cancelMusicLibrarySync: () => h.call("cancelMusicLibrarySync"),
}));
vi.mock("@/features/music/libraryFill", async (orig) => ({
  ...(await orig<typeof import("@/features/music/libraryFill")>()),
  fetchMissingLibraryItems: () => h.call("fetchMissingLibraryItems"),
  resetLibraryFill: () => h.call("resetLibraryFill"),
}));
vi.mock("@/features/music/savedVersionSync", async (orig) => ({
  ...(await orig<typeof import("@/features/music/savedVersionSync")>()),
  syncSavedVersions: async (opts: unknown) => h.call("syncSavedVersions", opts),
  watchSavedItemsForUpdates: (ids: string[]) => h.call("watchSavedItemsForUpdates", ids),
  notifyMusicUpdate: () => {},
}));
vi.mock("@/features/music/sharedKey/projectKeys", async (orig) => ({
  ...(await orig<typeof import("@/features/music/sharedKey/projectKeys")>()),
  clearProjectKeySession: () => h.call("clearProjectKeySession"),
  hydrateHeldProjectKeys: async (pubkey: string) => {
    h.call("hydrateHeldProjectKeys", pubkey);
    await h.io();
    if (h.cfg.heldProjectKeys.length > 0) {
      const { setHeldProjectKeys } = await import("@/store/slices/musicSlice");
      store.dispatch(setHeldProjectKeys(Object.fromEntries(h.cfg.heldProjectKeys.map((pk) => [pk, `33123:${pk}:lp`]))));
    }
    return h.cfg.heldProjectKeys;
  },
  onProjectKeyAdded: (listener: (pk: string) => void) => {
    h.call("onProjectKeyAdded");
    h.cfg.projectKeyListener = listener;
    return () => h.call("stop:onProjectKeyAdded");
  },
  retireMovedProjectKeys: async () => {
    h.call("retireMovedProjectKeys");
    await h.io();
  },
}));
vi.mock("@/features/music/trackParser", async (orig) => {
  const real = await orig<typeof import("@/features/music/trackParser")>();
  return {
    ...real,
    parsePrivateTrackEvent: async (event: never, pubkey: string) => {
      h.call("parsePrivateTrackEvent", event, pubkey);
      await h.io();
      return real.parseTrackEvent(event);
    },
  };
});
vi.mock("@/features/music/albumParser", async (orig) => {
  const real = await orig<typeof import("@/features/music/albumParser")>();
  return {
    ...real,
    parsePrivateAlbumEvent: async (event: never, pubkey: string) => {
      h.call("parsePrivateAlbumEvent", event, pubkey);
      await h.io();
      return real.parseAlbumEvent(event);
    },
  };
});
vi.mock("@/lib/nostr/ownListStore", async (orig) => {
  const real = await orig<typeof import("@/lib/nostr/ownListStore")>();
  // The follow, mute and pin lists here carry no real signatures.
  const isMadeUp = (kind: number) => [3, 10000, 10001].includes(kind);
  return {
    ...real,
    takeOwnList: async (event: NostrEvent, pubkey: string) => {
      if (!isMadeUp(event.kind)) return real.takeOwnList(event, pubkey);
      h.call("takeOwnList", event, pubkey);
      return event;
    },
    keptOwnList: async (pubkey: string, kind: number) =>
      isMadeUp(kind)
        ? ((await (await import("@/lib/db/userStateStore")).getUserState(`own_list:${kind}`)) ?? null)
        : real.keptOwnList(pubkey, kind),
  };
});
vi.mock("@/lib/media/mediaPrefs", async (orig) => ({
  ...(await orig<typeof import("@/lib/media/mediaPrefs")>()),
  hydrateMediaPrefs: async () => {
    h.call("hydrateMediaPrefs");
    await h.io();
  },
  fetchMediaPrefs: async () => h.call("fetchMediaPrefs"),
}));
vi.mock("@/lib/media/mediaGrant", async (orig) => ({
  ...(await orig<typeof import("@/lib/media/mediaGrant")>()),
  ensureMediaGrant: async () => {
    h.call("ensureMediaGrant");
    return null;
  },
  clearMediaGrant: () => h.call("clearMediaGrant"),
}));
vi.mock("@/lib/cache/tokenCache", async (orig) => ({
  ...(await orig<typeof import("@/lib/cache/tokenCache")>()),
  musicTokenCache: { clear: () => h.call("musicTokenCache.clear") },
}));
vi.mock("@/lib/webrtc/mediaSession", async (orig) => ({
  ...(await orig<typeof import("@/lib/webrtc/mediaSession")>()),
  abandonMediaSessions: async () => h.call("abandonMediaSessions"),
}));
vi.mock("@/features/calling/accountChangeMedia", async (orig) => ({
  ...(await orig<typeof import("@/features/calling/accountChangeMedia")>()),
  endMediaSessionsForAccountChange: async () => {
    h.call("endMediaSessionsForAccountChange");
    await h.io();
  },
}));

import {
  performLogin,
  tryRestoreSession,
  switchAccount,
  addAccountFromSecret,
  addGeneratedAccount,
  addStoredAccount,
  addBunkerAccount,
  removeAccount,
  performCleanup,
  performLogout,
  getSigner,
  getSignerTimeoutMs,
} from "../loginFlow";
// Not part of `loginFlow`: it rewrites the session `loginFlow` saves, and is
// pinned here because this file is where that session is recorded.
import { forgetSignedOutAccount } from "@/features/identity/forgetSignedOutAccount";
import { store, resetAll } from "@/store";
import { storedStateLoaded } from "../storedState";
import { login as signedIn } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../constants";
import { saveUserState, setActivePubkey, clearAllUserState, getUserState } from "@/lib/db/userStateStore";
import { getDB } from "@/lib/db/database";
import { draftAt, draftKey, draftKeys, forgetDrafts, putDraft } from "@/features/drafts/messageDrafts";
import { peekRetained, retain } from "@/hooks/useRetainedState";
import { nip46SecretKey } from "../secretStore";
import { subscriptionManager } from "../subscriptionManager";
import { TauriSigner } from "../tauriSigner";
import type { NostrEvent } from "@/types/nostr";

const NOW_MS = Date.parse("2026-01-01T00:00:00Z");
const NOW = NOW_MS / 1000;
const hex64 = (n: number) => n.toString(16).padStart(64, "0");
const SIG = "0".repeat(128);
const ME = hex64(0xa11);
const ALT = hex64(0xa17);
const OTHER = hex64(0xc4f);

let seq = 0;
function ev(kind: number, over: Partial<NostrEvent> = {}): NostrEvent {
  seq += 1;
  return { id: hex64(0xe000 + seq), pubkey: ME, created_at: NOW - 60, kind, tags: [], content: "", sig: SIG, ...over };
}

/** Let pending I/O stubs and IndexedDB requests run, and the modules that are
 *  loaded on demand, before and after these: on a busy machine they take longer
 *  than any number of turns, and what waits for them would run in a later test. */
async function settle(turns = 30): Promise<void> {
  const run = async () => {
    await vi.dynamicImportSettled();
    for (let i = 0; i < turns; i++) await new Promise<void>((r) => setImmediate(() => r()));
  };
  await run();
  await run();
}

/** Everything logged since the last call, then cleared. */
function take(): string[] {
  const out = h.log.slice();
  h.log.length = 0;
  return out;
}

type SubParams = (typeof h.cfg.subs)[number]["params"];
/** The captured subscription whose filters match `pick`. */
function sub(pick: (filters: Array<Record<string, unknown>>) => boolean, nth = 0): SubParams {
  const found = h.cfg.subs.filter((s) => pick(s.params.filters));
  if (!found[nth]) throw new Error("subscription not found");
  return found[nth].params;
}
const kindsOf = (f: Record<string, unknown>) => (f.kinds as number[] | undefined) ?? [];
const relayListSub = () => sub((f) => f.length === 1 && kindsOf(f[0]).includes(10002));
const dmRelaySub = () => sub((f) => f.length === 1 && kindsOf(f[0]).includes(10050));
const userDataSub = (nth = 0) => sub((f) => f.length === 4, nth);
const ownProfileSub = () => sub((f) => f.length === 1 && kindsOf(f[0]).length === 1 && kindsOf(f[0])[0] === 0);
const followerSub = () => sub((f) => f.length === 1 && kindsOf(f[0])[0] === 3 && "#p" in f[0]);
const giftWrapSubs = () => h.cfg.subs.map((s) => s.params).filter(({ filters: f }) => f.length === 1 && kindsOf(f[0])[0] === 1059);
/** They are one for each relay. */
const inboxSubs = () => ({ relayUrls: giftWrapSubs().flatMap((s) => s.relayUrls) });

function spaceRow(id: string, over: Record<string, unknown> = {}) {
  return {
    id, hostRelay: APP_RELAY, name: id, isPrivate: false, adminPubkeys: [], memberPubkeys: [], feedPubkeys: [],
    mode: "read-write", creatorPubkey: ME, createdAt: 0, spaceType: "platform", channelSource: "backend", ...over,
  };
}
function mySpaceEntry(id: string, over: Record<string, unknown> = {}) {
  return {
    space: { id, name: id, picture: null, about: null, mode: "read-write", hostRelay: APP_RELAY, creatorPubkey: ME, memberCount: 1, listed: true },
    channels: [
      { id: `${id}-chat`, spaceId: id, type: "chat", label: "chat", position: 0, isDefault: true, adminOnly: false, slowModeSeconds: 0, temporary: false },
    ],
    categories: [],
    layoutRevision: 3,
    feedPubkeys: [],
    ...over,
  };
}

let dispatchSpy: ReturnType<typeof vi.spyOn>;
const win = window as unknown as Record<string, unknown>;

// Loaded by a timer some seconds after a login. Here first, once: what `settle`
// waits for does not include the work of a mock's own factory.
beforeAll(async () => {
  await import("@/lib/nostr/dmRelayListEnsure");
});

beforeEach(async () => {
  seq = 0;
  // Leave no session behind from the previous test (signer, listeners).
  performCleanup();
  setActivePubkey(null);
  await clearAllUserState();
  forgetDrafts();
  store.dispatch(resetAll());

  Object.assign(h.cfg, {
    signerPubkey: ME, detect: "nip07", bootstrapFails: false, bunkerOffline: false, missingKeys: [], keyNotSaved: false,
    secretPubkeys: {}, generatedPubkey: "", storedProfile: undefined, spaces: [], mySpaces: [], closedSpaces: [], standing: {}, storedNotifications: null,
    members: new Map(), channels: {}, categories: {}, eventsByKind: {}, heldProjectKeys: [],
    turnedOff: [], secrets: new Map(), keychainLocked: false, connections: new Map(), subs: [], relayCallbacks: null,
    reconnectHandlers: [], projectKeyListener: null, authUrlHandler: null, writeDMState: null,
  });
  delete win.nostr;
  delete win.__TAURI_INTERNALS__;

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(NOW_MS);
  const real = store.dispatch.bind(store);
  dispatchSpy = vi.spyOn(store, "dispatch").mockImplementation(((a: { type?: string; payload?: unknown }) => {
    h.log.push(`dispatch ${a.type}${a.payload === undefined ? "" : ` ${h.fmt(a.payload)}`}`);
    return real(a as never);
  }) as never);
  h.log.length = 0;
});

afterEach(async () => {
  await settle();
  dispatchSpy.mockRestore();
  vi.useRealTimers();
  delete win.nostr;
  delete win.__TAURI_INTERNALS__;
});

// ─────────────────────────────────────────────────────────────────────────────

describe("performLogin — the bootstrap order", () => {
  it("a first NIP-07 login on an empty device", async () => {
    await performLogin("nip07");
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "relayManager.setGlobalCallbacks(["onOK","onStatusChange","onRelayRemoved"])",
        "relayManager.onReconnect()",
        "wireSelfWrapOutboxAcks()",
        "relayManager.connectToBootstrapAndWait()",
        "createSigner("nip07")",
        "nip07Signer.getPublicKey()",
        "setActivePubkey("#a11")",
        "dispatch identity/login {"pubkey":"#a11","signerType":"nip07"}",
        "relayManager.replayAuth()",
        "loadAndApplyDisabledRelays()",
        "getUserState("relay_list")",
        "getUserState("dm_relay_list")",
        "getUserState("follow_list")",
        "getUserState("pinned_notes")",
        "getUserState("mute_list")",
        "getUserState("own_list:3")",
        "getUserState("own_list:10001")",
        "getUserState("own_list:10000")",
        "relayManager.subscribe({"filters":[{"kinds":[10002],"authors":["#a11"],"limit":1}],"relayUrls":["wss://purplepag.es","wss://user.kindpag.es","ws://localhost:7777","wss://relay.damus.io","wss://relay.primal.net","wss://nos.lol"]})",
        "relayManager.subscribe({"filters":[{"kinds":[10050],"authors":["#a11"],"limit":1}],"relayUrls":["ws://localhost:7777","wss://relay.damus.io","wss://relay.primal.net","wss://nos.lol"]})",
        "relayManager.subscribe({"filters":[{"kinds":[0],"authors":["#a11"],"limit":1},{"kinds":[3],"authors":["#a11"],"limit":1},{"kinds":[10000],"authors":["#a11"],"limit":1},{"kinds":[10001],"authors":["#a11"],"limit":1}],"relayUrls":["ws://localhost:7777","wss://relay.damus.io","wss://re…)",
        "relayManager.subscribe({"filters":[{"kinds":[0],"authors":["#a11"],"limit":1}],"relayUrls":["ws://localhost:7777","wss://purplepag.es","wss://user.kindpag.es","wss://relay.damus.io"]})",
        "initLastChannelCache()",
        "getUserState("enabled_features")",
        "dispatch features/setEnabledFeatures []",
        "getUserState("feed_prefs")",
        "dispatch feedPrefs/setFeedPrefs {"source":"following","order":"live","showReplies":false,"showReposts":false,"hiddenPubkeys":[]}",
        "hydrateMediaPrefs()",
        "fetchMediaPrefs()",
        "ensureMediaGrant()",
        "loadSpaces()",
        "fetchMySpaces()",
        "getUserStateWithTime("music_library")",
        "getUserState("music_folders")",
        "getUserState("music_local_ids")",
        "hydrateHeldProjectKeys("#a11")",
        "getEventsByKind(33123, 200)",
        "getEventsByKind(30119, 200)",
        "getEventsByKind(31686, 500)",
        "getEventsByKind(5, 8000)",
        "getEventsByKind(31683, 500)",
        "dispatch music/musicLibraryHydrated {"arrays":{},"record":null,"rowUpdatedAt":1767225600,"folderDocs":{},"recentlyPlayedIds":[],"readFailed":false}",
        "getUserState("music_local_ids")",
        "loadNotificationState()",
        "startNotificationPersistence()",
        "subscriptionManager.subscribe({"filters":[{"kinds":[31683,33123,30119,31686,5],"authors":["#a11"],"limit":500}],"relayUrls":["ws://localhost:7777","wss://purplepag.es","wss://user.kindpag.es","wss://relay.damus.io"]})",
        "subscriptionManager.subscribe({"filters":[{"kinds":[31683,33123],"#p":["#a11"],"limit":200}],"relayUrls":["ws://localhost:7777","wss://purplepag.es","wss://user.kindpag.es","wss://relay.damus.io"]})",
        "onProjectKeyAdded()",
        "fetchMissingLibraryItems()",
        "watchSavedItemsForUpdates([])",
        "syncSavedVersions({"force":true})",
        "getUserState("deletedMessageIds")",
        "loadDMState()",
        "startDMPersistence()",
        "loadDMReadState()",
        "startDMReadStateSync()",
        "startMusicLibrarySync("#a11")",
        "loadFriendRequestState()",
        "startFriendRequestPersistence()",
        "publishOutbox.replay()",
        "getUserState("gift_wraps_read_up_to")",
        "getUserState("last_gift_wrap_ts")",
        "relayManager.subscribe({"filters":[{"kinds":[1059],"#p":["#a11"],"limit":200}],"relayUrls":["ws://localhost:7777"]})",
        "relayManager.subscribe({"filters":[{"kinds":[1059],"#p":["#a11"],"limit":200}],"relayUrls":["wss://relay.damus.io"]})",
        "relayManager.subscribe({"filters":[{"kinds":[1059],"#p":["#a11"],"limit":200}],"relayUrls":["wss://relay.primal.net"]})",
        "relayManager.subscribe({"filters":[{"kinds":[1059],"#p":["#a11"],"limit":200}],"relayUrls":["wss://nos.lol"]})",
        "startGiftWrapReconciliation("#a11", <fn>)",
        "loadFollowerState()",
        "startFollowerPersistence()",
        "relayManager.subscribe({"filters":[{"kinds":[3],"#p":["#a11"],"limit":500}],"relayUrls":["ws://localhost:7777","wss://purplepag.es","wss://user.kindpag.es","wss://relay.damus.io"]})",
        "startNotificationFeed("#a11")",
        "getUserState("listening_status")",
        "getUserState("session")",
        "saveUserState("session", {"accounts":[{"pubkey":"#a11","signerType":"nip07","addedAt":1767225600000}],"activePubkey":"#a11"})",
        "dispatch identity/setAccounts [{"pubkey":"#a11","signerType":"nip07","addedAt":1767225600000}]",
        "getUserState("onboarding")",
        "dispatch onboarding/restoreOnboardingState",
        "dispatch onboarding/setShowProfileWizard true",
      ]
    `);
    expect(store.getState().identity.pubkey).toBe(ME);
    expect(store.getState().identity.signerType).toBe("nip07");
    expect(getSignerTimeoutMs()).toBe(12_000);
    expect(getSigner()).not.toBeNull();
  });

  // Not in the logs here: its chunk arrives whenever it does.
  it("ends by having the voice presence of old versions taken back, for the account that signed in", async () => {
    oldPresence.clearOldPresenceLater.mockClear();
    await performLogin("nip07");
    await vi.waitFor(() => expect(oldPresence.clearOldPresenceLater.mock.calls).toEqual([[ME]]));
  });

  it("says again what somebody listens to who had turned that on, until they leave", async () => {
    // The login spells the setting's name out, so as not to load this file for
    // everybody. Here it is the name the switch in Settings saves it under.
    const { LISTENING_KEY } = await import("@/features/status/listening");
    setActivePubkey(ME);
    await saveUserState(LISTENING_KEY, true);
    setActivePubkey(null);
    await performLogin("nip07");
    await settle();
    expect(take()).toContain('startListening("#a11")');
    performCleanup();
    expect(take()).toContain("stop:startListening()");
  });

  it("auto-detects the signer when no type is forced, and fails when there is none", async () => {
    h.cfg.detect = "tauri";
    await performLogin();
    await settle();
    expect(take().filter((l) => /^(detectSigner|createSigner|TauriSigner|dispatch identity\/login)/.test(l))).toMatchInlineSnapshot(`
      [
        "detectSigner()",
        "createSigner("tauri")",
        "dispatch identity/login {"pubkey":"#a11","signerType":"tauri_keystore"}",
      ]
    `);

    performCleanup();
    store.dispatch(resetAll());
    take();
    h.cfg.detect = null;
    await expect(performLogin()).rejects.toThrow(/No signer available/);
    expect(take()).toMatchInlineSnapshot(`
      [
        "relayManager.setGlobalCallbacks(["onOK","onStatusChange","onRelayRemoved"])",
        "relayManager.onReconnect()",
        "wireSelfWrapOutboxAcks()",
        "relayManager.connectToBootstrapAndWait()",
        "detectSigner()",
      ]
    `);
    expect(getSigner()).toBeNull();
  });

  it("a keychain login with a cached session: cached lists, spaces, music and DM state, in order", async () => {
    setActivePubkey(ME);
    await saveUserState("relay_list", [
      { url: "wss://mine.example", mode: "read+write" },
      { url: "wss://write-only.example", mode: "write" },
    ]);
    await saveUserState("dm_relay_list", ["wss://dm.example", APP_RELAY]);
    await saveUserState("follow_list", [OTHER]);
    await saveUserState("pinned_notes", [hex64(0x91)]);
    await saveUserState("mute_list", [{ type: "pubkey", value: hex64(0xbad) }]);
    const mine = { pubkey: ME, created_at: NOW - 60, content: "", sig: SIG };
    await saveUserState("own_list:10001", { ...mine, id: hex64(0xe901), kind: 10001, tags: [["e", hex64(0x91)], ["e", hex64(0x92)]] });
    await saveUserState("own_list:10000", { ...mine, id: hex64(0xe900), kind: 10000, tags: [["p", hex64(0xbad)], ["word", "gm"]] });
    await saveUserState("own_list:0", { ...mine, id: hex64(0xe902), kind: 0, tags: [], content: JSON.stringify({ name: "me", display_name: "Me" }) });
    await saveUserState("active_space", "native1");
    await saveUserState("last_gift_wrap_ts", NOW - 1000);
    await saveUserState("deletedMessageIds", { [hex64(0xd1)]: true });
    setActivePubkey(null);
    take();

    // The cache of everybody's profiles has no signatures: a login does not ask it.
    h.cfg.storedProfile = { name: "not signed", created_at: NOW };
    h.cfg.spaces = [spaceRow("plat1"), spaceRow("native1", { spaceType: "nip29-native", channelSource: "relay" })];
    h.cfg.mySpaces = [mySpaceEntry("plat1")];
    h.cfg.members = new Map([["plat1", [{ pubkey: ME }, { pubkey: OTHER }]]]);
    h.cfg.channels = { plat1: [{ id: "plat1-chat", spaceId: "plat1", type: "chat" }], native1: [{ id: "n-chat", spaceId: "native1", type: "chat" }] };
    h.cfg.categories = { plat1: { categories: [], revision: 2 } };
    h.cfg.heldProjectKeys = [hex64(0x9e7)];
    const stub = ev(31683, { tags: [["d", "moved"], ["moved", `31683:${hex64(0x9e7)}:moved`]], created_at: NOW - 50 });
    h.cfg.eventsByKind = {
      31683: [
        ev(31683, { tags: [["d", "pub"], ["title", "Pub"]] }),
        ev(31683, { tags: [["d", "priv"], ["visibility", "private"]], content: "ciphertext" }),
        ev(31683, { tags: [["d", "gone"], ["title", "Gone"]], created_at: NOW - 500 }),
        ev(31683, { tags: [["d", "moved"], ["title", "Old copy"]], created_at: NOW - 100 }),
        stub,
      ],
      33123: [
        ev(33123, { tags: [["d", "lp"], ["title", "LP"]] }),
        ev(33123, { tags: [["d", "privlp"], ["visibility", "unlisted"]], content: "ciphertext" }),
      ],
      30119: [ev(30119, { tags: [["d", "mix"], ["title", "Mix"]] })],
      31686: [ev(31686, { tags: [["d", "n1"], ["a", `31683:${ME}:pub`]], content: "note" })],
      5: [
        ev(5, { tags: [["a", `31683:${ME}:gone`]], created_at: NOW - 400 }),
        ev(5, { tags: [["e", hex64(0x7a6)]] }),
        ev(5, { pubkey: OTHER, tags: [["a", `31683:${ME}:pub`]] }),
      ],
    };

    await performLogin("tauri", ME);
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "relayManager.setGlobalCallbacks(["onOK","onStatusChange","onRelayRemoved"])",
        "relayManager.onReconnect()",
        "wireSelfWrapOutboxAcks()",
        "relayManager.connectToBootstrapAndWait()",
        "TauriSigner.switchAccount("#a11")",
        "createSigner("tauri")",
        "tauriSigner.getPublicKey()",
        "setActivePubkey("#a11")",
        "dispatch identity/login {"pubkey":"#a11","signerType":"tauri_keystore"}",
        "relayManager.replayAuth()",
        "loadAndApplyDisabledRelays()",
        "getUserState("relay_list")",
        "dispatch identity/setProfile {"profile":{"name":"me","display_name":"Me","created_at":1767225540},"createdAt":1767225540,"isKept":true}",
        "profileCache.handleProfileEvent("event:#e902")",
        "dispatch identity/setRelayList {"entries":[{"url":"wss://mine.example","mode":"read+write"},{"url":"wss://write-only.example","mode":"write"}],"createdAt":0}",
        "relayManager.reconcileUserRelays([{"url":"wss://mine.example","mode":"read+write"},{"url":"wss://write-only.example","mode":"write"}])",
        "getUserState("dm_relay_list")",
        "dispatch identity/setDMRelayList {"relays":["wss://dm.example","ws://localhost:7777"],"createdAt":0}",
        "relayManager.connect("wss://dm.example")",
        "relayManager.connect("ws://localhost:7777")",
        "getUserState("follow_list")",
        "dispatch identity/setFollowList {"follows":["#c4f"],"createdAt":0}",
        "getUserState("pinned_notes")",
        "dispatch identity/setPinnedNotes {"noteIds":["#91"],"createdAt":0}",
        "getUserState("mute_list")",
        "dispatch identity/setMuteList {"mutes":[{"type":"pubkey","value":"#bad"}],"createdAt":0}",
        "getUserState("own_list:3")",
        "getUserState("own_list:10001")",
        "dispatch identity/setPinnedNotes {"noteIds":["#91","#92"],"createdAt":1767225540}",
        "saveUserState("pinned_notes", ["#91","#92"])",
        "getUserState("own_list:10000")",
        "dispatch identity/setMuteList {"mutes":[{"type":"pubkey","value":"#bad"},{"type":"word","value":"gm"}],"createdAt":1767225540}",
        "saveUserState("mute_list", [{"type":"pubkey","value":"#bad"},{"type":"word","value":"gm"}])",
        "relayManager.subscribe({"filters":[{"kinds":[10002],"authors":["#a11"],"limit":1}],"relayUrls":["wss://purplepag.es","wss://user.kindpag.es","ws://localhost:7777","wss://relay.damus.io","wss://relay.primal.net","wss://nos.lol"]})",
        "relayManager.subscribe({"filters":[{"kinds":[10050],"authors":["#a11"],"limit":1}],"relayUrls":["ws://localhost:7777","wss://relay.damus.io","wss://relay.primal.net","wss://nos.lol"]})",
        "relayManager.subscribe({"filters":[{"kinds":[0],"authors":["#a11"],"limit":1},{"kinds":[3],"authors":["#a11"],"limit":1},{"kinds":[10000],"authors":["#a11"],"limit":1},{"kinds":[10001],"authors":["#a11"],"limit":1}],"relayUrls":["ws://localhost:7777","wss://relay.damus.io","wss://re…)",
        "relayManager.subscribe({"filters":[{"kinds":[0],"authors":["#a11"],"limit":1}],"relayUrls":["ws://localhost:7777","wss://purplepag.es","wss://user.kindpag.es","wss://relay.damus.io"]})",
        "initLastChannelCache()",
        "getUserState("enabled_features")",
        "dispatch features/setEnabledFeatures []",
        "getUserState("feed_prefs")",
        "dispatch feedPrefs/setFeedPrefs {"source":"following","order":"live","showReplies":false,"showReposts":false,"hiddenPubkeys":[]}",
        "hydrateMediaPrefs()",
        "fetchMediaPrefs()",
        "ensureMediaGrant()",
        "loadSpaces()",
        "relayManager.pinRelay("ws://localhost:7777")",
        "relayManager.pinRelay("ws://localhost:7777")",
        "dispatch spaces/setSpaces [{"id":"plat1","hostRelay":"ws://localhost:7777","name":"plat1","isPrivate":false,"adminPubkeys":[],"memberPubkeys":[],"feedPubkeys":[],"mode":"read-write","creatorPubkey":"#a11","createdAt":0,"spaceType":"platform","channelSource":"backend"},{"id":"native1","…",
        "loadAllMembers()",
        "dispatch spaceConfig/setMembers {"spaceId":"plat1","members":[{"pubkey":"#a11"},{"pubkey":"#c4f"}]}",
        "dispatch spaces/updateSpaceMembers {"spaceId":"plat1","members":["#a11","#c4f"]}",
        "dispatch thunk/syncSpaceMembers "plat1"",
        "fetchMySpaces()",
        "loadChannels("plat1")",
        "loadCategories("plat1")",
        "loadChannels("native1")",
        "loadCategories("native1")",
        "dispatch spaces/setChannelLayout {"spaceId":"plat1","channels":[{"id":"plat1-chat","spaceId":"plat1","type":"chat"}],"categories":[],"revision":2}",
        "dispatch spaces/setChannels {"spaceId":"native1","channels":[{"id":"n-chat","spaceId":"native1","type":"chat"}]}",
        "getUserState("active_space")",
        "dispatch spaces/setActiveSpace "native1"",
        "getUserStateWithTime("music_library")",
        "getUserState("music_folders")",
        "getUserState("music_local_ids")",
        "hydrateHeldProjectKeys("#a11")",
        "dispatch music/setHeldProjectKeys {"#9e7":"33123:#9e7:lp"}",
        "getEventsByKind(33123, 200)",
        "getEventsByKind(30119, 200)",
        "getEventsByKind(31686, 500)",
        "getEventsByKind(5, 8000)",
        "getEventsByKind(31683, 500)",
        "dispatch events/restorePendingDeletions {"#7a6":["#a11"]}",
        "dispatch events/trackDeletedAddrs {"31683:#a11:gone":1767225200}",
        "dispatch music/recordMovedRelease {"from":"31683:#a11:moved","to":"31683:#9e7:moved","at":1767225550}",
        "retireMovedProjectKeys()",
        "dispatch music/addTracks [{"addressableId":"31683:#a11:pub"}]",
        "dispatch music/indexReleases [{"index":"tracksByArtist","key":"#a11","ids":["31683:#a11:pub"]}]",
        "parsePrivateTrackEvent("event:#e003", "#a11")",
        "dispatch music/addAlbums [{"addressableId":"33123:#a11:lp"}]",
        "dispatch music/indexReleases [{"index":"albumsByArtist","key":"#a11","ids":["33123:#a11:lp"]}]",
        "parsePrivateAlbumEvent("event:#e007", "#a11")",
        "dispatch music/addPlaylists [{"addressableId":"30119:#a11:mix"}]",
        "dispatch music/addAnnotation {"addressableId":"31686:#a11:n1"}",
        "dispatch music/musicLibraryHydrated {"arrays":{},"record":null,"rowUpdatedAt":1767225600,"folderDocs":{},"recentlyPlayedIds":[],"readFailed":false}",
        "getUserState("music_local_ids")",
        "dispatch music/addTracks [{"addressableId":"31683:#a11:priv"}]",
        "dispatch music/indexReleases [{"index":"tracksByArtist","key":"#a11","ids":["31683:#a11:priv"]}]",
        "dispatch music/addAlbums [{"addressableId":"33123:#a11:privlp"}]",
        "dispatch music/indexReleases [{"index":"albumsByArtist","key":"#a11","ids":["33123:#a11:privlp"]}]",
        "loadNotificationState()",
        "startNotificationPersistence()",
        "subscriptionManager.subscribe({"filters":[{"kinds":[31683,33123,30119,31686,5],"authors":["#a11"],"limit":500}],"relayUrls":["ws://localhost:7777","wss://purplepag.es","wss://user.kindpag.es","wss://relay.damus.io"]})",
        "subscriptionManager.subscribe({"filters":[{"kinds":[31683,33123],"#p":["#a11"],"limit":200}],"relayUrls":["ws://localhost:7777","wss://purplepag.es","wss://user.kindpag.es","wss://relay.damus.io"]})",
        "onProjectKeyAdded()",
        "subscriptionManager.subscribe({"filters":[{"kinds":[31683,33123,5],"authors":["#9e7"],"limit":500}],"relayUrls":["ws://localhost:7777","wss://purplepag.es","wss://user.kindpag.es","wss://relay.damus.io"]})",
        "fetchMissingLibraryItems()",
        "watchSavedItemsForUpdates([])",
        "syncSavedVersions({"force":true})",
        "getUserState("deletedMessageIds")",
        "dispatch events/restoreDeletedMessageIds {"#d1":true}",
        "loadDMState()",
        "startDMPersistence()",
        "loadDMReadState()",
        "startDMReadStateSync()",
        "startMusicLibrarySync("#a11")",
        "loadFriendRequestState()",
        "startFriendRequestPersistence()",
        "startBackgroundChatSubs(["plat1","native1"])",
        "publishOutbox.replay()",
        "getUserState("gift_wraps_read_up_to")",
        "getUserState("last_gift_wrap_ts")",
        "relayManager.subscribe({"filters":[{"kinds":[1059],"#p":["#a11"],"since":1766965400}],"relayUrls":["wss://dm.example"]})",
        "relayManager.subscribe({"filters":[{"kinds":[1059],"#p":["#a11"],"since":1766965400}],"relayUrls":["ws://localhost:7777"]})",
        "relayManager.subscribe({"filters":[{"kinds":[1059],"#p":["#a11"],"since":1766965400}],"relayUrls":["wss://relay.damus.io"]})",
        "relayManager.subscribe({"filters":[{"kinds":[1059],"#p":["#a11"],"since":1766965400}],"relayUrls":["wss://relay.primal.net"]})",
        "relayManager.subscribe({"filters":[{"kinds":[1059],"#p":["#a11"],"since":1766965400}],"relayUrls":["wss://nos.lol"]})",
        "startGiftWrapReconciliation("#a11", <fn>)",
        "loadFollowerState()",
        "startFollowerPersistence()",
        "relayManager.subscribe({"filters":[{"kinds":[3],"#p":["#a11"],"limit":500}],"relayUrls":["ws://localhost:7777","wss://purplepag.es","wss://user.kindpag.es","wss://relay.damus.io"]})",
        "startNotificationFeed("#a11")",
        "getUserState("listening_status")",
        "getUserState("session")",
        "saveUserState("session", {"accounts":[{"pubkey":"#a11","signerType":"tauri_keystore","addedAt":1767225600000}],"activePubkey":"#a11"})",
        "dispatch identity/setAccounts [{"pubkey":"#a11","signerType":"tauri_keystore","addedAt":1767225600000}]",
        "getUserState("onboarding")",
        "dispatch onboarding/restoreOnboardingState",
        "dispatch onboarding/setShowProfileWizard true",
      ]
    `);
  });

  it("counts the host and the mirrors of the joined spaces as the person's relays before anything can use them", async () => {
    h.cfg.spaces = [spaceRow("s1", { hostRelay: "wss://host.example", relayUrls: ["wss://host.example", "wss://mirror.example"] })];
    await performLogin("nip07");
    await settle();
    const lines = take();
    const shown = lines.findIndex((l) => l.startsWith("dispatch spaces/setSpaces"));
    expect(lines.slice(0, shown).filter((l) => l.startsWith("relayManager.pinRelay"))).toEqual([
      'relayManager.pinRelay("wss://host.example")',
      'relayManager.pinRelay("wss://mirror.example")',
    ]);
  });

  it("recovers the space list from the backend when the local cache is empty", async () => {
    h.cfg.mySpaces = [mySpaceEntry("s1"), mySpaceEntry("s2", { channels: [] })];
    await performLogin("nip07");
    await settle();
    const lines = take();
    const from = lines.findIndex((l) => l.startsWith("loadSpaces"));
    const to = lines.findIndex((l) => l.startsWith(`getUserStateWithTime("music_library")`));
    expect(lines.slice(from, to)).toMatchInlineSnapshot(`
      [
        "loadSpaces()",
        "fetchMySpaces()",
        "saveSpaces(["s1","s2"])",
        "dispatch thunk/hydrateChannelLayout {"spaceId":"s1","channels":1,"revision":3}",
        "relayManager.pinRelay("ws://localhost:7777")",
        "relayManager.pinRelay("ws://localhost:7777")",
        "dispatch spaces/setSpaces [{"id":"s1","hostRelay":"ws://localhost:7777","name":"s1","isPrivate":false,"adminPubkeys":[],"memberPubkeys":[],"feedPubkeys":[],"mode":"read-write","creatorPubkey":"#a11","createdAt":0,"listed":true,"spaceType":"platform","channelSource":"backend"},{"id":"s2…",
        "loadAllMembers()",
        "dispatch thunk/syncSpaceMembers "s1"",
        "dispatch thunk/syncSpaceMembers "s2"",
        "loadChannels("s1")",
        "loadCategories("s1")",
        "loadChannels("s2")",
        "loadCategories("s2")",
        "getUserState("active_space")",
        "dispatch spaces/setActiveSpace "s1"",
      ]
    `);
    expect(lines.filter((l) => l.startsWith("startBackgroundChatSubs"))).toMatchInlineSnapshot(`
      [
        "startBackgroundChatSubs(["s1","s2"])",
      ]
    `);
  });

  it("leaves the space list empty when the backend is unreachable", async () => {
    h.cfg.mySpaces = new Error("backend down");
    await performLogin("nip07");
    await settle();
    const lines = take();
    expect(lines.filter((l) => /setSpaces|startBackgroundChatSubs|saveSpaces/.test(l))).toEqual([]);
    expect(store.getState().identity.pubkey).toBe(ME);
  });

  it("reconciles a cached space list against the backend: adds, removes, refreshes; native spaces untouched", async () => {
    h.cfg.spaces = [
      spaceRow("keep"), spaceRow("renamed"), spaceRow("left"),
      spaceRow("native", { spaceType: "nip29-native", channelSource: "relay" }),
    ];
    h.cfg.mySpaces = [
      mySpaceEntry("keep"),
      mySpaceEntry("renamed", { space: { ...mySpaceEntry("renamed").space, name: "New name" } }),
      mySpaceEntry("joined-elsewhere"),
    ];
    const [kept, unreachable] = ["keep", "left"].map((space) => draftKey(ME, `chat:${space}:general`));
    for (const key of [kept, unreachable]) putDraft(key, { ...draftAt(""), text: "half a" });
    await performLogin("nip07");
    await settle();
    expect(draftKeys()).toEqual([kept]);
    expect(
      take().filter((l) =>
        /fetchMySpaces|fetchMyStanding|getSpace|BgChatSub|startBackgroundChatSubs|removeSpaceFromStore|updateSpaceInStore|addSpaceToStore|spaces\/(addSpace|removeSpace|updateSpace)\b|thunk\/|space-gone/.test(l),
      ),
    ).toMatchInlineSnapshot(`
      [
        "dispatch thunk/syncSpaceMembers "keep"",
        "dispatch thunk/syncSpaceMembers "renamed"",
        "dispatch thunk/syncSpaceMembers "left"",
        "fetchMySpaces()",
        "dispatch spaces/updateSpace {"id":"renamed","hostRelay":"ws://localhost:7777","name":"New name","isPrivate":false,"adminPubkeys":[],"memberPubkeys":[],"feedPubkeys":[],"mode":"read-write","creatorPubkey":"#a11","createdAt":0,"spaceType":"platform","channelSource":"backend"}",
        "updateSpaceInStore("renamed")",
        "dispatch spaces/addSpace {"id":"joined-elsewhere","hostRelay":"ws://localhost:7777","name":"joined-elsewhere","isPrivate":false,"adminPubkeys":[],"memberPubkeys":[],"feedPubkeys":[],"mode":"read-write","creatorPubkey":"#a11","createdAt":0,"listed":true,"spaceType":"platform","channelS…",
        "addSpaceToStore("joined-elsewhere")",
        "dispatch thunk/hydrateChannelLayout {"spaceId":"joined-elsewhere","channels":1,"revision":3}",
        "openBgChatSub("joined-elsewhere")",
        "dispatch thunk/syncSpaceMembers "joined-elsewhere"",
        "startBackgroundChatSubs(["keep","renamed","left","native"])",
        "fetchMyStanding("left")",
        "getSpace("left")",
        "closeBgChatSub("left")",
        "dispatch spaces/removeSpace "left"",
        "removeSpaceFromStore("left")",
        "dispatch notifications/addNotification {"id":"space-gone-left-1767225600000","type":"chat","title":"Removed from space","body":"You are no longer a member of left.","timestamp":1767225600000}",
      ]
    `);
    expect(store.getState().spaces.list.map((s) => s.id).sort()).toEqual(["joined-elsewhere", "keep", "native", "renamed"]);
  });

  it("someone banned while the client was closed is told so, and nothing stored brings the space back", async () => {
    const track = (d: string, spaceIds: string[]) => ev(31683, {
      pubkey: OTHER,
      tags: [["d", d], ["title", d], ["url", `https://blossom.test/${d}`], ...spaceIds.map((id) => ["h", id])],
    });
    h.cfg.spaces = [spaceRow("keep"), spaceRow("cellar", { name: "cellar tapes" })];
    h.cfg.mySpaces = [mySpaceEntry("keep")]; // answered long before the stored state is in
    h.cfg.standing = { cellar: { member: false, ban: { expiresAt: NOW + 86_400 }, mutes: [] } };
    h.cfg.eventsByKind = { 31683: [track("theirs", ["cellar"]), track("shared", ["cellar", "keep"])] };
    h.cfg.storedNotifications = {
      spaceUnread: { cellar: 4, keep: 1 },
      notifications: [{ id: "old", type: "chat", title: "older", body: "from last week", timestamp: NOW_MS - 1000 }],
    };
    await performLogin("nip07");
    await settle();
    const { spaces, notifications, music } = store.getState();
    expect(spaces.list.map((s) => s.id)).toEqual(["keep"]);
    expect(notifications.notifications.map((n) => [n.title, n.body, n.timestamp]).sort()).toEqual([
      ["Removed from space", expect.stringMatching(/^You are banned from cellar tapes until .*2026.*\.$/), NOW_MS],
      ["older", "from last week", NOW_MS - 1000],
    ]);
    // A count of a space that is gone could never be cleared again.
    expect(notifications.spaceUnread).toEqual({ keep: 1 });
    // Its own releases leave the library; one that another space of mine has too stays.
    expect(Object.values(music.tracks).map((t) => t.title)).toEqual(["shared"]);
    const log = take();
    expect(log.indexOf('closeBgChatSub("cellar")')).toBeGreaterThan(log.findIndex((l) => l.startsWith("startBackgroundChatSubs")));
  });

  it("a space that hides its members from someone it removed is no unhandled error", async () => {
    dispatchSpy.mockRestore(); // a spy handles the promises it hands back
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      h.cfg.spaces = [spaceRow("cellar", { name: "cellar tapes" })];
      h.cfg.closedSpaces = ["cellar"];
      await performLogin("nip07");
      await settle();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
    expect(unhandled).not.toHaveBeenCalled();
    expect(store.getState().spaces.list).toEqual([]);
    expect(store.getState().notifications.notifications.map((n) => n.body)).toEqual(["You are no longer a member of cellar tapes."]);
  });

  it("a login that fails halfway leaves no removal waiting", async () => {
    h.cfg.signerPubkey = ALT;
    win.nostr = {};
    await expect(performLogin("nip07", ME)).rejects.toThrow(/Stored key not found/);
    await expect(storedStateLoaded()).resolves.toBeUndefined();
  });

  it("refuses to continue when the signer's key is not the one the session expects", async () => {
    h.cfg.signerPubkey = ALT;
    win.nostr = {};
    await expect(performLogin("nip07", ME)).rejects.toThrow(/Stored key not found/);
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "relayManager.setGlobalCallbacks(["onOK","onStatusChange","onRelayRemoved"])",
        "relayManager.onReconnect()",
        "wireSelfWrapOutboxAcks()",
        "relayManager.connectToBootstrapAndWait()",
        "createSigner("nip07")",
        "nip07Signer.getPublicKey()",
      ]
    `);
    expect(store.getState().identity.pubkey).toBeNull();
  });

  it("stops at the bootstrap relays when none connects", async () => {
    h.cfg.bootstrapFails = true;
    await expect(performLogin("nip07")).rejects.toThrow(/offline/);
    expect(take()).toMatchInlineSnapshot(`
      [
        "relayManager.setGlobalCallbacks(["onOK","onStatusChange","onRelayRemoved"])",
        "relayManager.onReconnect()",
        "wireSelfWrapOutboxAcks()",
        "relayManager.connectToBootstrapAndWait()",
      ]
    `);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("NIP-46 bunker login", () => {
  const CONN = { bunkerUri: "bunker://abc?relay=wss://b.example", clientSecretHex: "11".repeat(32) };

  it("connects with the given connection, stores it, and never auto-publishes a DM relay list", async () => {
    await performLogin("nip46", undefined, CONN);
    await settle();
    const lines = take();
    expect(lines.slice(0, lines.findIndex((l) => l.startsWith("loadAndApplyDisabledRelays")) + 1)).toMatchInlineSnapshot(`
      [
        "relayManager.setGlobalCallbacks(["onOK","onStatusChange","onRelayRemoved"])",
        "relayManager.onReconnect()",
        "wireSelfWrapOutboxAcks()",
        "relayManager.connectToBootstrapAndWait()",
        "Nip46Signer.connect("bunker://abc?relay=wss://b.example", "bytes:32", {})",
        "nip46Signer.getPublicKey()",
        "setActivePubkey("#a11")",
        "dispatch identity/login {"pubkey":"#a11","signerType":"nip46"}",
        "setSecret("nip46_#a11", "{\\"bunkerUri\\":\\"bunker://abc?relay=wss://b.example\\",\\"clientSecretHex\\":\\"#1111111111111111111111111111111111111111111111111111111111111111\\"}")",
        "relayManager.replayAuth()",
        "loadAndApplyDisabledRelays()",
      ]
    `);
    expect(store.getState().identity.signerType).toBe("nip46");
    expect(getSignerTimeoutMs()).toBe(90_000);
    expect(h.cfg.secrets.get(nip46SecretKey(ME))).toBe(JSON.stringify(CONN));
  });

  it("falls back to the stored connection for a known pubkey, and fails without one", async () => {
    h.cfg.secrets.set(nip46SecretKey(ME), JSON.stringify(CONN));
    await performLogin("nip46", ME);
    await settle();
    expect(take().filter((l) => /^(getSecret|setSecret|Nip46Signer)/.test(l))).toMatchInlineSnapshot(`
      [
        "getSecret("nip46_#a11")",
        "Nip46Signer.connect("bunker://abc?relay=wss://b.example", "bytes:32", {"knownUserPubkey":"#a11"})",
      ]
    `);

    performCleanup();
    store.dispatch(resetAll());
    h.cfg.secrets.clear();
    take();
    await expect(performLogin("nip46", ME)).rejects.toThrow(/No saved bunker connection/);
  });

  it("an auth challenge raises a notification and opens only an https page", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    await performLogin("nip46", undefined, CONN);
    await settle();
    take();
    h.cfg.authUrlHandler?.("https://bunker.example/approve");
    h.cfg.authUrlHandler?.("javascript:alert(1)");
    expect(take()).toMatchInlineSnapshot(`
      [
        "dispatch notifications/addNotification {"id":"bunker-auth-1767225600000","type":"chat","title":"Approve in your signer","body":"Your remote signer needs you to approve this request.","timestamp":1767225600000}",
        "dispatch notifications/addNotification {"id":"bunker-auth-1767225600000","type":"chat","title":"Approve in your signer","body":"Your remote signer needs you to approve this request.","timestamp":1767225600000}",
      ]
    `);
    expect(open.mock.calls).toEqual([["https://bunker.example/approve", "_blank", "noopener,noreferrer"]]);
    open.mockRestore();
  });

  it("cleanup closes the remote signer", async () => {
    await performLogin("nip46", undefined, CONN);
    await settle();
    take();
    performCleanup();
    expect(take().filter((l) => l.startsWith("nip46Signer.close"))).toHaveLength(1);
    expect(getSigner()).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("tryRestoreSession", () => {
  it("returns false with no stored session", async () => {
    expect(await tryRestoreSession()).toBe(false);
    expect(take()).toMatchInlineSnapshot(`
      [
        "getUserState("session")",
      ]
    `);
  });

  it("restores the active account of a multi-account session through the keychain", async () => {
    await saveUserState("session", {
      accounts: [
        { pubkey: ALT, signerType: "nip07", addedAt: 1 },
        { pubkey: ME, signerType: "tauri_keystore", addedAt: 2 },
      ],
      activePubkey: ME,
    });
    win.__TAURI_INTERNALS__ = {};
    h.cfg.signerPubkey = ""; // set by TauriSigner.switchAccount
    take();
    expect(await tryRestoreSession()).toBe(true);
    await settle();
    const lines = take();
    expect(lines.slice(0, lines.findIndex((l) => l.startsWith("dispatch identity/login")) + 1)).toMatchInlineSnapshot(`
      [
        "getUserState("session")",
        "dispatch identity/setAccounts [{"pubkey":"#a17","signerType":"nip07","addedAt":1},{"pubkey":"#a11","signerType":"tauri_keystore","addedAt":2}]",
        "setActivePubkey("#a11")",
        "relayManager.setGlobalCallbacks(["onOK","onStatusChange","onRelayRemoved"])",
        "relayManager.onReconnect()",
        "wireSelfWrapOutboxAcks()",
        "relayManager.connectToBootstrapAndWait()",
        "TauriSigner.switchAccount("#a11")",
        "createSigner("tauri")",
        "tauriSigner.getPublicKey()",
        "setActivePubkey("#a11")",
        "dispatch identity/login {"pubkey":"#a11","signerType":"tauri_keystore"}",
      ]
    `);
    expect(lines.filter((l) => l.startsWith("saveUserState(\"session\"") || l.startsWith("dispatch identity/setAccounts"))).toMatchInlineSnapshot(`
      [
        "dispatch identity/setAccounts [{"pubkey":"#a17","signerType":"nip07","addedAt":1},{"pubkey":"#a11","signerType":"tauri_keystore","addedAt":2}]",
        "saveUserState("session", {"accounts":[{"pubkey":"#a17","signerType":"nip07","addedAt":1},{"pubkey":"#a11","signerType":"tauri_keystore","addedAt":1767225600000}],"activePubkey":"#a11"})",
        "dispatch identity/setAccounts [{"pubkey":"#a17","signerType":"nip07","addedAt":1},{"pubkey":"#a11","signerType":"tauri_keystore","addedAt":1767225600000}]",
      ]
    `);
  });

  it("migrates a legacy single-account session, then restores it", async () => {
    await saveUserState("session", { pubkey: ME, signerType: "nip07" });
    win.nostr = {};
    take();
    expect(await tryRestoreSession()).toBe(true);
    await settle();
    const lines = take();
    expect(lines.slice(0, lines.findIndex((l) => l.startsWith("relayManager.setGlobalCallbacks")))).toMatchInlineSnapshot(`
      [
        "getUserState("session")",
        "saveUserState("session", {"accounts":[{"pubkey":"#a11","signerType":"nip07","addedAt":1767225600000}],"activePubkey":"#a11"})",
        "dispatch identity/setAccounts [{"pubkey":"#a11","signerType":"nip07","addedAt":1767225600000}]",
        "setActivePubkey("#a11")",
        "migrateUnprefixedState("#a11")",
        "setActivePubkey("#a11")",
      ]
    `);
  });

  it("does not log in when the session's signer is unavailable", async () => {
    const session = (signerType: string) => ({ accounts: [{ pubkey: ME, signerType, addedAt: 1 }], activePubkey: ME });
    await saveUserState("session", session("nip07"));
    expect(await tryRestoreSession()).toBe(false); // no window.nostr
    await saveUserState("session", session("tauri_keystore"));
    expect(await tryRestoreSession()).toBe(false); // not the desktop app
    await saveUserState("session", session("nip46"));
    expect(await tryRestoreSession()).toBe(false); // no stored bunker connection
    h.cfg.keychainLocked = true;
    expect(await tryRestoreSession()).toBe(false); // it can't be read
    expect(take().filter((l) => l.startsWith("relayManager"))).toEqual([]);
  });

  it("a bunker that is offline keeps the account and raises a notice", async () => {
    await saveUserState("session", { accounts: [{ pubkey: ME, signerType: "nip46", addedAt: 1 }], activePubkey: ME });
    h.cfg.secrets.set(nip46SecretKey(ME), JSON.stringify({ bunkerUri: "bunker://x", clientSecretHex: "22".repeat(32) }));
    h.cfg.bunkerOffline = true;
    take();
    expect(await tryRestoreSession()).toBe(false);
    expect(take().filter((l) => l.includes("notifications/addNotification"))).toMatchInlineSnapshot(`
      [
        "dispatch notifications/addNotification {"id":"bunker-offline-1767225600000","type":"chat","title":"Remote signer unavailable","body":"Couldn't reach your bunker. Reconnect when it's online.","timestamp":1767225600000}",
      ]
    `);
    expect((await getUserState<{ accounts: unknown[] }>("session"))?.accounts).toHaveLength(1);
  });

  it("concurrent callers share one restore", async () => {
    await saveUserState("session", { accounts: [{ pubkey: ME, signerType: "nip07", addedAt: 1 }], activePubkey: ME });
    win.nostr = {};
    take();
    const a = tryRestoreSession();
    const b = tryRestoreSession();
    expect(a).toBe(b);
    expect(await a).toBe(true);
    await settle();
    expect(take().filter((l) => l.startsWith("relayManager.connectToBootstrapAndWait"))).toHaveLength(1);
    // Once it has finished, a new call starts a new restore.
    performCleanup();
    const c = tryRestoreSession();
    expect(c).not.toBe(a);
    expect(await c).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("relay list bootstrap (kind 10002)", () => {
  const relayListEvent = (created_at: number, urls: string[][]) =>
    ev(10002, { created_at, tags: urls.map((u) => ["r", ...u]) });

  it("a fresh list is applied, saved, reconciled, and user data re-subscribed on its read relays", async () => {
    await performLogin("nip07");
    await settle();
    take();
    const s = relayListSub();
    expect(s.relayUrls).toEqual([...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS]);
    const event = relayListEvent(NOW - 10, [["wss://a.example"], ["wss://w.example", "write"], ["wss://r.example", "read"]]);
    s.onEvent?.(event);
    // Indexers and bootstrap relays each echo the same event: no second reconcile.
    s.onEvent?.(event);
    s.onEvent?.(relayListEvent(NOW - 20, [["wss://stale.example"]]));
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "dispatch identity/setRelayList {"entries":[{"url":"wss://a.example","mode":"read+write"},{"url":"wss://w.example","mode":"write"},{"url":"wss://r.example","mode":"read"}],"createdAt":1767225590}",
        "saveUserState("relay_list", [{"url":"wss://a.example","mode":"read+write"},{"url":"wss://w.example","mode":"write"},{"url":"wss://r.example","mode":"read"}])",
        "relayManager.reconcileUserRelays([{"url":"wss://a.example","mode":"read+write"},{"url":"wss://w.example","mode":"write"},{"url":"wss://r.example","mode":"read"}])",
        "relayManager.subscribe({"filters":[{"kinds":[0],"authors":["#a11"],"limit":1},{"kinds":[3],"authors":["#a11"],"limit":1},{"kinds":[10000],"authors":["#a11"],"limit":1},{"kinds":[10001],"authors":["#a11"],"limit":1}],"relayUrls":["wss://a.example","wss://r.example"]})",
      ]
    `);
  });

  it("with no list anywhere, it is noted who has answered, once their answer has been taken in", async () => {
    await performLogin("nip07");
    await settle();
    take();
    const s = relayListSub();
    s.onEOSE?.("s", APP_RELAY);
    s.onEvent?.(relayListEvent(NOW - 10, [["wss://a.example"]]));
    s.onEOSE?.("s", "wss://nos.lol");
    await settle();
    expect(take().map((l) => l.replace(/ \{.*/, "")).filter((l) => l.startsWith("dispatch"))).toEqual([
      `dispatch identity/relayListAnswered "${APP_RELAY}"`,
      "dispatch identity/setRelayList",
      'dispatch identity/relayListAnswered "wss://nos.lol"',
    ]);
  });

  it("an event that is no list does not stop the ones after it, nor the answer", async () => {
    await performLogin("nip07");
    await settle();
    take();
    const s = relayListSub();
    s.onEvent?.(ev(10002, { tags: undefined }));
    s.onEvent?.(relayListEvent(NOW - 10, [["wss://a.example"]]));
    s.onEOSE?.("s", "wss://nos.lol");
    await settle();
    const lines = take();
    expect(lines.filter((l) => l.startsWith("dispatch identity/setRelayList"))).toHaveLength(1);
    expect(lines).toContain('dispatch identity/relayListAnswered "wss://nos.lol"');
  });

  it("lists that are still being taken in when the account changes touch nothing", async () => {
    h.cfg.signerPubkey = ALT; // nothing is known of this one's lists
    await performLogin("nip07");
    await settle();
    const [list, messages] = [relayListSub(), dmRelaySub()];
    list.onEvent?.(ev(10002, { pubkey: ALT, tags: [["r", "wss://a.example"]] }));
    list.onEOSE?.("s", "wss://nos.lol");
    messages.onEvent?.(ev(10050, { pubkey: ALT, tags: [["relay", "wss://dm.example"]] }));
    // Before the disk has said whether it has a newer one.
    store.dispatch(resetAll());
    store.dispatch(signedIn({ pubkey: OTHER, signerType: "nip07" }));
    take();
    await settle();
    expect(take()).toEqual([]);
  });
});

describe("a relay that the person has turned off", () => {
  it("is not asked for the person's lists and messages", async () => {
    const [, on, off, alsoOff] = BOOTSTRAP_RELAYS;
    h.cfg.turnedOff = [off!, alsoOff!, INDEXER_RELAYS[0]!];
    await performLogin("nip07");
    await settle();
    for (const s of [relayListSub(), dmRelaySub(), userDataSub(), inboxSubs()]) {
      expect(s.relayUrls).toContain(on);
      for (const url of h.cfg.turnedOff) expect(s.relayUrls).not.toContain(url);
    }
  });

  it("is not asked for them either when it is on the person's own list", async () => {
    h.cfg.turnedOff = ["wss://off.example"];
    await performLogin("nip07");
    await settle();
    relayListSub().onEvent?.(ev(10002, { created_at: NOW, tags: [["r", "wss://on.example"], ["r", "wss://Off.example/"]] }));
    await settle();
    expect(store.getState().identity.relayList).toHaveLength(2);
    expect(userDataSub(1).relayUrls).toEqual(["wss://on.example"]);
  });

  it("is asked all the same if it is the app relay", async () => {
    h.cfg.turnedOff = [APP_RELAY];
    await performLogin("nip07");
    await settle();
    for (const s of [relayListSub(), dmRelaySub(), userDataSub(), inboxSubs()]) expect(s.relayUrls).toContain(APP_RELAY);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("DM relay bootstrap (kind 10050)", () => {
  const dmListEvent = (created_at: number, urls: string[]) => ev(10050, { created_at, tags: urls.map((u) => ["relay", u]) });

  it("a served list is applied, saved and dialled unless a newer one is known", async () => {
    await performLogin("nip07");
    await settle();
    take();
    const s = dmRelaySub();
    expect(s.relayUrls).toEqual(BOOTSTRAP_RELAYS);
    s.onEvent?.(dmListEvent(NOW - 100, ["wss://old.example"]));
    await settle();
    s.onEvent?.(dmListEvent(NOW - 10, ["wss://dm1.example", "wss://dm2.example"]));
    s.onEvent?.(dmListEvent(NOW - 50, ["wss://older.example"]));
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "dispatch identity/setDMRelayList {"relays":["wss://old.example"],"createdAt":1767225500}",
        "saveUserState("dm_relay_list", ["wss://old.example"])",
        "relayManager.connect("wss://old.example")",
        "dispatch identity/setDMRelayList {"relays":["wss://dm1.example","wss://dm2.example"],"createdAt":1767225590}",
        "saveUserState("dm_relay_list", ["wss://dm1.example","wss://dm2.example"])",
        "relayManager.connect("wss://dm1.example")",
        "relayManager.connect("wss://dm2.example")",
      ]
    `);
  });

  it("the list is looked after once, some seconds later", async () => {
    await performLogin("nip07");
    await settle();
    take();
    vi.advanceTimersByTime(4_000);
    await settle();
    expect(take()).toEqual([]);
    vi.advanceTimersByTime(60_000);
    await settle();
    expect(take().filter((l) => l.startsWith("keepOwnDMRelayList"))).toEqual(['keepOwnDMRelayList("#a11")']);
  });

  it("nobody looks after the list of an account that was left meanwhile", async () => {
    await performLogin("nip07");
    await settle();
    await performLogout();
    await settle();
    take();
    vi.advanceTimersByTime(60_000);
    await settle();
    expect(take()).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("own user data, followers and the gift-wrap subscription", () => {
  it("kind 0 / 3 / 10000 / 10001 from the user update the identity slice and the cache; others are ignored", async () => {
    await performLogin("nip07");
    await settle();
    take();
    const s = userDataSub();
    expect(s.relayUrls).toEqual(BOOTSTRAP_RELAYS);
    s.onEvent?.(ev(0, { content: JSON.stringify({ name: "me", lud06: "keepme" }) }));
    s.onEvent?.(ev(0, { content: "not json" }));
    s.onEvent?.(ev(3, { tags: [["p", OTHER], ["p", ALT], ["e", "x"]] }));
    s.onEvent?.(ev(10000, { tags: [["p", OTHER], ["t", "spam"], ["word", "gm"], ["e", hex64(0x55)], ["x", "ignored"]] }));
    s.onEvent?.(ev(10001, { tags: [["e", hex64(0x91)]] }));
    s.onEvent?.(ev(0, { pubkey: OTHER, content: "{}" }));
    ownProfileSub().onEvent?.(ev(0, { content: JSON.stringify({ name: "me2" }), created_at: NOW - 5 }));
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "takeOwnList("event:#e003", "#a11")",
        "takeOwnList("event:#e004", "#a11")",
        "takeOwnList("event:#e005", "#a11")",
        "dispatch identity/setFollowList {"follows":["#c4f","#a17"],"createdAt":1767225540}",
        "saveUserState("follow_list", ["#c4f","#a17"])",
        "dispatch identity/setMuteList {"mutes":[{"type":"pubkey","value":"#c4f"},{"type":"tag","value":"spam"},{"type":"word","value":"gm"},{"type":"event","value":"#55"}],"createdAt":1767225540}",
        "saveUserState("mute_list", [{"type":"pubkey","value":"#c4f"},{"type":"tag","value":"spam"},{"type":"word","value":"gm"},{"type":"event","value":"#55"}])",
        "dispatch identity/setPinnedNotes {"noteIds":["#91"],"createdAt":1767225540}",
        "saveUserState("pinned_notes", ["#91"])",
        "dispatch identity/setProfile {"profile":{"name":"me","lud06":"keepme","created_at":1767225540},"createdAt":1767225540,"isKept":false}",
        "profileCache.handleProfileEvent("event:#e001")",
        "dispatch identity/setProfile {"profile":{"name":"me2","created_at":1767225595},"createdAt":1767225595,"isKept":false}",
        "profileCache.handleProfileEvent("event:#e007")",
        "dispatch identity/setProfile {"profile":{"name":"me2","created_at":1767225595},"createdAt":1767225595,"isKept":false}",
        "profileCache.handleProfileEvent("event:#e007")",
      ]
    `);
  });

  it("EOSE marks the profile checked and, with no kind 3 found, the follow list as checked-and-empty", async () => {
    h.cfg.signerPubkey = OTHER; // has no profile
    await performLogin("nip07");
    await settle();
    take();
    userDataSub().onEOSE?.("s", APP_RELAY);
    ownProfileSub().onEOSE?.("s", APP_RELAY);
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "dispatch identity/setFollowList {"follows":[],"createdAt":1}",
        "dispatch identity/markProfileChecked",
        "dispatch identity/markProfileChecked",
      ]
    `);
  });

  it("with no kind 3 found, the follows of the last session stay on screen", async () => {
    setActivePubkey(ME);
    await saveUserState("follow_list", [OTHER]);
    setActivePubkey(null);
    await performLogin("nip07");
    await settle();
    userDataSub().onEOSE?.("s", APP_RELAY);
    expect(store.getState().identity).toMatchObject({ followList: [OTHER], followListCreatedAt: 1 });
  });

  it("followers are buffered until EOSE and merged with the cached set; later ones are added one by one", async () => {
    await performLogin("nip07");
    await settle();
    take();
    const s = followerSub();
    s.onEvent?.(ev(3, { pubkey: OTHER, tags: [["p", ME]] }));
    s.onEvent?.(ev(3, { pubkey: OTHER, tags: [["p", ME]] }));
    s.onEvent?.(ev(3, { pubkey: ALT, tags: [["p", hex64(0x1)]] })); // does not follow us
    s.onEvent?.(ev(3, { pubkey: ME, tags: [["p", ME]] })); // our own list
    expect(take()).toEqual([]);
    s.onEOSE?.("s", APP_RELAY);
    s.onEvent?.(ev(3, { pubkey: ALT, tags: [["p", ME]] }));
    vi.advanceTimersByTime(10_000); // the safety timer was cleared
    expect(take()).toMatchInlineSnapshot(`
      [
        "dispatch identity/setKnownFollowers ["#c4f"]",
        "dispatch identity/addKnownFollower "#a17"",
      ]
    `);
  });

  it("the follower safety timer merges after 10 s without EOSE, and never into another account", async () => {
    await performLogin("nip07");
    await settle();
    take();
    followerSub().onEvent?.(ev(3, { pubkey: OTHER, tags: [["p", ME]] }));
    vi.advanceTimersByTime(10_000);
    expect(take()).toMatchInlineSnapshot(`
      [
        "dispatch identity/setKnownFollowers ["#c4f"]",
      ]
    `);
  });

  it("the gift-wrap subscriptions, one for each relay: a first login takes a bounded batch; a returning one looks back three days from where that relay was read to", async () => {
    const asked = () => giftWrapSubs().map(({ relayUrls, filters }) => [relayUrls, filters[0]]);
    const batch = { kinds: [1059], "#p": [ME], limit: 200 };
    await performLogin("nip07");
    await settle();
    expect(asked()).toEqual(BOOTSTRAP_RELAYS.map((url) => [[url], batch]));
    take();
    giftWrapSubs()[0].onEOSE?.("s", APP_RELAY, []);
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "saveUserState("gift_wraps_read_up_to", {"ws://localhost:7777":1767225600})",
      ]
    `);

    performCleanup();
    store.dispatch(resetAll());
    h.cfg.subs = [];
    setActivePubkey(ME);
    await saveUserState("dm_relay_list", ["wss://dm.example"]);
    setActivePubkey(null);
    await performLogin("nip07");
    await settle();
    expect(asked()).toEqual([
      [["wss://dm.example"], batch],
      [[APP_RELAY], { kinds: [1059], "#p": [ME], since: NOW - 3 * 24 * 60 * 60 }],
      ...BOOTSTRAP_RELAYS.slice(1).map((url) => [[url], batch]),
    ]);
  });

  it("a shared-project key that arrives later widens the project subscription", async () => {
    await performLogin("nip07");
    await settle();
    take();
    h.cfg.projectKeyListener?.(hex64(0x9e7));
    expect(take()).toMatchInlineSnapshot(`
      [
        "subscriptionManager.subscribe({"filters":[{"kinds":[31683,33123,5],"authors":["#9e7"],"limit":500}],"relayUrls":["ws://localhost:7777","wss://purplepag.es","wss://user.kindpag.es","wss://relay.damus.io"]})",
      ]
    `);
  });

  it("an active-space change is persisted while logged in, and no longer after cleanup", async () => {
    h.cfg.spaces = [spaceRow("s1"), spaceRow("s2")];
    h.cfg.mySpaces = [mySpaceEntry("s1"), mySpaceEntry("s2")];
    await performLogin("nip07");
    await settle();
    take();
    const { setActiveSpace } = await import("@/store/slices/spacesSlice");
    store.dispatch(setActiveSpace("s2"));
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "dispatch spaces/setActiveSpace "s2"",
        "saveUserState("active_space", "s2")",
      ]
    `);
    performCleanup();
    take();
    store.dispatch(setActiveSpace("s1"));
    await settle();
    expect(take().filter((l) => l.startsWith("saveUserState"))).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("relay status bridge", () => {
  it("routes relay OKs, status changes, removals and reconnects", async () => {
    await performLogin("nip07");
    await settle();
    take();
    const cb = h.cfg.relayCallbacks as unknown as {
      onOK(id: string, ok: boolean, msg: string, url: string): void;
      onStatusChange(url: string, status: string, error?: string): void;
      onRelayRemoved(url: string): void;
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    cb.onOK(hex64(0x1), true, "", "wss://a.example");
    cb.onOK(hex64(0x2), false, "restricted: not a member", "wss://a.example");
    h.cfg.connections = new Map([["wss://a.example", { mode: "read", getLatency: () => 42, getEventCount: () => 7 }]]);
    cb.onStatusChange("wss://a.example", "connecting");
    cb.onStatusChange("wss://a.example", "connected");
    cb.onStatusChange("wss://b.example", "error", "refused");
    cb.onRelayRemoved("wss://a.example");
    for (const fn of h.cfg.reconnectHandlers) fn();
    await settle();
    warn.mockRestore();
    expect(take()).toMatchInlineSnapshot(`
      [
        "publishOutbox.handleOK("#1", true, "wss://a.example")",
        "handlePotentialKick("#2", false, "restricted: not a member", "wss://a.example")",
        "publishOutbox.handleOK("#2", false, "wss://a.example")",
        "dispatch relays/addRelay {"url":"wss://a.example","status":"connecting","mode":"read","latencyMs":42,"eventCount":7}",
        "dispatch relays/setRelayStatus {"url":"wss://a.example","status":"connected"}",
        "dispatch relays/updateLatency {"url":"wss://a.example","latencyMs":42}",
        "dispatch relays/addRelay {"url":"wss://b.example","status":"error","mode":"read+write","latencyMs":0,"eventCount":0,"error":"refused"}",
        "dispatch relays/removeRelay "wss://a.example"",
        "publishOutbox.replay()",
      ]
    `);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("listeners — one of each, however often somebody logs in", () => {
  const listenerLines = () => take().filter((l) => /(^|:)(start\w+|onProjectKeyAdded|relayManager\.onReconnect)\(/.test(l));

  it("a login with no cleanup before it replaces the listeners of the earlier one", async () => {
    await performLogin("nip07");
    await settle();
    take();
    await performLogin("nip07");
    await settle();
    // Each is stopped right before its successor starts; a listener with no
    // "stop:" line in front of it runs twice from here on.
    expect(listenerLines()).toMatchInlineSnapshot(`
      [
        "stop:relayManager.onReconnect()",
        "relayManager.onReconnect()",
        "stop:startNotificationPersistence()",
        "startNotificationPersistence()",
        "stop:onProjectKeyAdded()",
        "onProjectKeyAdded()",
        "stop:startDMPersistence()",
        "startDMPersistence()",
        "stop:startDMReadStateSync()",
        "startDMReadStateSync()",
        "stop:startMusicLibrarySync()",
        "startMusicLibrarySync("#a11")",
        "stop:startFriendRequestPersistence()",
        "startFriendRequestPersistence()",
        "stop:startGiftWrapReconciliation()",
        "startGiftWrapReconciliation("#a11", <fn>)",
        "stop:startFollowerPersistence()",
        "startFollowerPersistence()",
        "stop:startNotificationFeed()",
        "startNotificationFeed("#a11")",
      ]
    `);
    // The one that is a plain store subscription, so it logs no start.
    const { setActiveSpace } = await import("@/store/slices/spacesSlice");
    store.dispatch(setActiveSpace("s2"));
    await settle();
    expect(take().filter((l) => l.startsWith("saveUserState"))).toEqual(['saveUserState("active_space", "s2")']);
  });

  it("a reconnect replays the outbox once after any number of logins", async () => {
    h.cfg.bootstrapFails = true;
    await expect(performLogin("nip07")).rejects.toThrow(); // one that got no further than the relays
    h.cfg.bootstrapFails = false;
    await performLogin("nip07");
    await settle();
    performCleanup();
    await performLogin("nip07");
    await settle();
    take();
    for (const fn of h.cfg.reconnectHandlers) fn();
    expect(take()).toEqual(["publishOutbox.replay()"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("cleanup and logout — teardown order", () => {
  it("performCleanup: flush while the old account is active, stop listeners, close subs, clear caches, drop relays", async () => {
    await performLogin("nip07");
    await settle();
    take();
    performCleanup();
    expect(take()).toMatchInlineSnapshot(`
      [
        "abandonMediaSessions()",
        "dm.flushPendingSave()",
        "dmReadState.flushPendingSave()",
        "follower.flushPendingSave()",
        "friendRequest.flushPendingSave()",
        "notification.flushPendingSave()",
        "flushMusicLibrarySync()",
        "stop:relayManager.onReconnect()",
        "stop:startNotificationPersistence()",
        "stop:onProjectKeyAdded()",
        "stop:startDMPersistence()",
        "stop:startDMReadStateSync()",
        "stop:startMusicLibrarySync()",
        "stop:startFriendRequestPersistence()",
        "stop:startGiftWrapReconciliation()",
        "stop:startFollowerPersistence()",
        "stop:startNotificationFeed()",
        "resetLibraryFill()",
        "clearProjectKeySession()",
        "subscriptionManager.closeAll()",
        "stopAllBgChatSubs()",
        "profileCache.clear()",
        "clearDMRelayCache()",
        "clearLastChannelCache()",
        "resetEventPipelineCaches()",
        "verifyBridge.drainPending()",
        "clearMediaGrant()",
        "musicTokenCache.clear()",
        "relayManager.disconnectAll()",
        "dispatch relays/clearRelayConnections",
      ]
    `);
    expect(getSigner()).toBeNull();
    // Listeners were released: a second cleanup stops nothing twice.
    performCleanup();
    expect(take().filter((l) => l.startsWith("stop:"))).toEqual([]);
  });

  it("performLogout: end media and drain sync while the signer is live, cancel (not flush) saves, tear down, wipe state", async () => {
    await performLogin("nip07");
    await settle();
    take();
    await performLogout();
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "endMediaSessionsForAccountChange()",
        "drainMusicLibrarySync()",
        "dm.cancelPendingSave()",
        "dmReadState.cancelPendingSave()",
        "follower.cancelPendingSave()",
        "friendRequest.cancelPendingSave()",
        "notification.cancelPendingSave()",
        "cancelMusicLibrarySync()",
        "stop:relayManager.onReconnect()",
        "stop:startNotificationPersistence()",
        "stop:onProjectKeyAdded()",
        "stop:startDMPersistence()",
        "stop:startDMReadStateSync()",
        "stop:startMusicLibrarySync()",
        "stop:startFriendRequestPersistence()",
        "stop:startGiftWrapReconciliation()",
        "stop:startFollowerPersistence()",
        "stop:startNotificationFeed()",
        "resetLibraryFill()",
        "clearProjectKeySession()",
        "subscriptionManager.closeAll()",
        "stopAllBgChatSubs()",
        "profileCache.clear()",
        "clearDMRelayCache()",
        "clearLastChannelCache()",
        "resetEventPipelineCaches()",
        "verifyBridge.drainPending()",
        "clearMediaGrant()",
        "musicTokenCache.clear()",
        "setActivePubkey(null)",
        "abandonMediaSessions()",
        "relayManager.disconnectAll()",
        "dispatch relays/clearRelayConnections",
        "TauriSigner.clearActive()",
        "purgeWebSecrets()",
        "clearAllUserState()",
        "dispatch store/RESET_ALL",
        "runUpkeep()",
      ]
    `);
    expect(getSigner()).toBeNull();
    expect(store.getState().identity.pubkey).toBeNull();
    expect(await getUserState("session")).toBeUndefined();
  });

  it("performLogout: nothing unsent is left in memory, where the next save would write it back", async () => {
    await performLogin("nip07");
    await settle();
    putDraft(draftKey(ME, "chat:space"), { ...draftAt(""), text: "private" });
    retain(ME, "files:chat:space", ["private"]);
    await performLogout();
    expect(draftKeys()).toEqual([]);
    expect(peekRetained(ME, "files:chat:space")).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("account switching", () => {
  async function twoAccounts(altType = "tauri_keystore") {
    await saveUserState("session", {
      accounts: [
        { pubkey: ME, signerType: "nip07", addedAt: 1 },
        { pubkey: ALT, signerType: altType, addedAt: 2 },
      ],
      activePubkey: ME,
    });
    await performLogin("nip07", ME);
    await settle();
    take();
  }

  it("switchAccount: end media, drain, clean up, switch the keystore, re-prefix storage, reset the store, then log in", async () => {
    await twoAccounts();
    await switchAccount(ALT);
    await settle();
    const lines = take();
    expect(lines.slice(0, lines.findIndex((l) => l.startsWith("dispatch identity/login")) + 1)).toMatchInlineSnapshot(`
      [
        "getUserState("session")",
        "dispatch identity/setSwitchingAccount true",
        "endMediaSessionsForAccountChange()",
        "drainMusicLibrarySync()",
        "abandonMediaSessions()",
        "dm.flushPendingSave()",
        "dmReadState.flushPendingSave()",
        "follower.flushPendingSave()",
        "friendRequest.flushPendingSave()",
        "notification.flushPendingSave()",
        "flushMusicLibrarySync()",
        "stop:relayManager.onReconnect()",
        "stop:startNotificationPersistence()",
        "stop:onProjectKeyAdded()",
        "stop:startDMPersistence()",
        "stop:startDMReadStateSync()",
        "stop:startMusicLibrarySync()",
        "stop:startFriendRequestPersistence()",
        "stop:startGiftWrapReconciliation()",
        "stop:startFollowerPersistence()",
        "stop:startNotificationFeed()",
        "resetLibraryFill()",
        "clearProjectKeySession()",
        "subscriptionManager.closeAll()",
        "stopAllBgChatSubs()",
        "profileCache.clear()",
        "clearDMRelayCache()",
        "clearLastChannelCache()",
        "resetEventPipelineCaches()",
        "verifyBridge.drainPending()",
        "clearMediaGrant()",
        "musicTokenCache.clear()",
        "relayManager.disconnectAll()",
        "dispatch relays/clearRelayConnections",
        "TauriSigner.switchAccount("#a17")",
        "setActivePubkey("#a17")",
        "dispatch store/RESET_ALL",
        "saveUserState("session", {"accounts":[{"pubkey":"#a11","signerType":"nip07","addedAt":1767225600000},{"pubkey":"#a17","signerType":"tauri_keystore","addedAt":2}],"activePubkey":"#a17"})",
        "relayManager.setGlobalCallbacks(["onOK","onStatusChange","onRelayRemoved"])",
        "relayManager.onReconnect()",
        "wireSelfWrapOutboxAcks()",
        "relayManager.connectToBootstrapAndWait()",
        "TauriSigner.switchAccount("#a17")",
        "createSigner("tauri")",
        "tauriSigner.getPublicKey()",
        "setActivePubkey("#a17")",
        "dispatch identity/login {"pubkey":"#a17","signerType":"tauri_keystore"}",
      ]
    `);
    expect(lines.filter((l) => l.startsWith("dispatch identity/setSwitchingAccount"))).toEqual([
      "dispatch identity/setSwitchingAccount true",
      "dispatch identity/setSwitchingAccount false",
    ]);
    expect(store.getState().identity.pubkey).toBe(ALT);
    expect(store.getState().identity.signerType).toBe("tauri_keystore");
    expect((await getUserState<{ activePubkey: string }>("session"))?.activePubkey).toBe(ALT);
  });

  it("switchAccount to and back between two NIP-07 accounts logs each in as itself", async () => {
    await twoAccounts("nip07");
    h.cfg.signerPubkey = ALT;
    await switchAccount(ALT);
    await settle();
    expect(store.getState().identity.pubkey).toBe(ALT);
    h.cfg.signerPubkey = ME;
    await switchAccount(ME);
    await settle();
    expect(store.getState().identity.pubkey).toBe(ME);
    expect(store.getState().identity.accounts.map((a) => a.pubkey)).toEqual([ME, ALT]);
  });

  // Whether a copy is the newest one is looked up on the disk. When that is
  // over, the relays may be hung up already, and the store still names the
  // account: a logout has more to clear, a switch waits for the keystore.
  describe.each([
    ["relay list", relayListSub, { kind: 10002, tags: [["r", "wss://late.example"]] }],
    ["list of message relays", dmRelaySub, { kind: 10050, tags: [["relay", "wss://late.example"]] }],
    ["profile", ownProfileSub, { kind: 0, content: JSON.stringify({ name: "late.example" }) }],
  ])("a %s that arrives right before the account is left", (_name, question, { kind, ...late }) => {
    it.each([
      ["a logout", () => performLogout()],
      ["a switch", () => {
        // It asks for a finger first.
        vi.spyOn(TauriSigner, "switchAccount").mockImplementationOnce(async (pubkey) => {
          await settle();
          h.cfg.signerPubkey = pubkey;
        });
        return switchAccount(ALT);
      }],
    ])("by %s is not shown, saved or dialed any more", async (_how, leave) => {
      await twoAccounts();
      const { onEvent } = question();
      vi.spyOn(subscriptionManager, "closeAll").mockImplementationOnce(() => onEvent!(ev(kind, { created_at: NOW + 60, ...late })));
      await leave();
      await settle();
      const lines = take();
      expect(lines).toContain("relayManager.disconnectAll()");
      expect(lines.filter((line) => line.includes("late.example"))).toEqual([]);
    });
  });

  it("switchAccount rejects an unknown account before touching anything, and always clears the switching flag", async () => {
    await twoAccounts();
    await expect(switchAccount(OTHER)).rejects.toThrow(/Account not found/);
    expect(take().filter((l) => !l.startsWith("getUserState"))).toEqual([]);

    h.cfg.bootstrapFails = true;
    await expect(switchAccount(ALT)).rejects.toThrow(/offline/);
    expect(store.getState().identity.switchingAccount).toBe(false);
  });

  it("addAccountFromSecret: the active key is a no-op; a new key is imported, then cleanup, reset and login", async () => {
    await twoAccounts();
    h.cfg.secretPubkeys = { "nsec-me": ME, "nsec-new": OTHER };
    expect(await addAccountFromSecret("nsec-me")).toEqual({ status: "already_active" });
    expect(take()).toMatchInlineSnapshot(`
      [
        "TauriSigner.pubkeyForSecret("nsec-me")",
      ]
    `);
    expect(await addAccountFromSecret("nsec-new")).toEqual({ status: "added", pubkey: OTHER });
    await settle();
    const lines = take();
    expect(lines.slice(0, lines.findIndex((l) => l.startsWith("relayManager.setGlobalCallbacks")) + 1)).toMatchInlineSnapshot(`
      [
        "TauriSigner.pubkeyForSecret("nsec-new")",
        "endMediaSessionsForAccountChange()",
        "TauriSigner.importKey("nsec-new")",
        "dispatch identity/setSwitchingAccount true",
        "abandonMediaSessions()",
        "dm.flushPendingSave()",
        "dmReadState.flushPendingSave()",
        "follower.flushPendingSave()",
        "friendRequest.flushPendingSave()",
        "notification.flushPendingSave()",
        "flushMusicLibrarySync()",
        "stop:relayManager.onReconnect()",
        "stop:startNotificationPersistence()",
        "stop:onProjectKeyAdded()",
        "stop:startDMPersistence()",
        "stop:startDMReadStateSync()",
        "stop:startMusicLibrarySync()",
        "stop:startFriendRequestPersistence()",
        "stop:startGiftWrapReconciliation()",
        "stop:startFollowerPersistence()",
        "stop:startNotificationFeed()",
        "resetLibraryFill()",
        "clearProjectKeySession()",
        "subscriptionManager.closeAll()",
        "stopAllBgChatSubs()",
        "profileCache.clear()",
        "clearDMRelayCache()",
        "clearLastChannelCache()",
        "resetEventPipelineCaches()",
        "verifyBridge.drainPending()",
        "clearMediaGrant()",
        "musicTokenCache.clear()",
        "relayManager.disconnectAll()",
        "dispatch relays/clearRelayConnections",
        "dispatch store/RESET_ALL",
        "relayManager.setGlobalCallbacks(["onOK","onStatusChange","onRelayRemoved"])",
      ]
    `);
    expect(store.getState().identity.accounts.map((a) => a.pubkey)).toEqual([ME, ALT, OTHER]);
  });

  it("addGeneratedAccount and addBunkerAccount follow the same frame", async () => {
    await twoAccounts();
    h.cfg.generatedPubkey = OTHER;
    await addGeneratedAccount();
    await settle();
    const generated = take();
    h.cfg.signerPubkey = hex64(0xb0b);
    await addBunkerAccount("bunker://y", "33".repeat(32));
    await settle();
    const bunker = take();
    const head = (lines: string[]) => lines.slice(0, lines.findIndex((l) => l.startsWith("relayManager.setGlobalCallbacks")) + 1).filter((l) => !/^(stop:|dispatch relays)/.test(l));
    expect({ generated: head(generated).slice(0, 6), bunker: head(bunker).slice(0, 4) }).toMatchInlineSnapshot(`
      {
        "bunker": [
          "endMediaSessionsForAccountChange()",
          "dispatch identity/setSwitchingAccount true",
          "abandonMediaSessions()",
          "dm.flushPendingSave()",
        ],
        "generated": [
          "endMediaSessionsForAccountChange()",
          "TauriSigner.generateKey()",
          "dispatch identity/setSwitchingAccount true",
          "abandonMediaSessions()",
          "dm.flushPendingSave()",
          "dmReadState.flushPendingSave()",
        ],
      }
    `);
    expect(bunker.filter((l) => l.startsWith("Nip46Signer.connect"))).toMatchInlineSnapshot(`
      [
        "Nip46Signer.connect("bunker://y", "bytes:32", {})",
      ]
    `);
    expect(store.getState().identity.signerType).toBe("nip46");
  });

  // The onboarding offers to back up a new key, and only a new one.
  it("only an account that was added with a new key is known as such", async () => {
    await twoAccounts();
    h.cfg.generatedPubkey = OTHER;
    await addGeneratedAccount();
    expect(store.getState().onboarding.loginMethod).toBe("generate");
    await switchAccount(ALT);
    expect(store.getState().onboarding.loginMethod).toBeNull();
  });

  it("addStoredAccount: a key the keystore still holds is switched to, then cleanup, reset and login", async () => {
    await twoAccounts();
    await addStoredAccount(OTHER);
    await settle();
    const lines = take();
    const head = lines.slice(0, lines.findIndex((l) => l.startsWith("relayManager.setGlobalCallbacks")) + 1).filter((l) => !/^(stop:|dispatch relays)/.test(l));
    expect(head.slice(0, 4)).toMatchInlineSnapshot(`
      [
        "endMediaSessionsForAccountChange()",
        "TauriSigner.switchAccount("#c4f")",
        "dispatch identity/setSwitchingAccount true",
        "abandonMediaSessions()",
      ]
    `);
    expect(store.getState().identity.pubkey).toBe(OTHER);
    expect(store.getState().identity.signerType).toBe("tauri_keystore");
    expect(store.getState().identity.accounts.map((a) => a.pubkey)).toEqual([ME, ALT, OTHER]);
  });

  it("addStoredAccount: a key the keystore no longer holds fails before anything is torn down", async () => {
    await twoAccounts();
    h.cfg.missingKeys = [OTHER];
    await expect(addStoredAccount(OTHER)).rejects.toThrow(/No key found/);
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "endMediaSessionsForAccountChange()",
        "TauriSigner.switchAccount("#c4f")",
      ]
    `);
    expect(store.getState().identity.pubkey).toBe(ME);
    expect(store.getState().identity.accounts.map((a) => a.pubkey)).toEqual([ME, ALT]);
  });

  // The loading screen replaces the whole tree, and with it the modal that
  // asked. A keystore refusal has to arrive while that modal is still up, or
  // nobody reads why nothing happened.
  it("a key the keystore cannot store never raises the loading screen, and the session is untouched", async () => {
    await twoAccounts();
    h.cfg.keyNotSaved = true;
    h.cfg.secretPubkeys = { "nsec-new": OTHER };

    await expect(addGeneratedAccount()).rejects.toThrow(/Couldn't save the key/);
    await expect(addAccountFromSecret("nsec-new")).rejects.toThrow(/Couldn't save the key/);
    await settle();

    const lines = take();
    expect(lines.filter((l) => l.includes("setSwitchingAccount"))).toEqual([]);
    expect(lines.filter((l) => /^(abandonMediaSessions|dispatch store\/RESET_ALL|dispatch identity\/login)/.test(l))).toEqual([]);
    expect(store.getState().identity.pubkey).toBe(ME);
    expect(store.getState().identity.accounts.map((a) => a.pubkey)).toEqual([ME, ALT]);
  });

  it("addStoredAccount: the account that is already active is left alone", async () => {
    await twoAccounts();
    await addStoredAccount(ME);
    await settle();
    expect(take()).toEqual([]);
    expect(store.getState().identity.pubkey).toBe(ME);
  });

  // Logging out must never cost anyone their key: it used to delete it from
  // the keystore, with no warning, which ended the account for anyone without
  // a backup. The key stays; only Settings › Security › Delete Key removes it.
  it("removeAccount: a background keystore account is dropped from the list and its key stays", async () => {
    await twoAccounts();
    win.__TAURI_INTERNALS__ = {};
    await removeAccount(ALT);
    await settle();
    expect(take()).toMatchInlineSnapshot(`
      [
        "getUserState("session")",
        "clearAccountState("#a17")",
        "saveUserState("session", {"accounts":[{"pubkey":"#a11","signerType":"nip07","addedAt":1767225600000}],"activePubkey":"#a11"})",
        "dispatch identity/setAccounts [{"pubkey":"#a11","signerType":"nip07","addedAt":1767225600000}]",
        "clearAccountState("#a17")",
        "TauriSigner.logOut("#a17")",
        "runUpkeep()",
      ]
    `);
    expect(store.getState().identity.pubkey).toBe(ME);
  });

  it("removeAccount: removing the active account ends its call first, then switches to the next one", async () => {
    await twoAccounts();
    await removeAccount(ME);
    await settle();
    const lines = take();
    expect(lines.slice(0, lines.findIndex((l) => l.startsWith("TauriSigner.switchAccount")) + 1).filter((l) => !/^(stop:|dispatch relays)/.test(l)).slice(0, 12)).toMatchInlineSnapshot(`
      [
        "getUserState("session")",
        "endMediaSessionsForAccountChange()",
        "clearAccountState("#a11")",
        "saveUserState("session", {"accounts":[{"pubkey":"#a17","signerType":"tauri_keystore","addedAt":2}],"activePubkey":"#a17"})",
        "getUserState("session")",
        "dispatch identity/setSwitchingAccount true",
        "endMediaSessionsForAccountChange()",
        "drainMusicLibrarySync()",
        "abandonMediaSessions()",
        "dm.flushPendingSave()",
        "dmReadState.flushPendingSave()",
        "follower.flushPendingSave()",
      ]
    `);
    expect(store.getState().identity.pubkey).toBe(ALT);
    expect(store.getState().identity.accounts.map((a) => a.pubkey)).toEqual([ALT]);
  });

  // Switching away saves the account that is being left. For a removed one
  // that put its decrypted messages back on the disk after they were cleared.
  it("removeAccount: nothing of the removed account is left on disk once the other one is active", async () => {
    await twoAccounts();
    setActivePubkey(ALT);
    await saveUserState("dm_state", { messages: "of the other account" });
    setActivePubkey(ME);
    h.cfg.writeDMState = () => void saveUserState("dm_state", { messages: "decrypted" });
    for (const who of [ME, ALT]) putDraft(draftKey(who, "chat:space"), { ...draftAt(""), text: "private" });
    // Until the keystore has answered, what finishes late is still saved for it.
    vi.spyOn(TauriSigner, "switchAccount").mockImplementationOnce(async (pubkey) => {
      await saveUserState("friend_requests", { requests: "late" });
      h.cfg.signerPubkey = pubkey;
    });
    await removeAccount(ME);
    await settle();
    const rows = (await (await getDB()).getAllKeys("user_state")) as string[];
    expect(rows.filter((key) => key.startsWith(`${ME}:`))).toEqual([]);
    expect(draftKeys()).toEqual([draftKey(ALT, "chat:space")]);
    expect(rows).toContain(`${ALT}:dm_state`);
  });

  // Signing in to the other account can take minutes (a bunker that is offline),
  // and the app can be closed at any point of it.
  it.each([["a removed account leaves nothing", removeAccount, ME], ["an account that is only left keeps everything", switchAccount, ALT]])(
    "while the other account is still signing in, %s on disk",
    async (_, leave, target) => {
      await twoAccounts();
      h.cfg.writeDMState = () => void saveUserState("dm_state", { messages: "decrypted" });
      putDraft(draftKey(ME, "chat:space"), { ...draftAt(""), text: "private" });
      for (const who of [ME, ALT]) retain(who, "files:chat:space", "private");
      const signingIn = vi.spyOn(TauriSigner, "switchAccount").mockReturnValue(new Promise(() => {}));
      void leave(target);
      await vi.waitFor(() => expect(signingIn).toHaveBeenCalled());
      signingIn.mockRestore();
      const rows = (await (await getDB()).getAllKeys("user_state")) as string[];
      const stays = leave === switchAccount;
      expect(rows.includes(`${ME}:dm_state`)).toBe(stays);
      expect(rows.some((key) => key.startsWith(`${ME}:`))).toBe(stays);
      expect(draftKeys()).toEqual(stays ? [draftKey(ME, "chat:space")] : []);
      expect([ME, ALT].map((who) => peekRetained(who, "files:chat:space"))).toEqual([stays ? "private" : undefined, "private"]);
    },
  );

  // The key stays stored, so the keystore has to drop its in-memory copy, or
  // the account could be signed back in to with one click and no Touch ID.
  // It goes last, once the session has moved to the other account.
  it("removeAccount: the active keystore account's key is forgotten after the switch, and never deleted", async () => {
    await saveUserState("session", {
      accounts: [
        { pubkey: ME, signerType: "tauri_keystore", addedAt: 1 },
        { pubkey: ALT, signerType: "nip07", addedAt: 2 },
      ],
      activePubkey: ME,
    });
    win.__TAURI_INTERNALS__ = {};
    await performLogin("tauri", ME);
    await settle();
    take();

    h.cfg.signerPubkey = ALT;
    await removeAccount(ME);
    await settle();
    const lines = take();

    expect(lines.filter((l) => l.includes("keystore_delete_key"))).toEqual([]);
    expect(lines.filter((l) => l.startsWith("TauriSigner.logOut"))).toEqual([`TauriSigner.logOut("#a11")`]);
    const loggedInAsOther = lines.findIndex((l) => l.startsWith(`dispatch identity/login {"pubkey":"#a17"`));
    expect(loggedInAsOther).toBeGreaterThan(-1);
    expect(lines.indexOf(`TauriSigner.logOut("#a11")`)).toBeGreaterThan(loggedInAsOther);
    expect(store.getState().identity.pubkey).toBe(ALT);
    expect(store.getState().identity.accounts.map((a) => a.pubkey)).toEqual([ALT]);
  });

  it("removeAccount: logging out of the last keystore account keeps its key in the keystore", async () => {
    await saveUserState("session", { accounts: [{ pubkey: ME, signerType: "tauri_keystore", addedAt: 1 }], activePubkey: ME });
    win.__TAURI_INTERNALS__ = {};
    await performLogin("tauri", ME);
    await settle();
    take();
    await removeAccount(ME);
    await settle();
    const lines = take();
    expect(lines.filter((l) => l.includes("keystore_delete_key"))).toEqual([]);
    // A full logout: the keystore is only told that no account is active.
    expect(lines).toContain("TauriSigner.clearActive()");
    expect(lines.slice(-2)).toEqual(["dispatch store/RESET_ALL", "runUpkeep()"]);
    expect(store.getState().identity.pubkey).toBeNull();
  });

  it("removeAccount: the last account is a full logout; a bunker account's stored connection is deleted", async () => {
    await saveUserState("session", { accounts: [{ pubkey: ME, signerType: "nip46", addedAt: 1 }], activePubkey: ME });
    h.cfg.secrets.set(nip46SecretKey(ME), JSON.stringify({ bunkerUri: "bunker://z", clientSecretHex: "44".repeat(32) }));
    await performLogin("nip46", ME);
    await settle();
    take();
    await removeAccount(ME);
    await settle();
    const lines = take();
    expect(lines.slice(0, 6)).toMatchInlineSnapshot(`
      [
        "getUserState("session")",
        "endMediaSessionsForAccountChange()",
        "clearAccountState("#a11")",
        "deleteSecret("nip46_#a11")",
        "endMediaSessionsForAccountChange()",
        "drainMusicLibrarySync()",
      ]
    `);
    expect(lines.slice(-2)).toEqual(["dispatch store/RESET_ALL", "runUpkeep()"]);
    expect(h.cfg.secrets.has(nip46SecretKey(ME))).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

// Removing a stored key from the login screen is not a logout: nobody is
// signed in. But a session that could not be restored at startup is still
// saved, and still lists the account whose key just went. Left there, that
// account is what the next start tries to open, and it sits in the account
// menu as an entry nothing can open.
describe("leaving an account while its login is still going on", () => {
  /** The app is on screen, and the login waits for the server's list of spaces.
   *  One that starts later gets its list at once. */
  async function loginInProgress() {
    let goOn = () => {};
    const answers = [new Promise<void>((resolve) => (goOn = resolve))];
    const io = h.io;
    const held = vi
      .spyOn(h, "io")
      .mockImplementation(() => (h.log[h.log.length - 1] === "fetchMySpaces()" && answers.pop()) || io());
    onTestFinished(() => held.mockRestore());
    const login = performLogin("nip07", ME);
    await settle();
    expect(store.getState().identity.pubkey).toBe(ME);
    take();
    return { login, goOn };
  }

  const saved = async () => {
    const session = await getUserState<{ accounts: { pubkey: string }[]; activePubkey: string }>("session");
    return session && { accounts: session.accounts.map((a) => a.pubkey), active: session.activePubkey };
  };

  it.each([
    ["performLogout", () => performLogout()],
    ["removeAccount", () => removeAccount(ME)],
  ])("%s: the login finishes first, and nothing of it is left", async (_name, leave) => {
    const { login, goOn } = await loginInProgress();
    const leaving = leave();
    await settle();
    expect(take()).toEqual([]);
    goOn();
    await Promise.all([login, leaving]);
    await settle();
    expect(store.getState().identity.pubkey).toBeNull();
    expect(await saved()).toBeUndefined();
    const lines = take();
    const started = lines.filter((l) => /^start\w+\(/.test(l)).map((l) => l.replace(/\(.*/, ""));
    expect(started).toContain("startDMPersistence");
    for (const name of started) expect(lines.some((l) => l.startsWith(`stop:${name}(`)), name).toBe(true);
  });

  it("one that hangs is waited for five seconds, and goes no further when it wakes up", async () => {
    const { login, goOn } = await loginInProgress();
    const leaving = performLogout();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(store.getState().identity.pubkey).toBe(ME);
    await vi.advanceTimersByTimeAsync(200);
    await leaving;
    expect(store.getState().identity.pubkey).toBeNull();
    take();
    goOn();
    await login;
    await settle();
    expect(take().filter((l) => /^start|^saveUserState|subscribe/.test(l))).toEqual([]);
    expect(await saved()).toBeUndefined();
  });

  it("somebody who adds another account keeps the first", async () => {
    const { login, goOn } = await loginInProgress();
    const adding = addStoredAccount(ALT);
    await settle();
    expect(take()).toEqual([]);
    goOn();
    await Promise.all([login, adding]);
    await settle();
    expect(await saved()).toEqual({ accounts: [ME, ALT], active: ALT });
    expect(store.getState().identity.pubkey).toBe(ALT);
  });

  it("nor does a switch lose it from the list", async () => {
    await saveUserState("session", { accounts: [{ pubkey: ALT, signerType: "tauri_keystore", addedAt: 1 }], activePubkey: ALT });
    const { login, goOn } = await loginInProgress();
    const switching = switchAccount(ALT);
    await settle();
    expect(take()).toEqual([]);
    goOn();
    await Promise.all([login, switching]);
    await settle();
    expect(await saved()).toEqual({ accounts: [ALT, ME], active: ALT });
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("forgetSignedOutAccount — a stored key was removed with nobody signed in", () => {
  const keystore = (pubkey: string, addedAt: number) => ({ pubkey, signerType: "tauri_keystore", addedAt });

  /** The desktop app starts and the keystore will not open the active account's key: the login screen. */
  async function sessionNotRestored(accounts: Array<{ pubkey: string; signerType: string; addedAt: number }>) {
    await saveUserState("session", { accounts, activePubkey: accounts[0].pubkey });
    for (const { pubkey } of accounts) {
      setActivePubkey(pubkey);
      await saveUserState("dm_state", { of: pubkey });
    }
    setActivePubkey(null);
    win.__TAURI_INTERNALS__ = {};
    // The keystore opens no key, so the signer cannot answer for the session's account.
    h.cfg.missingKeys = accounts.map((a) => a.pubkey);
    h.cfg.signerPubkey = "";
    const mismatch = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await tryRestoreSession()).toBe(false);
    mismatch.mockRestore();
    await settle();
    expect(store.getState().identity.pubkey).toBeNull();
    take();
  }

  async function cachedStateOf(pubkey: string) {
    setActivePubkey(pubkey);
    const state = await getUserState("dm_state");
    setActivePubkey(null);
    take();
    return state;
  }

  it("drops the account from the saved session and clears its cached state, and touches nothing else", async () => {
    await sessionNotRestored([keystore(ME, 1), keystore(ALT, 2)]);
    expect(store.getState().identity.accounts.map((a) => a.pubkey)).toEqual([ME, ALT]);

    await forgetSignedOutAccount(ME);
    await settle();

    expect(take()).toMatchInlineSnapshot(`
      [
        "getUserState("session")",
        "clearAccountState("#a11")",
        "saveUserState("session", {"accounts":[{"pubkey":"#a17","signerType":"tauri_keystore","addedAt":2}],"activePubkey":"#a17"})",
        "dispatch identity/setAccounts [{"pubkey":"#a17","signerType":"tauri_keystore","addedAt":2}]",
      ]
    `);
    expect(store.getState().identity.pubkey).toBeNull();
    expect(await cachedStateOf(ME)).toBeUndefined();
    expect(await cachedStateOf(ALT)).toEqual({ of: ALT });
  });

  it("leaves the session's active account alone when another one is forgotten", async () => {
    await sessionNotRestored([keystore(ME, 1), keystore(ALT, 2)]);

    await forgetSignedOutAccount(ALT);
    await settle();
    take();

    expect(await getUserState("session")).toEqual({ accounts: [keystore(ME, 1)], activePubkey: ME });
    expect(store.getState().identity.accounts.map((a) => a.pubkey)).toEqual([ME]);
    expect(await cachedStateOf(ME)).toEqual({ of: ME });
    expect(await cachedStateOf(ALT)).toBeUndefined();
  });

  it("forgetting the only account leaves no saved session", async () => {
    await sessionNotRestored([keystore(ME, 1)]);

    await forgetSignedOutAccount(ME);
    await settle();
    take();

    expect(await getUserState("session")).toBeUndefined();
    expect(store.getState().identity.accounts).toEqual([]);
    expect(await tryRestoreSession()).toBe(false);
  });

  it("does nothing for an account the saved session does not list", async () => {
    await sessionNotRestored([keystore(ME, 1)]);

    await forgetSignedOutAccount(OTHER);
    await settle();

    expect(take()).toEqual([`getUserState("session")`]);
    expect(await getUserState("session")).toEqual({ accounts: [keystore(ME, 1)], activePubkey: ME });
  });

  // The same person can be in the session through a remote signer while an
  // older copy of their key sits in the keystore. Removing that copy does not
  // end the remote-signer account.
  it("keeps an entry for the same pubkey that signs with a remote signer", async () => {
    const remote = { pubkey: ME, signerType: "nip46", addedAt: 1 };
    await saveUserState("session", { accounts: [remote], activePubkey: ME });
    setActivePubkey(ME);
    await saveUserState("dm_state", { of: ME });
    setActivePubkey(null);
    take();

    await forgetSignedOutAccount(ME);
    await settle();

    expect(take()).toEqual([`getUserState("session")`]);
    expect(await getUserState("session")).toEqual({ accounts: [remote], activePubkey: ME });
    expect(await cachedStateOf(ME)).toEqual({ of: ME });
  });

  // An account in a running session is logged out with removeAccount, which
  // ends its call and switches away first. This is not that.
  it("does nothing while anyone is signed in", async () => {
    await saveUserState("session", { accounts: [{ pubkey: ME, signerType: "nip07", addedAt: 1 }, keystore(ALT, 2)], activePubkey: ME });
    await performLogin("nip07", ME);
    await settle();
    take();

    await forgetSignedOutAccount(ALT);
    await forgetSignedOutAccount(ME);
    await settle();

    expect(take()).toEqual([]);
    expect(store.getState().identity.pubkey).toBe(ME);
    expect(store.getState().identity.accounts.map((a) => a.pubkey)).toEqual([ME, ALT]);
    expect((await getUserState<{ accounts: unknown[] }>("session"))?.accounts).toHaveLength(2);
  });
});
