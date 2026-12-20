import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";

// A NIP-46 signer whose answers the test releases by hand.
const h = vi.hoisted(() => ({
  pending: new Map<number, (ev: NostrEvent) => void>(),
  autoKinds: new Set<number>(),
}));

vi.mock("@/lib/nostr/loginFlow", () => {
  return {
    getSignerTimeoutMs: () => 5_000,
    getSigner: () => ({
      getPublicKey: async () => "a".repeat(64),
      signEvent: (unsigned: UnsignedEvent) => {
        const signed = { ...unsigned, id: `id-${unsigned.kind}`, sig: "sig" } as NostrEvent;
        if (h.autoKinds.has(unsigned.kind)) return Promise.resolve(signed);
        return new Promise<NostrEvent>((resolve) => h.pending.set(unsigned.kind, () => resolve(signed)));
      },
    }),
  };
});
vi.mock("@/lib/nostr/publishOutbox", () => ({ publishOutbox: { record: vi.fn() } }));

import { store } from "@/store";
import { login, logout } from "@/store/slices/identitySlice";
import { signWithAccount } from "@/lib/nostr/publish";

const PK = "a".repeat(64);
/** bunkerApproval.ts BUNKER_APPROVAL_HINT_MS (a literal so this file also runs against older code). */
const BUNKER_APPROVAL_HINT_MS = 1_500;
const unsigned = (kind: number): UnsignedEvent => ({ pubkey: PK, created_at: 1, kind, tags: [], content: "" });

function notificationTitles(): string[] {
  const s = store.getState().notifications as unknown as { notifications?: Array<{ title: string }> };
  return (s.notifications ?? []).map((n) => n.title);
}

describe("signing with a NIP-46 bunker that asks per request", () => {
  beforeEach(() => {
    h.pending.clear();
    h.autoKinds = new Set([22242, 1]);
    store.dispatch(login({ pubkey: PK, signerType: "nip46" }));
  });
  afterEach(() => {
    for (const release of h.pending.values()) release({} as NostrEvent);
    store.dispatch(logout());
    vi.useRealTimers();
  });

  it("keeps background signing moving while a profile update waits for approval", async () => {
    let profileDone = false;
    const profile = signWithAccount(unsigned(0)).then(() => {
      profileDone = true;
    });
    // Relay auth and a note go through while the bunker is still asking about kind 0.
    await expect(signWithAccount(unsigned(22242))).resolves.toMatchObject({ kind: 22242 });
    await expect(signWithAccount(unsigned(1))).resolves.toMatchObject({ kind: 1 });
    expect(profileDone).toBe(false);

    h.pending.get(0)!({} as NostrEvent);
    await profile;
    expect(profileDone).toBe(true);
  });

  it("tells the user to look at their signer when the approval doesn't come right away", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const follow = signWithAccount(unsigned(3));
    expect(notificationTitles()).not.toContain("Approve in your signer");
    vi.advanceTimersByTime(BUNKER_APPROVAL_HINT_MS);
    expect(notificationTitles()).toContain("Approve in your signer");
    h.pending.get(3)!({} as NostrEvent);
    await follow;
  });

  it("stays quiet when the bunker answers at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.autoKinds.add(10002);
    const before = notificationTitles().length;
    await signWithAccount(unsigned(10002));
    vi.advanceTimersByTime(BUNKER_APPROVAL_HINT_MS * 2);
    expect(notificationTitles().length).toBe(before);
  });
});
