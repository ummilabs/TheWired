import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UnsignedEvent } from "@/types/nostr";

const mockPublishExisting = vi.fn();
vi.mock("@/lib/nostr/publish", () => ({
  signWithAccount: async (unsigned: UnsignedEvent) => ({ ...unsigned, id: "signed", sig: "" }),
  publishExisting: (...a: unknown[]) => mockPublishExisting(...a),
}));

import { relayManager } from "@/lib/nostr/relayManager";
import { publishToHost } from "../publishToHost";

const HOST = "wss://host.example";
const MIRROR = "wss://mirror.example";
const space = { hostRelay: HOST, relayUrls: [HOST, MIRROR] };
const order: UnsignedEvent = { pubkey: "a".repeat(64), created_at: 1, kind: 9001, tags: [["h", "g"]], content: "" };

/** What the host relay says to the event; null for no answer. */
function hostSays(answer: { success: boolean; message: string } | null) {
  return vi
    .spyOn(relayManager, "publishWithConfirmation")
    .mockResolvedValue(answer ? [{ relayUrl: HOST, ...answer }] : []);
}

beforeEach(() => {
  vi.restoreAllMocks();
  mockPublishExisting.mockReset();
  vi.spyOn(relayManager, "connect").mockImplementation(() => undefined as never);
  vi.spyOn(relayManager, "signIn").mockImplementation(() => {});
});

describe("publishToHost", () => {
  it("asks the host relay, and gives the mirrors their copy after its yes", async () => {
    const asked = hostSays({ success: true, message: "" });
    const signed = await publishToHost(order, space);
    expect(relayManager.signIn).toHaveBeenCalledWith(HOST); // a sign-in declined before is asked again
    expect(asked).toHaveBeenCalledWith(signed, [HOST]);
    expect(mockPublishExisting).toHaveBeenCalledWith(signed, [MIRROR]);
  });

  it("takes `duplicate:` for a yes: the relay has it already", async () => {
    hostSays({ success: false, message: "duplicate: already have this event" });
    await expect(publishToHost(order, { hostRelay: HOST })).resolves.toMatchObject({ id: "signed" });
    expect(mockPublishExisting).not.toHaveBeenCalled();
  });

  it.each([
    [{ success: false, message: "not authorized" }, "You don't have permission to do that here."],
    [{ success: false, message: "restricted: not authorized" }, "You don't have permission to do that here."],
    [
      { success: false, message: "invalid: this member was changed after this event was signed" },
      "The space's relay refused: this member was changed after this event was signed",
    ],
    [{ success: false, message: "" }, "The space's relay refused: it gave no reason"],
    [{ success: false, message: undefined as never }, "The space's relay refused: it gave no reason"],
    [null, "The space's relay didn't answer. Try again."],
  ])("throws on %j and keeps it from the mirrors", async (answer, text) => {
    hostSays(answer);
    await expect(publishToHost(order, space)).rejects.toThrow(text);
    expect(mockPublishExisting).not.toHaveBeenCalled();
  });
});
