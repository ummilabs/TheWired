import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const login = vi.hoisted(() => ({ signer: null as unknown }));

// Isolate zap.ts from its heavy / side-effecting imports.
vi.mock("../../nostr/loginFlow", () => ({
  getSigner: () => login.signer,
  getSignerTimeoutMs: () => 12_000,
}));
vi.mock("../../nostr/relayManager", () => ({
  relayManager: {
    subscribe: vi.fn(() => "sub"),
    closeSubscription: vi.fn(),
    getWriteRelays: () => [],
  },
}));
// Resolve recipient relays immediately (no timeout wait).
vi.mock("../../nostr/nip65", () => ({
  fetchRelayList: (_pk: string, cb: (entries: unknown[]) => void) => { cb([]); return "sub"; },
}));

import { makeZapRequest } from "nostr-tools/nip57";
import type { Event } from "nostr-tools/pure";
import { signingQueue } from "../../nostr/signingQueue";
import { buildAndSignZapRequest, prepareZap } from "../zap";
import type { NostrEvent } from "../../../types/nostr";

describe("buildAndSignZapRequest (anonymous)", () => {
  it("builds a signed kind:9734 with amount/p/relays/lnurl tags", async () => {
    const ev = await buildAndSignZapRequest({
      recipientPubkey: "b".repeat(64),
      amountMsat: 21_000,
      relays: ["wss://r1.example"],
      comment: "gm",
      lnurlBech32: "LNURL1ABC",
      anonymous: true,
    });
    expect(ev.kind).toBe(9734);
    expect(ev.content).toBe("gm");
    expect(ev.sig).toBeTruthy();
    expect(ev.id).toBeTruthy();

    const tag = (n: string) => ev.tags.find((t) => t[0] === n);
    expect(tag("amount")?.[1]).toBe("21000"); // millisats, stringified
    expect(tag("p")?.[1]).toBe("b".repeat(64));
    expect(tag("lnurl")?.[1]).toBe("LNURL1ABC");
    expect(tag("relays")).toContain("wss://r1.example");
  });

  it("adds e/k tags when zapping a specific event", async () => {
    const target: NostrEvent = {
      id: "f".repeat(64),
      pubkey: "b".repeat(64),
      created_at: 1,
      kind: 1,
      tags: [],
      content: "zap me",
      sig: "s",
    };
    const ev = await buildAndSignZapRequest({
      recipientPubkey: target.pubkey,
      amountMsat: 1000,
      relays: ["wss://r"],
      event: target,
      lnurlBech32: "LNURL1ABC",
      anonymous: true,
    });
    expect(ev.tags.find((t) => t[0] === "e")?.[1]).toBe(target.id);
    expect(ev.tags.find((t) => t[0] === "k")?.[1]).toBe("1");
  });

  it.each([
    ["a note", 1, []],
    ["an article", 30023, [["d", "my-article"], ["title", "Mine"]]],
    ["a list there is one of", 10003, [["d", "ignored"]]],
  ])("asks for the same as nostr-tools for %s", async (_name, kind, tags) => {
    const event: NostrEvent = {
      id: "f".repeat(64),
      pubkey: "b".repeat(64),
      created_at: 1,
      kind,
      tags,
      content: "zap me",
      sig: "s",
    };
    const relays = ["wss://r1.example", "wss://r2.example"];
    const ev = await buildAndSignZapRequest({
      recipientPubkey: event.pubkey,
      amountMsat: 21_000,
      relays,
      comment: "gm",
      event,
      lnurlBech32: "LNURL1ABC",
      anonymous: true,
    });
    const theirs = makeZapRequest({ event: event as unknown as Event, amount: 21_000, relays, comment: "gm" });
    expect(ev).toMatchObject({ kind: theirs.kind, content: theirs.content });
    expect([...ev.tags].sort()).toEqual([...theirs.tags, ["lnurl", "LNURL1ABC"]].sort());
  });
});

// 10 micro-BTC = 1000 sats.
const INVOICE = "lnbc10u1p3unwfusp5t9r3yymhpfqculx78u027lxspgxcr2n2987";

