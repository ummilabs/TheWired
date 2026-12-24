import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NostrEvent } from "@/types/nostr";
import { relayManager } from "@/lib/nostr/relayManager";
import { createGroup, relayServesGroup } from "../relayGroupCheck";

// A group exists only if its relay took it, and an encrypted space must exist
// under exactly its committed id (docs/E2EE_SPACES.md §5.4).

const RELAY = "wss://groups.example";
const RELAY_KEY = "f".repeat(64);
const ID = "e2e1-" + "ab".repeat(16);

type Sub = { onEvent: (e: NostrEvent) => void; onEOSE: () => void };
let sub: Sub | null = null;

function metadata(over: Partial<NostrEvent> = {}): NostrEvent {
  return { id: "1".repeat(64), pubkey: RELAY_KEY, created_at: 1, kind: 39000, tags: [["d", ID]], content: "", sig: "0".repeat(128), ...over };
}

beforeEach(() => {
  sub = null;
  vi.spyOn(relayManager, "connect").mockImplementation(() => undefined as never);
  vi.spyOn(relayManager, "subscribe").mockImplementation(((opts: Sub) => {
    sub = opts;
    return "s1";
  }) as never);
  vi.spyOn(relayManager, "closeSubscription").mockImplementation(() => undefined as never);
});
afterEach(() => vi.restoreAllMocks());

describe("asking a relay to create a group", () => {
  const event = metadata({ kind: 9007 });
  const answer = (success: boolean, message = "") => [{ relayUrl: RELAY, success, message }];
  const publish = () => vi.spyOn(relayManager, "publishWithConfirmation");

  it("tells a relay that took it from one that refused and one that is silent", async () => {
    publish().mockResolvedValueOnce(answer(true)).mockResolvedValueOnce(answer(false, "invalid: group id")).mockResolvedValueOnce([]);
    expect(await createGroup(event, RELAY)).toBe("");
    expect(await createGroup(event, RELAY)).toBe("invalid: group id");
    expect(await createGroup(event, RELAY)).toBeUndefined();
  });

  describe("on a relay that wants a sign-in first", () => {
    let refused: boolean;
    let asking: object | null;
    let sent: ReturnType<typeof publish>;
    beforeEach(() => {
      vi.useFakeTimers();
      refused = false;
      asking = {};
      vi.spyOn(relayManager, "isSignInRefused").mockImplementation(() => refused);
      vi.spyOn(relayManager, "getAllConnections").mockImplementation(() => new Map([[RELAY, { asking }]]) as never);
      sent = publish().mockResolvedValue(answer(false, "auth-required: sign in first"));
    });
    afterEach(() => { vi.useRealTimers(); });

    it("sends it again until the person has signed in", async () => {
      const done = createGroup(event, RELAY);
      await vi.advanceTimersByTimeAsync(9_000);
      sent.mockResolvedValue(answer(true));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await done).toBe("");
      expect(new Set(sent.mock.calls.map(([e]) => e))).toEqual(new Set([event]));
    });

    it("stops once they have declined", async () => {
      const done = createGroup(event, RELAY);
      await vi.advanceTimersByTimeAsync(5_000);
      refused = true;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await done).toMatch(/^auth-required/);
      const before = sent.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent).toHaveBeenCalledTimes(before);
    });

    it("waits for the person even if the relay says nothing until they have answered", async () => {
      sent.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([]), 10_000)));
      const approved = createGroup(event, RELAY);
      await vi.advanceTimersByTimeAsync(11_000);
      asking = null;
      sent.mockResolvedValue(answer(true));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await approved).toBe("");

      asking = {};
      sent.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([]), 10_000)));
      const declined = createGroup(event, RELAY);
      await vi.advanceTimersByTimeAsync(11_000);
      asking = null;
      refused = true;
      await vi.advanceTimersByTimeAsync(12_000);
      expect(await declined).toMatch(/^auth-required/);
    });

    it("stops when nobody waits any more, and after a minute", async () => {
      let closed = false;
      const first = createGroup(event, RELAY, () => closed);
      await vi.advanceTimersByTimeAsync(5_000);
      closed = true;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await first).toMatch(/^auth-required/);

      const second = createGroup(event, RELAY);
      await vi.advanceTimersByTimeAsync(62_000);
      expect(await second).toMatch(/^auth-required/);
      expect(sent.mock.calls.length).toBeLessThan(40);
    });
  });
});

describe("does the relay serve the group under our id?", () => {
  it("yes, once its own metadata for the id arrives", async () => {
    const pending = relayServesGroup(RELAY, ID, RELAY_KEY, 1_000);
    sub!.onEOSE(); // an empty first answer is not final
    sub!.onEvent(metadata());
    expect(await pending).toBe(true);
  });

  it("no, when it doesn't within the wait (a relay that assigned its own id)", async () => {
    const pending = relayServesGroup(RELAY, ID, RELAY_KEY, 30);
    sub!.onEOSE();
    expect(await pending).toBe(false);
  });

  it("ignores metadata from anyone but the relay, or for another group", async () => {
    const pending = relayServesGroup(RELAY, ID, RELAY_KEY, 30);
    sub!.onEvent(metadata({ pubkey: "e".repeat(64) }));
    sub!.onEvent(metadata({ tags: [["d", "a-relay-chosen-id"]] }));
    expect(await pending).toBe(false);
  });
});
