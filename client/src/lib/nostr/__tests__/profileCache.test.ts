import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "../../../types/nostr";

// --- Mocks (hoisted before profileCache imports them) ---

vi.mock("../relayManager", () => ({
  relayManager: {
    subscribe: vi.fn(() => "sub_test"),
    closeSubscription: vi.fn(),
    getReadRelays: vi.fn(() => []),
    getAllConnections: vi.fn(() => new Map()),
    // groupSubscriptions registers a reconnect listener at module load (pulled
    // in transitively via kickHandler → spaceCleanup).
    onReconnect: vi.fn(() => () => {}),
  },
}));

// No Web Worker in tests: the same check on this thread.
vi.mock("../verifyWorkerBridge", async () => {
  const { verifyEventSync } = await import("../verifyEvent");
  return { verifyBridge: { verify: vi.fn(async (event: NostrEvent) => verifyEventSync(event)) } };
});

vi.mock("../../db/profileStore", () => ({
  getProfile: vi.fn(async () => undefined), // IDB miss by default
  putProfile: vi.fn(async () => {}),
}));

vi.mock("../../api/profiles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/profiles")>();
  return { ...actual, batchProfiles: vi.fn() }; // keep real cachedProfileToKind0
});

import { profileCache } from "../profileCache";
import { relayManager } from "../relayManager";
import { verifyBridge } from "../verifyWorkerBridge";
import { batchProfiles } from "../../api/profiles";
import { getProfile } from "../../db/profileStore";

const subscribeMock = relayManager.subscribe as unknown as Mock;
const batchMock = batchProfiles as unknown as Mock;
const getProfileMock = getProfile as unknown as Mock;

