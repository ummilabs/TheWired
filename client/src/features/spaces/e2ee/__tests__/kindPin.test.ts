import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SPACE_E2EE_KINDS } from "@ishtarservices/shared-types";
import { EVENT_KINDS } from "@/types/nostr";

// The two kinds of the encrypted-space contract are written down twice: in the
// shared contract (`SPACE_E2EE_KINDS`, which the codec in `@ishtarservices/core`
// uses) and in the client's own kind table (`EVENT_KINDS`, which the client's
// runtime paths use: the controller, the pipeline, the filters). Nothing ties
// the copies together, so a change to one would leave the codec and the client
// disagreeing about which events are sealed. This test is that tie.

// connect() probes the bunker's relay with a WebSocket before it asks the
// bunker for anything; resolve "open" for the fake relay used here.
class FakeWebSocket {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(_url: string) {
    setTimeout(() => this.onopen?.(), 0);
  }
  close() {}
}

const mocks = vi.hoisted(() => ({
  fromBunker: vi.fn(),
  parseBunkerInput: vi.fn(),
}));
vi.mock("nostr-tools/nip46", () => ({
  BunkerSigner: { fromBunker: mocks.fromBunker },
  parseBunkerInput: mocks.parseBunkerInput,
}));

import { Nip46Signer } from "@/lib/nostr/nip46Signer";

describe("encrypted-space kind numbers", () => {
  beforeEach(() => {
    mocks.fromBunker.mockReset();
    mocks.parseBunkerInput.mockReset();
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("the client table and the shared contract agree on both kinds", () => {
    expect(EVENT_KINDS.SPACE_SEALED_EVENT).toBe(SPACE_E2EE_KINDS.SEALED_EVENT);
    expect(EVENT_KINDS.SPACE_KEY_GRANT).toBe(SPACE_E2EE_KINDS.KEY_GRANT);
  });

  it("a bunker connect asks for both kinds up front", async () => {
    mocks.parseBunkerInput.mockResolvedValue({
      pubkey: "remotesigner",
      relays: ["wss://relay"],
      secret: null,
    });
    const fakeBunker = {
      sendRequest: vi.fn().mockResolvedValue("ack"),
      getPublicKey: vi.fn().mockResolvedValue("userpubkey"),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mocks.fromBunker.mockReturnValue(fakeBunker);

    await Nip46Signer.connect(
      "bunker://remotesigner?relay=wss://relay",
      new Uint8Array(32),
      { onAuthUrl: () => {} },
    );

    // NIP46_SIGN_KINDS is module-private, so read it where it is used: the
    // permission string sent in the "connect" request, `[pubkey, secret, perms]`.
    const connectCall = fakeBunker.sendRequest.mock.calls.find(([method]) => method === "connect");
    expect(connectCall).toBeDefined();
    const perms = String((connectCall![1] as unknown[])[2]).split(",");
    expect(perms).toContain(`sign_event:${SPACE_E2EE_KINDS.SEALED_EVENT}`);
    expect(perms).toContain(`sign_event:${SPACE_E2EE_KINDS.KEY_GRANT}`);
  });
});
