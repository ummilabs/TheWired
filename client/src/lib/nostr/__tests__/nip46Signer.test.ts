import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Stub WebSocket so the relay-reachability pre-flight in connect() resolves "open"
// for the fake relay URLs used here.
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

import { Nip46Signer } from "../nip46Signer";

const noop = () => {};

describe("Nip46Signer.connect", () => {
  beforeEach(() => {
    mocks.fromBunker.mockReset();
    mocks.parseBunkerInput.mockReset();
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects non-bunker URIs without a network call", async () => {
    await expect(
      Nip46Signer.connect("nostr+walletconnect://x", new Uint8Array(32), {
        onAuthUrl: noop,
      }),
    ).rejects.toThrow(/bunker:\/\//);
    expect(mocks.parseBunkerInput).not.toHaveBeenCalled();
  });

  it("rejects a bunker URI that has no relays", async () => {
    mocks.parseBunkerInput.mockResolvedValue({
      pubkey: "remote",
      relays: [],
      secret: null,
    });
    await expect(
      Nip46Signer.connect("bunker://remote", new Uint8Array(32), {
        onAuthUrl: noop,
      }),
    ).rejects.toThrow(/no relays/);
  });

  it("connects, learns the user pubkey, and maps a signed event", async () => {
    mocks.parseBunkerInput.mockResolvedValue({
      pubkey: "remotesigner",
      relays: ["wss://relay"],
      secret: null,
    });
    const fakeBunker = {
      sendRequest: vi.fn().mockResolvedValue("ack"),
      getPublicKey: vi.fn().mockResolvedValue("userpubkey"),
      signEvent: vi.fn().mockResolvedValue({
        id: "id1",
        pubkey: "userpubkey",
        created_at: 1,
        kind: 1,
        tags: [],
        content: "hi",
        sig: "sig1",
      }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mocks.fromBunker.mockReturnValue(fakeBunker);

    const signer = await Nip46Signer.connect(
      "bunker://remotesigner?relay=wss://relay",
      new Uint8Array(32),
      { onAuthUrl: noop },
    );

    expect(await signer.getPublicKey()).toBe("userpubkey");
    const ev = await signer.signEvent({
      pubkey: "userpubkey",
      created_at: 1,
      kind: 1,
      tags: [],
      content: "hi",
    });
    expect(ev.id).toBe("id1");
    expect(ev.sig).toBe("sig1");
    expect(ev.pubkey).toBe("userpubkey");
  });

  // Compiles against the old signer too: there `connect` asked for bare
  // `sign_event` plus the profile/follow/deletion/list kinds and NIP-04, and
  // nostr-tools gave every request 30 s, so a per-request approval timed out.
  it("asks the bunker for the background kinds only, and waits long enough for an approval", async () => {
    mocks.parseBunkerInput.mockResolvedValue({
      pubkey: "remotesigner",
      relays: ["wss://relay"],
      secret: "s3cret",
    });
    const sendRequest = vi.fn().mockResolvedValue("ack");
    mocks.fromBunker.mockReturnValue({
      sendRequest,
      getPublicKey: vi.fn().mockResolvedValue("userpubkey"),
      close: vi.fn().mockResolvedValue(undefined),
    });

    await Nip46Signer.connect("bunker://remotesigner?relay=wss://relay&secret=s3cret", new Uint8Array(32), {
      onAuthUrl: noop,
    });

    const [method, params] = sendRequest.mock.calls[0];
    expect(method).toBe("connect");
    expect(params.slice(0, 2)).toEqual(["remotesigner", "s3cret"]);
    const perms = String(params[2]).split(",");
    expect(perms).not.toContain("sign_event");
    for (const kind of [0, 3, 5, 10000, 10002, 10050]) {
      expect(perms).not.toContain(`sign_event:${kind}`);
    }
    for (const kind of [22242, 27235, 24242, 7, 9]) {
      expect(perms).toContain(`sign_event:${kind}`);
    }
    expect(perms).toContain("nip44_decrypt");
    expect(perms.some((p) => p.startsWith("nip04"))).toBe(false);

    // nostr-tools' own per-request timeout (30 s by default) must not cut off
    // a bunker that is waiting for the user, nor the auth_url flow.
    const params3 = mocks.fromBunker.mock.calls[0][2] as { onauth: unknown; timeout?: number; authTimeout?: number };
    expect(params3.onauth).toBe(noop);
    expect(params3.timeout ?? 30_000).toBeGreaterThanOrEqual(120_000);
    expect(params3.authTimeout ?? 300_000).toBeGreaterThanOrEqual(120_000);
  });

  // relayManager decides by the name whether to ask the person again. The
  // library's real errors are checked in relayDeclinedSignIn.test.ts.
  it("names a failure that is not the bunker's no", async () => {
    mocks.parseBunkerInput.mockResolvedValue({ pubkey: "remotesigner", relays: ["wss://relay"], secret: null });
    const signEvent = vi.fn();
    mocks.fromBunker.mockReturnValue({
      sendRequest: vi.fn().mockResolvedValue("ack"),
      getPublicKey: vi.fn().mockResolvedValue("userpubkey"),
      signEvent,
      close: vi.fn().mockResolvedValue(undefined),
    });
    const signer = await Nip46Signer.connect("bunker://remotesigner?relay=wss://relay", new Uint8Array(32), {
      onAuthUrl: noop,
    });
    const nameOf = (failure: unknown) => {
      signEvent.mockRejectedValueOnce(failure);
      return signer.signEvent({ pubkey: "userpubkey", created_at: 1, kind: 1, tags: [], content: "" }).then(
        () => "signed",
        (err: unknown) => (err === failure ? (err as Error).name : "another error"),
      );
    };
    expect(await nameOf(new Error('nostr-tools/nip46: timeout after 5ms waiting for "sign_event"'))).toBe("SignerSilent");
    expect(await nameOf(new Error("nostr-tools/nip46: signer was closed"))).toBe("SignerUnreachable");
    expect(await nameOf("timeout")).toBeUndefined(); // the bunker's own words are its answer
  });

  it("rejects when the bunker signs with a mismatched pubkey", async () => {
    mocks.parseBunkerInput.mockResolvedValue({
      pubkey: "remote",
      relays: ["wss://relay"],
      secret: null,
    });
    const fakeBunker = {
      sendRequest: vi.fn().mockResolvedValue("ack"),
      getPublicKey: vi.fn().mockResolvedValue("userpubkey"),
      signEvent: vi.fn().mockResolvedValue({
        id: "id1",
        pubkey: "ATTACKER",
        created_at: 1,
        kind: 1,
        tags: [],
        content: "",
        sig: "s",
      }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mocks.fromBunker.mockReturnValue(fakeBunker);

    const signer = await Nip46Signer.connect(
      "bunker://remote?relay=wss://relay",
      new Uint8Array(32),
      { onAuthUrl: noop },
    );
    await expect(
      signer.signEvent({
        pubkey: "userpubkey",
        created_at: 1,
        kind: 1,
        tags: [],
        content: "",
      }),
    ).rejects.toThrow(/unexpected key/);
  });

  it("aborts when the bunker's known pubkey doesn't match the expected one", async () => {
    mocks.parseBunkerInput.mockResolvedValue({
      pubkey: "remote",
      relays: ["wss://relay"],
      secret: null,
    });
    mocks.fromBunker.mockReturnValue({
      sendRequest: vi.fn().mockResolvedValue("ack"),
      getPublicKey: vi.fn().mockResolvedValue("actualpubkey"),
      close: vi.fn().mockResolvedValue(undefined),
    });
    await expect(
      Nip46Signer.connect("bunker://remote?relay=wss://relay", new Uint8Array(32), {
        onAuthUrl: noop,
        knownUserPubkey: "expectedpubkey",
      }),
    ).rejects.toThrow(/different account/);
  });

  it("fails fast with a named-relay error when the bunker relay is unreachable", async () => {
    class DeadWebSocket {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string) {
        setTimeout(() => this.onerror?.(), 0);
      }
      close() {}
    }
    vi.stubGlobal("WebSocket", DeadWebSocket);
    mocks.parseBunkerInput.mockResolvedValue({
      pubkey: "remote",
      relays: ["wss://offchain.pub"],
      secret: null,
    });
    await expect(
      Nip46Signer.connect(
        "bunker://remote?relay=wss://offchain.pub",
        new Uint8Array(32),
        { onAuthUrl: noop },
      ),
    ).rejects.toThrow(/Couldn't reach.*offchain\.pub/);
    // Should short-circuit before constructing the bunker.
    expect(mocks.fromBunker).not.toHaveBeenCalled();
  });
});