const PK = {
  a: "a".repeat(64),
  b: "b".repeat(64),
  c: "c".repeat(64),
  d: "d".repeat(64),
  e: "e".repeat(64),
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A backend CachedProfile row. */
function row(pubkey: string, createdAt: number | null, name = "name-" + pubkey.slice(0, 4)) {
  return {
    pubkey,
    name,
    displayName: null,
    picture: null,
    about: null,
    nip05: null,
    banner: null,
    lud16: null,
    website: null,
    createdAt,
    fetchedAt: Date.now(),
  };
}

/** A signed-shaped kind:0 relay event. */
function kind0(pubkey: string, createdAt: number, name: string): NostrEvent {
  return {
    id: "0".repeat(64),
    pubkey,
    kind: 0,
    created_at: createdAt,
    tags: [],
    content: JSON.stringify({ name }),
    sig: "0".repeat(128),
  };
}

/** Authors targeted by the most recent relay subscribe() call, or null if none. */
function lastRelayAuthors(): string[] | null {
  if (subscribeMock.mock.calls.length === 0) return null;
  const opts = subscribeMock.mock.calls[subscribeMock.mock.calls.length - 1][0];
  return opts.filters[0].authors as string[];
}

beforeEach(() => {
  profileCache.clear();
  subscribeMock.mockClear();
  batchMock.mockReset();
  batchMock.mockResolvedValue({ data: [] }); // default: backend miss
});

describe("profileCache created_at version guard (ingest)", () => {
  it("accepts a newer kind:0 and rejects an older one (no regression)", () => {
    profileCache.handleProfileEvent(kind0(PK.a, 500, "newer"));
    expect(profileCache.getCached(PK.a)?.name).toBe("newer");

    // Older event must not overwrite.
    profileCache.handleProfileEvent(kind0(PK.a, 100, "older"));
    expect(profileCache.getCached(PK.a)?.name).toBe("newer");

    // Equal timestamp also rejected (not a downgrade).
    profileCache.handleProfileEvent(kind0(PK.a, 500, "equal"));
    expect(profileCache.getCached(PK.a)?.name).toBe("newer");

    // A strictly newer event wins.
    profileCache.handleProfileEvent(kind0(PK.a, 900, "newest"));
    expect(profileCache.getCached(PK.a)?.name).toBe("newest");
  });

  it("notifies subscribers when a newer profile arrives", () => {
    const seen: string[] = [];
    profileCache.subscribe(PK.a, (p) => seen.push(p.name ?? ""));
    profileCache.handleProfileEvent(kind0(PK.a, 100, "first"));
    profileCache.handleProfileEvent(kind0(PK.a, 50, "stale")); // rejected → no notify
    profileCache.handleProfileEvent(kind0(PK.a, 200, "second"));
    expect(seen).toEqual(["first", "second"]);
  });
});

describe("profileCache L3 (backend) → L4 (relay) routing", () => {
  it("backend hit with a real version skips the relay fetch", async () => {
    batchMock.mockResolvedValue({ data: [row(PK.a, 1234, "Alice")] });
    const seen: string[] = [];
    profileCache.subscribe(PK.a, (p) => seen.push(p.name ?? ""));

    await wait(350); // debounce + backend

    expect(batchMock).toHaveBeenCalledTimes(1);
    expect(profileCache.getCached(PK.a)?.name).toBe("Alice");
    expect(seen).toContain("Alice");
    expect(subscribeMock).not.toHaveBeenCalled(); // no relay fetch
  });

  it("backend miss falls through to a relay fetch", async () => {
    batchMock.mockResolvedValue({ data: [] });
    profileCache.subscribe(PK.b, () => {});

    await wait(350);

    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(lastRelayAuthors()).toContain(PK.b);
  });

  it("backend legacy row (created_at null) still paints but is relay-revalidated", async () => {
    batchMock.mockResolvedValue({ data: [row(PK.c, null, "LegacyName")] });
    const seen: string[] = [];
    profileCache.subscribe(PK.c, (p) => seen.push(p.name ?? ""));

    await wait(350);

    expect(seen).toContain("LegacyName"); // painted from backend
    expect(lastRelayAuthors()).toContain(PK.c); // but still queried from relays
  });

  it("backend error falls through to a relay fetch (best-effort, never a dependency)", async () => {
    batchMock.mockRejectedValue(new Error("backend down"));
    profileCache.subscribe(PK.d, () => {});

    await wait(350);

    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(lastRelayAuthors()).toContain(PK.d);
  });

  it("coalesces multiple pubkeys requested in the same window into one backend call", async () => {
    batchMock.mockResolvedValue({ data: [] });
    profileCache.subscribe(PK.a, () => {});
    profileCache.subscribe(PK.b, () => {});
    profileCache.subscribe(PK.e, () => {});

    await wait(350);

    expect(batchMock).toHaveBeenCalledTimes(1);
    expect(batchMock.mock.calls[0][0].sort()).toEqual([PK.a, PK.b, PK.e].sort());
    // All three missed → one relay batch for all.
    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(lastRelayAuthors()!.sort()).toEqual([PK.a, PK.b, PK.e].sort());
  });

  it("does not re-fetch a pubkey already resolved in memory", async () => {
    profileCache.handleProfileEvent(kind0(PK.a, 100, "cached"));
    profileCache.subscribe(PK.a, () => {});

    await wait(350);

    expect(batchMock).not.toHaveBeenCalled();
    expect(subscribeMock).not.toHaveBeenCalled();
  });

  it("re-checks cache after backend await — skips relay if IDB resolved meanwhile", async () => {
    // Simulate the race I caught from the trace: subscribe schedules the batch,
    // batch fires + awaits backend HTTP, and DURING that await the IDB callback
    // resolves the same pubkey. Without the post-await re-check, we'd waste a
    // 21-relay REQ on profiles we already have locally.
    let resolveBackend!: (rows: Array<ReturnType<typeof row>>) => void;
    batchMock.mockImplementation(
      () => new Promise((r) => { resolveBackend = (rows) => r({ data: rows }); }),
    );

    profileCache.subscribe(PK.a, () => {});
    await wait(80); // past debounce → flushBatch is now awaiting backend

    // Simulate IDB hit landing while backend HTTP is pending.
    profileCache.handleProfileEvent(kind0(PK.a, 1000, "from-idb"));
    expect(profileCache.getCached(PK.a)?.name).toBe("from-idb");

    // Backend returns empty.
    resolveBackend([]);
    await wait(10); // flush microtasks so flushBatch's post-await branch runs

    // The re-check should have caught the IDB-populated cache → no relay REQ.
    expect(subscribeMock).not.toHaveBeenCalled();
  });
});

describe("profileCache backend timeout", () => {
  it("bounds the backend wait — falls through to relay if the HTTP call hangs past BACKEND_TIMEOUT_MS", async () => {
    // Signal-aware mock: respects AbortSignal so AbortSignal.timeout(800) actually
    // bites. Without this guard, a flaky backend could block UI for seconds.
    batchMock.mockImplementation((_pubkeys: string[], signal?: AbortSignal) => {
      return new Promise((_resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
        // otherwise never resolves
      });
    });

    profileCache.subscribe(PK.a, () => {});
    // 50 ms debounce + 800 ms backend timeout = ~850 ms. Wait a bit more for slack.
    await wait(1100);

    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(lastRelayAuthors()).toContain(PK.a);
  }, 2000);
});

describe("profileCache IDB read coalescing", () => {
  it("fires a single IDB read for many concurrent subscribes to the same uncached author", () => {
    getProfileMock.mockClear();
    const unsubs = Array.from({ length: 50 }, () =>
      profileCache.subscribe(PK.a, () => {}),
    );
    // 50 cards on one author's profile → ONE IDB read, not 50.
    expect(getProfileMock).toHaveBeenCalledTimes(1);
    expect(getProfileMock).toHaveBeenCalledWith(PK.a);
    unsubs.forEach((u) => u());
  });

  it("still reads each distinct author once", () => {
    getProfileMock.mockClear();
    profileCache.subscribe(PK.a, () => {});
    profileCache.subscribe(PK.b, () => {});
    profileCache.subscribe(PK.a, () => {}); // duplicate — coalesced
    expect(getProfileMock).toHaveBeenCalledTimes(2); // a, b
  });
});

describe("profileCache — more profiles than one REQ may ask for", () => {
  const pks = Array.from({ length: 1_100 }, (_, i) => i.toString(16).padStart(64, "0"));
  const authorsOf = (call: number) => subscribeMock.mock.calls[call][0].filters[0].authors as string[];
  const eose = async (call: number) => {
    const opts = subscribeMock.mock.calls[call][0];
    for (const url of opts.relayUrls) opts.onEOSE("sub_test", url);
    await wait(0); // the profiles that came before it are checked first
  };
  beforeEach(() => {
    // Every relay asked is connected, so a batch ends when all have answered.
    (relayManager.getAllConnections as unknown as Mock).mockReturnValue({ get: () => ({ getStatus: () => "connected" }) });
  });
  afterEach(() => {
    (relayManager.getAllConnections as unknown as Mock).mockReturnValue(new Map());
  });
  const askAll = async () => {
    const stops = pks.map((pk) => profileCache.subscribe(pk, () => {}));
    await vi.waitFor(() => expect(subscribeMock).toHaveBeenCalled(), { timeout: 5_000 });
    return () => stops.forEach((stop) => stop());
  };

  it("asks for 500 at a time, one REQ after the other, and for everyone in the end", async () => {
    const stop = await askAll();
    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(authorsOf(0)).toHaveLength(500);
    await eose(0);
    expect(subscribeMock).toHaveBeenCalledTimes(2);
    await eose(1);
    expect(subscribeMock).toHaveBeenCalledTimes(3);
    expect(authorsOf(2)).toHaveLength(100);
    await eose(2);
    expect(subscribeMock).toHaveBeenCalledTimes(3);
    expect(new Set([0, 1, 2].flatMap(authorsOf)).size).toBe(1_100);
    stop();
  });

  it("skips a later profile that arrived meanwhile, and asks nothing more after a logout", async () => {
    const stop = await askAll();
    const later = pks.find((pk) => !authorsOf(0).includes(pk))!;
    profileCache.handleProfileEvent(kind0(later, 10, "early"));
    await eose(0);
    expect(authorsOf(1)).not.toContain(later);
    profileCache.clear();
    await eose(1);
    expect(subscribeMock).toHaveBeenCalledTimes(2);
    stop();
  });
});

describe("profileCache — a profile from a relay counts only with its author's signature", () => {
  const key = generateSecretKey();
  const author = getPublicKey(key);
  const closeMock = relayManager.closeSubscription as unknown as Mock;
  const profile = (name: string, created_at: number): NostrEvent => ({
    ...finalizeEvent({ kind: 0, created_at, tags: [], content: JSON.stringify({ name }) }, key),
  });
  let lookups = 0;
  /** What the relays of this lookup do. It has an id of its own: lookups that
   *  earlier tests left open can run out in the middle of this one. */
  const asked = async () => {
    const subId = `lookup_${++lookups}`;
    subscribeMock.mockReturnValueOnce(subId);
    const stop = profileCache.subscribe(author, () => {});
    await vi.waitFor(() => expect(subscribeMock).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    const opts = subscribeMock.mock.calls[0][0];
    return {
      stop,
      relays: opts.relayUrls as string[],
      sends: (event: unknown, relay: string) => opts.onEvent(event, relay),
      isDone: (relay: string) => opts.onEOSE(subId, relay),
      timesClosed: () => closeMock.mock.calls.filter(([id]) => id === subId).length,
    };
  };
  beforeEach(() => {
    closeMock.mockClear();
    (verifyBridge.verify as unknown as Mock).mockClear();
    (relayManager.getAllConnections as unknown as Mock).mockReturnValue({ get: () => ({ getStatus: () => "connected" }) });
  });
  afterEach(() => {
    (relayManager.getAllConnections as unknown as Mock).mockReturnValue(new Map());
  });

  it("leaves a made-up profile out, however new it claims to be, and goes on looking", async () => {
    const lookup = await asked();
    lookup.sends({ ...profile("made up", 900), sig: "0".repeat(128) }, lookup.relays[0]);
    lookup.sends({ ...profile("real", 100), content: JSON.stringify({ name: "changed" }) }, lookup.relays[0]);
    lookup.sends({ kind: 0, pubkey: author }, lookup.relays[0]);
    await wait(0);
    expect(profileCache.getCached(author)).toBeNull();
    expect(lookup.timesClosed()).toBe(0);

    lookup.sends(profile("real", 100), lookup.relays[1]);
    await wait(0);
    expect(profileCache.getCached(author)?.name).toBe("real");
    expect(lookup.timesClosed()).toBe(1);
    lookup.stop();
  });

  it("takes the right copy after a spoilt one of the same event, and checks one event once", async () => {
    const lookup = await asked();
    const real = profile("real", 100);
    lookup.sends({ ...real, sig: "0".repeat(128) }, lookup.relays[0]);
    lookup.sends(real, lookup.relays[1]);
    lookup.sends(real, lookup.relays[2]);
    await wait(0);
    expect(profileCache.getCached(author)?.name).toBe("real");
    expect(verifyBridge.verify).toHaveBeenCalledTimes(2);
    lookup.stop();
  });

  it("waits for the check when every relay is done", async () => {
    const lookup = await asked();
    let checked = (_valid: boolean) => {};
    (verifyBridge.verify as unknown as Mock).mockReturnValueOnce(new Promise<boolean>((done) => { checked = done; }));
    lookup.sends(profile("real", 100), lookup.relays[0]);
    for (const relay of lookup.relays) lookup.isDone(relay);
    await wait(0);
    expect(lookup.timesClosed()).toBe(0);
    checked(true);
    await wait(0);
    expect(profileCache.getCached(author)?.name).toBe("real");
    expect(lookup.timesClosed()).toBe(1);
    lookup.stop();
  });

  it("does not take a profile whose check failed to run", async () => {
    const lookup = await asked();
    (verifyBridge.verify as unknown as Mock).mockRejectedValueOnce(new Error("Verification timeout"));
    lookup.sends(profile("real", 100), lookup.relays[0]);
    for (const relay of lookup.relays) lookup.isDone(relay);
    await wait(0);
    expect(profileCache.getCached(author)).toBeNull();
    expect(lookup.timesClosed()).toBe(1);
    lookup.stop();
  });
});