describe("prepareZap: whose zap it is", () => {
  const ALICE = "a".repeat(64);
  const CAROL = "c".repeat(64);
  /** The key a signer uses is the one that is active when it is asked. */
  let active: string;
  const signEvent = vi.fn(async (event: object) => ({ ...event, id: "1".repeat(64), sig: "s" }));
  let asked: URL[];

  const zap = (account?: string) =>
    prepareZap({ account, recipientPubkey: "b".repeat(64), amountSats: 1000, lud16: "bo@wallet.example", comment: "for Bo" });

  beforeEach(() => {
    active = ALICE;
    asked = [];
    signEvent.mockClear();
    login.signer = { getPublicKey: async () => active, signEvent };
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(new URL(url));
      return Response.json(
        url.includes(".well-known")
          ? { tag: "payRequest", callback: "https://wallet.example/cb", allowsNostr: true, nostrPubkey: "5".repeat(64) }
          : { pr: INVOICE },
      );
    });
  });
  afterEach(() => {
    login.signer = null;
    vi.unstubAllGlobals();
  });

  it("is signed by the account that sends it", async () => {
    await zap(ALICE);
    expect(JSON.parse(asked[1].searchParams.get("nostr")!)).toMatchObject({ pubkey: ALICE, content: "for Bo" });
  });

  it.each([
    ["another account is active", CAROL],
    ["nobody said whose it is", undefined],
  ])("is not signed when %s", async (_name, account) => {
    await expect(zap(account)).rejects.toThrow("The account changed. Nothing was paid.");
    expect(signEvent).not.toHaveBeenCalled();
    expect(asked).toHaveLength(1);
  });

  it("is not signed by an account that was switched to while it waited for its turn", async () => {
    let next = () => {};
    const before = signingQueue.enqueue(() => new Promise<void>((resolve) => (next = resolve)), 12_000);
    const zapping = zap(ALICE);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve));
    active = CAROL;
    next();
    await before;
    await expect(zapping).rejects.toThrow("The account changed");
    expect(signEvent).not.toHaveBeenCalled();
  });

  it("goes nowhere when the signer used another key", async () => {
    signEvent.mockImplementationOnce(async (event) => ({ ...event, pubkey: CAROL, id: "1".repeat(64), sig: "s" }));
    await expect(zap(ALICE)).rejects.toThrow("The account changed");
    expect(asked).toHaveLength(1);
  });
});

describe("prepareZap: comments", () => {
  let asked: URL[];

  /** A provider at wallet.example, answering what it is given. */
  function provider(params: { allowsNostr?: boolean; commentAllowed?: number }): void {
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(new URL(url));
      const body = url.includes(".well-known")
        ? { tag: "payRequest", callback: "https://wallet.example/cb", nostrPubkey: "5".repeat(64), ...params }
        : { pr: INVOICE };
      return new Response(JSON.stringify(body));
    });
  }
  const prepare = (comment?: string) =>
    prepareZap({ recipientPubkey: "b".repeat(64), amountSats: 1000, lud16: "bo@wallet.example", comment, anonymous: true });

  beforeEach(() => {
    asked = [];
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("refuses a comment the provider would refuse, before anything is signed or asked for", async () => {
    provider({ allowsNostr: true, commentAllowed: 10 });
    await expect(prepare("eleven char")).rejects.toThrow("up to 10 characters");
    expect(asked).toHaveLength(1);
    await expect(prepare("ten chars!")).resolves.toMatchObject({ bolt11: INVOICE });
  });

  it("says so when an address takes no comments", async () => {
    provider({ allowsNostr: false });
    await expect(prepare("hello")).rejects.toThrow("doesn't take comments");
    expect(asked).toHaveLength(1);
    await expect(prepare()).resolves.toMatchObject({ bolt11: INVOICE });
  });

  it("puts the whole comment in the signed request of a zap", async () => {
    provider({ allowsNostr: true });
    const comment = "gm ".repeat(100);
    await prepare(comment);
    const request = JSON.parse(asked[1].searchParams.get("nostr")!);
    expect(request).toMatchObject({ kind: 9734, content: comment });
    expect(asked[1].searchParams.has("comment")).toBe(false);
  });

  it("sends it as a plain comment to an address that takes no zaps", async () => {
    provider({ allowsNostr: false, commentAllowed: 100 });
    await prepare("thanks & see you");
    expect(asked[1].searchParams.get("comment")).toBe("thanks & see you");
    expect(asked[1].searchParams.has("nostr")).toBe(false);
  });
});
