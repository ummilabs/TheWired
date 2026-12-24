/** Which events `signAndPublish` also brings to the people they name. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({ sendToInboxes: vi.fn(), publish: vi.fn(() => 1) }));
vi.mock("@/lib/nostr/inboxRelays", () => ({ sendToInboxes: h.sendToInboxes }));
vi.mock("@/lib/nostr/loginFlow", () => ({
  getSignerTimeoutMs: () => 5_000,
  getSigner: () => ({ signEvent: async (u: UnsignedEvent) => ({ ...u, id: "signed", sig: "" }) as NostrEvent }),
}));
vi.mock("@/lib/nostr/publishOutbox", () => ({ publishOutbox: { record: vi.fn() } }));
vi.mock("@/lib/nostr/eventPipeline", () => ({ processIncomingEvent: vi.fn(async () => {}) }));
vi.mock("@/lib/db/eventStore", () => ({ putEvent: vi.fn(async () => {}) }));

import { relayManager } from "@/lib/nostr/relayManager";
import { signAndPublish } from "@/lib/nostr/publish";

vi.spyOn(relayManager, "publish").mockImplementation(h.publish);
vi.spyOn(relayManager, "connect").mockImplementation(() => undefined as never);

const ME = "a".repeat(64);
const ADA = "b".repeat(64);
const event = (kind: number, tags: string[][]): UnsignedEvent => ({ pubkey: ME, created_at: 1, kind, tags, content: "" });

/** The tags it was brought along, or null. */
async function brought(...args: Parameters<typeof signAndPublish>): Promise<unknown> {
  await signAndPublish(...args);
  await new Promise((resolve) => setTimeout(resolve, 0)); // the chunk is loaded on the side
  return h.sendToInboxes.mock.calls[0]?.[1] ?? null;
}

beforeEach(() => {
  h.sendToInboxes.mockReset().mockResolvedValue(undefined);
  // The first dynamic import takes a moment: have it loaded.
  return import("@/lib/nostr/inboxRelays");
});

describe("signAndPublish", () => {
  it.each([
    ["a reply", 1, [["e", "x", "", "root"], ["p", ADA]]],
    ["a repost", 6, [["e", "x"], ["p", ADA]]],
  ])("brings %s to the person it names", async (_what, kind, tags) => {
    expect(await brought(event(kind, tags))).toEqual(tags);
    expect(h.sendToInboxes.mock.calls[0][0]).toMatchObject({ id: "signed", kind });
  });

  it.each([
    ["a note that names nobody", 1, [["t", "music"]]],
    ["a follow list", 3, [["p", ADA]]],
    ["a reaction", 7, [["e", "x"], ["p", ADA]]],
    ["a note in a space", 1, [["h", "space"], ["p", ADA]]],
    ["a private track", 1, [["visibility", "private"], ["p", ADA]]],
  ])("does not bring %s", async (_what, kind, tags) => {
    expect(await brought(event(kind, tags))).toBeNull();
  });

  it("does not bring what is meant for named relays", async () => {
    expect(await brought(event(1, [["p", ADA]]), ["wss://host.example"])).toBeNull();
  });

  it("brings a deletion where the deleted note was brought, and only there", async () => {
    const deletion = event(5, [["e", "x"], ["k", "1"]]);
    expect(await brought(deletion)).toBeNull();
    expect(await brought(deletion, undefined, { notify: [["h", "space"], ["p", ADA]] })).toBeNull();
    expect(await brought(deletion, undefined, { notify: [["p", ADA]] })).toEqual([["p", ADA]]);
  });

  it("neither waits for it nor fails with it", async () => {
    h.sendToInboxes.mockReturnValue(new Promise(() => {}));
    await expect(signAndPublish(event(1, [["p", ADA]]))).resolves.toMatchObject({ id: "signed" });
    h.sendToInboxes.mockRejectedValue(new Error("no network"));
    await expect(signAndPublish(event(1, [["p", ADA]]))).resolves.toMatchObject({ id: "signed" });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
