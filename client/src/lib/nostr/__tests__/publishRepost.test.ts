/** A repost has the whole original inside: it is for public notes. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({
  signEvent: vi.fn(async (u: UnsignedEvent) => ({ ...u, id: "signed", sig: "" }) as NostrEvent),
  publish: vi.fn(() => 1),
}));
vi.mock("@/lib/nostr/loginFlow", () => ({
  getSignerTimeoutMs: () => 5_000,
  getSigner: () => ({ signEvent: h.signEvent }),
}));
vi.mock("@/lib/nostr/publishOutbox", () => ({ publishOutbox: { record: vi.fn() } }));
vi.mock("@/lib/nostr/eventPipeline", () => ({ processIncomingEvent: vi.fn(async () => {}) }));
vi.mock("@/lib/nostr/inboxRelays", () => ({ sendToInboxes: vi.fn(async () => {}) }));
vi.mock("@/lib/db/eventStore", () => ({ putEvent: vi.fn(async () => {}) }));
vi.mock("@/lib/db/musicStore", () => ({ addLocalEventId: vi.fn(async () => {}) }));

import { buildRepost } from "@/lib/nostr/eventBuilder";
import { signAndPublish, signAndSaveLocally, signWithAccount } from "@/lib/nostr/publish";
import { relayManager } from "@/lib/nostr/relayManager";

vi.spyOn(relayManager, "publish").mockImplementation(h.publish);
vi.spyOn(relayManager, "connect").mockImplementation(() => undefined as never);

const ME = "a".repeat(64);
const ADA = "b".repeat(64);
const SEALED = `e2e1-${"0123456789abcdef".repeat(2)}`;

/** A repost of an event with `tags`. `own`: the repost's tags of its own. */
function repost(tags: string[][], own: string[][] = [], kind = 6): UnsignedEvent {
  const original = { id: "1".repeat(64), pubkey: ADA, created_at: 1, kind: 9, tags, content: "hi", sig: "" };
  const event = buildRepost(ME, original, JSON.stringify(original));
  return { ...event, kind, tags: [...event.tags, ...own] };
}

const refused = async (event: UnsignedEvent, targets?: string[]) => {
  await expect(signAndPublish(event, targets)).rejects.toThrow();
  expect(h.signEvent).not.toHaveBeenCalled();
  expect(h.publish).not.toHaveBeenCalled();
};

beforeEach(() => {
  h.signEvent.mockClear();
  h.publish.mockClear();
});

describe("a repost is for public notes", () => {
  it.each([6, 16])("signs one of a public note (kind %i)", async (kind) => {
    await signAndPublish(repost([["t", "music"], ["h"], ["visibility", ""]], [], kind));
    expect(h.publish).toHaveBeenCalledTimes(1);
  });

  it("signs one that only names the original", async () => {
    await signAndPublish({ ...repost([["h", "space"]]), content: "" });
    expect(h.publish).toHaveBeenCalledTimes(1);
  });

  it.each([6, 16])("not one of a message of a space (kind %i)", (kind) => refused(repost([["h", "space"]], [], kind)));
  it("whichever relay it is meant for", () => refused(repost([["h", "space"]]), ["wss://host.example"]));
  it("nor one of a private event", () => refused(repost([["visibility", "private"]])));

  it("unless it belongs where the original does", async () => {
    await signAndPublish(repost([["h", "one"], ["h", "two"]], [["h", "two"], ["h", "one"]]));
    expect(h.publish).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["one of the two spaces", [["h", "one"], ["h", "two"]], [["h", "one"]]],
    ["another space", [["h", "one"]], [["h", "two"]]],
    ["the space as a channel", [["h", "one"]], [["channel", "one"]]],
    ["the space, but not that it is private", [["h", "one"], ["visibility", "private"]], [["h", "one"]]],
  ])("naming %s is not enough", (_what, original, own) => refused(repost(original, own)));

  it("a message of an encrypted space is never in one", async () => {
    await refused(repost([["h", SEALED]]));
    await refused(repost([["h", SEALED]], [["h", SEALED]]));
  });

  it.each(["not an event", "null", "{}"])("what cannot be read is not public: %s", (content) =>
    refused({ ...repost([]), content }),
  );

  it("holds for everything that is signed, sent or not", async () => {
    await expect(signWithAccount(repost([["h", "space"]]))).rejects.toThrow("Only public notes can be reposted.");
    await expect(signAndSaveLocally(repost([["h", "space"]]))).rejects.toThrow("Only public notes can be reposted.");
    const signer = { getPublicKey: async () => ADA, signEvent: vi.fn() };
    await expect(signAndPublish(repost([["h", "space"]]), undefined, { signer } as never)).rejects.toThrow(
      "Only public notes can be reposted.",
    );
    expect(signer.signEvent).not.toHaveBeenCalled();
  });
});
