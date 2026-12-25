/** Zap numbers, from a relay's event to the store. Real signatures, a made-up provider. */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "@/types/nostr";

const lnurl = vi.hoisted(() => ({ resolveZapEndpoint: vi.fn() }));
vi.mock("@/lib/lightning/lnurl", () => lnurl);
const verify = vi.hoisted(() => ({ fails: false, takesMs: 0, passes: new Set<string>() }));
vi.mock("@/lib/nostr/verifyWorkerBridge", async () => {
  const { verifyEventSync } = await import("@/lib/nostr/verifyEvent");
  return {
    verifyBridge: {
      verify: async (event: NostrEvent) => {
        if (verify.fails && event.kind === 9734) throw new Error("Verification timeout");
        if (verify.takesMs && event.kind === 9734) await new Promise((r) => setTimeout(r, verify.takesMs));
        return verify.passes.has(event.id) || verifyEventSync(event);
      },
      drainPending: vi.fn(),
    },
  };
});

import { store, resetAll } from "@/store";
import { login, setProfile } from "@/store/slices/identitySlice";
import { selectZapCount, selectZapMap, selectZapMsat } from "@/store/slices/zapsSlice";
import { processIncomingEvent, resetEventPipelineCaches } from "@/lib/nostr/eventPipeline";
import { profileCache } from "@/lib/nostr/profileCache";
import { relayManager } from "@/lib/nostr/relayManager";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { forgetProviderKeys } from "../verifiedZap";

const WS = "wss://relay.example";
const NOW = 1_800_000_000;
// 10 micro-BTC = 1000 sats.
const BOLT11 = "lnbc10u1p3unwfusp5t9r3yymhpfqculx78u027lxspgxcr2n2987";

const PROVIDER_SK = generateSecretKey();
const ZAPPER_SK = generateSecretKey();
const FORGER_SK = generateSecretKey();

let counter = 0;
function signed(sk: Uint8Array, kind: number, tags: string[][], content = ""): NostrEvent {
  return finalizeEvent({ kind, tags, content, created_at: NOW - 60 + counter++ % 60 }, sk) as unknown as NostrEvent;
}

interface Author {
  sk: Uint8Array;
  pubkey: string;
  note: NostrEvent;
}
function author(): Author {
  const sk = generateSecretKey();
  return { sk, pubkey: getPublicKey(sk), note: signed(sk, 1, [], `note ${counter}`) };
}

function receipt(to: Author, opts: { signer?: Uint8Array; request?: NostrEvent; p?: string } = {}): NostrEvent {
  const p = opts.p ?? to.pubkey;
  const request = opts.request ?? signed(ZAPPER_SK, 9734, [["p", p], ["e", to.note.id], ["amount", "1000000"]], "gm");
  return signed(opts.signer ?? PROVIDER_SK, 9735, [
    ["p", p], ["e", to.note.id], ["bolt11", BOLT11], ["description", JSON.stringify(request)], ["n", String(counter)],
  ]);
}

async function pass(ms = 0): Promise<void> {
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(ms);
}
const deliver = async (...events: NostrEvent[]) => {
  for (const event of events) await processIncomingEvent(event, WS);
  await pass();
};
/** A profile as it is saved on this device. */
const profile = (who: Author, content: object) =>
  profileCache.handleProfileEvent(signed(who.sk, 0, [], JSON.stringify(content)));
/** A newer one, at the relays. */
const publish = (who: Author, content: object, over: Partial<NostrEvent> = {}) =>
  relays.profiles.set(who.pubkey, {
    ...finalizeEvent({ kind: 0, tags: [], content: JSON.stringify(content), created_at: NOW }, who.sk),
    ...over,
  });
const count = (who: Author) => selectZapCount(store.getState(), who.note.id);
const provider = (sk: Uint8Array) => ({ allowsNostr: true, nostrPubkey: getPublicKey(sk) });
/** Every address is of the true provider, except for this one. */
const except = (address: string, answer: () => unknown) =>
  lnurl.resolveZapEndpoint.mockImplementation(async ({ lud16 }: { lud16: string }) =>
    lud16 === address ? answer() : provider(PROVIDER_SK));
const offline = () => {
  throw new Error("offline");
};

/** The relays, when they are asked for profiles. */
const relays = {
  profiles: new Map<string, NostrEvent>(),
  silent: false,
  /** For whom they were asked, by request. */
  asked: [] as string[][],
  /** Requests that nobody has closed yet, and the most there were at a time. */
  open: 0,
  most: 0,
};

let ada: Author;
/** Requests for the receipts of a note, which the app makes by itself. */
let askAgain: MockInstance<typeof subscriptionManager.subscribeOnce>;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  store.dispatch(resetAll());
  resetEventPipelineCaches();
  profileCache.clear();
  forgetProviderKeys();
  verify.fails = false;
  verify.takesMs = 0;
  lnurl.resolveZapEndpoint.mockReset().mockResolvedValue(provider(PROVIDER_SK));
  askAgain = vi.spyOn(subscriptionManager, "subscribeOnce").mockResolvedValue({} as never);
  Object.assign(relays, { profiles: new Map(), silent: false, asked: [], open: 0, most: 0 });
  vi.spyOn(relayManager, "subscribe").mockImplementation(({ filters, relayUrls = [], onEvent, onEOSE }) => {
    const authors = filters[0].authors ?? [];
    const id = `profiles ${relays.asked.push(authors)}`;
    relays.most = Math.max(relays.most, ++relays.open);
    if (!relays.silent) {
      setTimeout(() => {
        for (const event of relays.profiles.values()) if (authors.includes(event.pubkey)) onEvent(event, WS);
        for (const url of relayUrls) onEOSE?.(id, url);
      }, 200);
    }
    return id;
  });
  vi.spyOn(relayManager, "closeSubscription").mockImplementation(() => void relays.open--);
  vi.spyOn(relayManager, "isConnected").mockImplementation((url) => url !== "wss://gone.example" && url.startsWith("wss:"));
  ada = author();
  profile(ada, { name: "ada", lud16: "ada@wallet.example" });
});

afterEach(async () => {
  // Whatever a test left waiting is given up.
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a true receipt", () => {
  it("counts, with who zapped and what they said", async () => {
    await deliver(ada.note, receipt(ada));
    await pass(1_000);
    expect(Object.values(selectZapMap(store.getState(), ada.note.id)!)).toEqual([
      { msat: 1_000_000, zapper: getPublicKey(ZAPPER_SK), comment: "gm", createdAt: expect.any(Number) },
    ]);
    expect(lnurl.resolveZapEndpoint).toHaveBeenCalledWith({ lud16: "ada@wallet.example" });
  });

  it("counts once, however many relays send it", async () => {
    const zap = receipt(ada);
    await deliver(ada.note, zap);
    await processIncomingEvent(zap, "wss://other.example");
    await pass(1_000);
    expect(selectZapMsat(store.getState(), ada.note.id)).toBe(1_000_000);
  });

  it("counts when it came before the note", async () => {
    await deliver(receipt(ada));
    await pass(500);
    expect(count(ada)).toBe(0);
    await deliver(ada.note);
    await pass(2_000);
    expect(count(ada)).toBe(1);
  });

  it("counts when it came before the author's profile", async () => {
    const bo = author();
    await deliver(bo.note, receipt(bo));
    await pass(500);
    expect(count(bo)).toBe(0);
    expect(lnurl.resolveZapEndpoint).not.toHaveBeenCalled();
    profile(bo, { lud06: "LNURL1BO" });
    await pass(2_000);
    expect(count(bo)).toBe(1);
    expect(lnurl.resolveZapEndpoint).toHaveBeenCalledWith({ lnurl: "LNURL1BO" });
  });
});

describe("a receipt that is not true", () => {
  const forged: [string, (to: Author) => NostrEvent][] = [
    ["signed by anybody", (to) => receipt(to, { signer: FORGER_SK })],
    ["signed by the author", (to) => receipt(to, { signer: to.sk })],
    ["signed by the zapper", (to) => receipt(to, { signer: ZAPPER_SK })],
    ["for somebody else, with the note's id", (to) => receipt(to, { p: getPublicKey(FORGER_SK) })],
    [
      "with a request the named zapper did not sign",
      (to) => {
        const tags = [["p", to.pubkey], ["e", to.note.id]];
        return receipt(to, { request: { ...signed(FORGER_SK, 9734, tags), pubkey: getPublicKey(ZAPPER_SK) } });
      },
    ],
    [
      "with a request that was changed after it was signed",
      (to) => {
        const tags = [["p", to.pubkey], ["e", to.note.id]];
        return receipt(to, { request: { ...signed(ZAPPER_SK, 9734, tags, "gm"), content: "you owe me" } });
      },
    ],
  ];

  it.each(forged)("never counts: %s", async (_name, make) => {
    await deliver(ada.note, make(ada));
    await pass(20 * 60_000);
    expect(store.getState().zaps.byTarget).toEqual({});
  });

  it("does not spoil the true ones beside it", async () => {
    await deliver(ada.note, ...forged.map(([, make]) => make(ada)), receipt(ada), receipt(ada));
    await pass(1_000);
    expect(count(ada)).toBe(2);
  });

  it("never counts for an author without a Lightning address, and asks nobody", async () => {
    const bo = author();
    profile(bo, { name: "bo" });
    await deliver(bo.note, receipt(bo));
    await pass(20 * 60_000);
    expect(count(bo)).toBe(0);
    expect(lnurl.resolveZapEndpoint).not.toHaveBeenCalled();
  });

  it("never counts where the provider does no Nostr zaps", async () => {
    lnurl.resolveZapEndpoint.mockResolvedValue({ allowsNostr: false, nostrPubkey: undefined });
    await deliver(ada.note, receipt(ada));
    await pass(20 * 60_000);
    expect(count(ada)).toBe(0);
  });
});

describe("while the provider's key is not known", () => {
  it("shows nothing, then the number", async () => {
    let answer = (_: unknown) => {};
    lnurl.resolveZapEndpoint.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await deliver(ada.note, receipt(ada));
    await pass(10_000);
    expect(count(ada)).toBe(0);
    answer(provider(PROVIDER_SK));
    await pass();
    expect(count(ada)).toBe(1);
  });

  it("asks a provider that is down again, a few times and not at once", async () => {
    lnurl.resolveZapEndpoint.mockRejectedValue(new Error("offline"));
    await deliver(ada.note, receipt(ada));
    await pass(30_000);
    expect(lnurl.resolveZapEndpoint).toHaveBeenCalledTimes(1);
    lnurl.resolveZapEndpoint.mockResolvedValue(provider(PROVIDER_SK));
    await pass(60_000);
    expect(lnurl.resolveZapEndpoint).toHaveBeenCalledTimes(2);
    expect(count(ada)).toBe(1);
  });

  it("gives up in the end, and judges the receipt when it is delivered again", async () => {
    lnurl.resolveZapEndpoint.mockRejectedValue(new Error("offline"));
    const zap = receipt(ada);
    await deliver(ada.note, zap);
    await pass(20 * 60_000);
    const asked = lnurl.resolveZapEndpoint.mock.calls.length;
    expect(asked).toBeLessThanOrEqual(6);
    await pass(60 * 60_000);
    expect(lnurl.resolveZapEndpoint).toHaveBeenCalledTimes(asked);

    lnurl.resolveZapEndpoint.mockResolvedValue(provider(PROVIDER_SK));
    await deliver(zap);
    await pass(1_000);
    expect(count(ada)).toBe(1);
  });

  it("looks again when the signature check did not answer", async () => {
    verify.fails = true;
    await deliver(ada.note, receipt(ada));
    await pass(500);
    expect(count(ada)).toBe(0);
    verify.fails = false;
    await pass(2_000);
    expect(count(ada)).toBe(1);
  });
});

describe("a note that is buried in made-up receipts", () => {
  /** Receipts for a note, as many as anybody can publish. They pass as signed (signing
   *  thousands takes too long here), and none is true. */
  const bury = (to: Author, howMany: number): NostrEvent[] => {
    const one = receipt(to, { signer: FORGER_SK });
    return Array.from({ length: howMany }, () => {
      const id = (++counter).toString(16).padStart(64, "f");
      verify.passes.add(id);
      return { ...one, id };
    });
  };
  /** A provider that cannot be reached, for one address. */
  const silence = (address: string) => except(address, offline);

  it("takes nothing away from the zaps on other notes", async () => {
    const mallory = author();
    profile(mallory, { lud16: "mallory@down.example" });
    silence("mallory@down.example");
    await deliver(mallory.note, ada.note, ...bury(mallory, 2_100));
    await deliver(receipt(ada));
    await pass(1_000);
    expect(count(ada)).toBe(1);
  });

  it("gets the receipts that found no room when they can be decided, from where they came", async () => {
    silence("ada@wallet.example");
    await deliver(ada.note, ...bury(ada, 300));
    await pass(500);
    const late = [receipt(ada), receipt(ada)];
    await deliver(...late);
    await processIncomingEvent(late[1], "wss://other.example");
    await pass(30_000);
    expect(askAgain).not.toHaveBeenCalled(); // nobody could decide them now either

    lnurl.resolveZapEndpoint.mockResolvedValue(provider(PROVIDER_SK));
    await pass(60_000);
    expect(count(ada)).toBe(0);
    expect(askAgain).toHaveBeenCalledTimes(1);
    // By the provider's key: a relay returns the newest 500, which may all be made up.
    expect(askAgain).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [{ kinds: [9735], "#e": [ada.note.id], authors: [getPublicKey(PROVIDER_SK)] }],
        relayUrls: [WS, "wss://other.example"],
      }),
    );
    await deliver(...late); // the relay's answer
    await pass(1_000);
    expect(count(ada)).toBe(2);
    await pass(20 * 60_000);
    expect(askAgain).toHaveBeenCalledTimes(1);
  });

  it("keeps no more of those that come all at once, and gets the rest in the same way", async () => {
    silence("ada@wallet.example");
    const last = receipt(ada);
    await deliver(ada.note, ...bury(ada, 300), last);
    await pass(10_000);
    lnurl.resolveZapEndpoint.mockResolvedValue(provider(PROVIDER_SK));
    await pass(60_000);
    expect(count(ada)).toBe(0);
    expect(askAgain).toHaveBeenCalledTimes(1);
    await deliver(last);
    await pass(1_000);
    expect(count(ada)).toBe(1);
  });

  it("is downloaded once when they can be decided, however many there are", async () => {
    await deliver(ada.note, ...bury(ada, 1));
    await pass(10_000); // the relays' copy of her profile has been read
    verify.takesMs = 1_000;
    await deliver(...bury(ada, 700), receipt(ada));
    await pass(500);
    await deliver(...bury(ada, 700), receipt(ada)); // while the first true one is checked
    await pass(5_000);
    expect(count(ada)).toBe(2);
    expect(askAgain).not.toHaveBeenCalled();
  });

  it("is not asked for when her provider signs no receipts: none can be true", async () => {
    silence("ada@wallet.example");
    await deliver(ada.note, ...bury(ada, 301));
    await pass(10_000);
    lnurl.resolveZapEndpoint.mockResolvedValue({ allowsNostr: false, nostrPubkey: undefined });
    await pass(20 * 60_000);
    expect(askAgain).not.toHaveBeenCalled();
  });

  it("is not forgotten over receipts for notes that nobody has", async () => {
    silence("ada@wallet.example");
    await deliver(ada.note, receipt(ada));
    await pass(20 * 60_000);
    const forNobody = bury(ada, 600).map((r) => ({
      ...r,
      tags: r.tags.map((t) => (t[0] === "e" ? ["e", r.id] : t)),
    }));
    await deliver(...forNobody);
    await pass(60_000);
    lnurl.resolveZapEndpoint.mockResolvedValue(provider(PROVIDER_SK));
    await deliver(receipt(ada));
    await pass(1_000);
    expect(askAgain).toHaveBeenCalledTimes(1);
  });

  it("is asked for only at relays that are there", async () => {
    silence("ada@wallet.example");
    await deliver(ada.note, receipt(ada));
    await processIncomingEvent(receipt(ada), "wss://gone.example");
    await processIncomingEvent(receipt(ada), "embedded"); // came inside a repost
    await pass(20 * 60_000);
    lnurl.resolveZapEndpoint.mockResolvedValue(provider(PROVIDER_SK));
    await deliver(receipt(ada));
    await pass(1_000);
    expect(askAgain).toHaveBeenCalledTimes(1);
    expect(askAgain).toHaveBeenCalledWith(expect.objectContaining({ relayUrls: [WS] }));
  });

  it("asks nobody when none of them is", async () => {
    silence("ada@wallet.example");
    await deliver(ada.note);
    await processIncomingEvent(receipt(ada), "embedded");
    await pass(20 * 60_000);
    lnurl.resolveZapEndpoint.mockResolvedValue(provider(PROVIDER_SK));
    await processIncomingEvent(receipt(ada), "embedded");
    await pass(1_000);
    expect(count(ada)).toBe(1);
    expect(askAgain).not.toHaveBeenCalled();
  });

  it("gets the ones that were given up on as soon as a later one can be decided", async () => {
    silence("ada@wallet.example");
    const early = receipt(ada);
    await deliver(ada.note, early);
    await pass(20 * 60_000);
    lnurl.resolveZapEndpoint.mockResolvedValue(provider(PROVIDER_SK));
    await deliver(receipt(ada));
    await pass(1_000);
    expect(askAgain).toHaveBeenCalledTimes(1);
    await deliver(early);
    await pass(1_000);
    expect(count(ada)).toBe(2);
  });
});

describe("a receipt that another provider signed than the saved profile names", () => {
  let bo: Author;
  beforeEach(() => {
    bo = author();
    profile(bo, { lud16: "bo@old.example" });
    except("bo@old.example", () => provider(FORGER_SK));
  });

  it("counts when the relays' copy of the profile names that one", async () => {
    publish(bo, { lud16: "bo@wallet.example" });
    await deliver(bo.note, receipt(bo));
    await pass(500);
    expect(count(bo)).toBe(0);
    await pass(10_000);
    expect(count(bo)).toBe(1);
  });

  it("counts then also when the one they left is gone", async () => {
    except("bo@old.example", offline);
    publish(bo, { lud16: "bo@wallet.example" });
    await deliver(bo.note, receipt(bo));
    await pass(10_000);
    expect(count(bo)).toBe(1);
  });

  it("is false when the relays have nothing newer, and they are asked once", async () => {
    await deliver(bo.note, receipt(bo));
    await pass(20 * 60_000);
    await deliver(receipt(bo), receipt({ ...bo, note: signed(bo.sk, 1, [], "another note") }));
    await pass(20 * 60_000);
    expect(count(bo)).toBe(0);
    expect(relays.asked).toEqual([[bo.pubkey]]);
  });

  it("stays open while no relay answers", async () => {
    publish(bo, { lud16: "bo@wallet.example" });
    relays.silent = true;
    await deliver(bo.note, receipt(bo));
    await pass(30_000);
    expect(count(bo)).toBe(0);
    relays.silent = false;
    await pass(200_000);
    expect(count(bo)).toBe(1);
  });

  it("does not count on the word of a relay that made the profile up", async () => {
    // Bo's true provider is the old one. The relay names the other one, for receipts it can sign.
    publish(bo, { lud16: "bo@wallet.example" }, { sig: "0".repeat(128) });
    await deliver(bo.note, receipt(bo));
    await pass(20 * 60_000);
    expect(count(bo)).toBe(0);
  });

  it("costs one request at a time, for everybody who is wanted by then", async () => {
    // Bo's zapped note under 130 other names. It passes as signed: signing takes too long here.
    const name = () => (++counter).toString(16).padStart(64, "f");
    const saved = signed(bo.sk, 0, [], JSON.stringify({ lud16: "bo@old.example" }));
    const zap = receipt(bo);
    const others = Array.from({ length: 130 }, (): NostrEvent[] => {
      const [pubkey, note, id] = [name(), name(), name()];
      verify.passes.add(note).add(id);
      profileCache.handleProfileEvent({ ...saved, pubkey });
      const events = JSON.stringify([bo.note, { ...zap, id }]);
      return JSON.parse(events.replaceAll(bo.pubkey, pubkey).replaceAll(bo.note.id, note));
    });
    relays.silent = true; // each takes as long as it can
    await deliver(...others.flat());
    await pass(15_000);
    expect(relays.most).toBe(1);
    expect(relays.asked.map((authors) => authors.length).slice(0, 2)).toEqual([100, 30]);
  });

  it("does not have the relays asked for a profile that is on its way anyway", async () => {
    const dan = author();
    await deliver(dan.note, receipt(dan));
    await pass(20 * 60_000);
    expect(relays.asked).toEqual([]);
  });
});

describe("asking providers", () => {
  it("one request per address, whatever comes in", async () => {
    const second = signed(ada.sk, 1, [], "another note");
    const zaps = Array.from({ length: 20 }, () => receipt(ada));
    const more = Array.from({ length: 20 }, () => receipt({ ...ada, note: second }));
    await deliver(ada.note, second, ...zaps, ...more);
    await pass(1_000);
    expect(count(ada)).toBe(20);
    expect(selectZapCount(store.getState(), second.id)).toBe(20);
    expect(lnurl.resolveZapEndpoint).toHaveBeenCalledTimes(1);
  });

  it("again after six hours, not before", async () => {
    await deliver(ada.note, receipt(ada));
    await pass(5 * 60 * 60_000);
    await deliver(receipt(ada));
    await pass(1_000);
    expect(lnurl.resolveZapEndpoint).toHaveBeenCalledTimes(1);
    await pass(2 * 60 * 60_000);
    await deliver(receipt(ada));
    await pass(1_000);
    expect(lnurl.resolveZapEndpoint).toHaveBeenCalledTimes(2);
    expect(count(ada)).toBe(3);
  });

  it("a key counts for the address it was announced for, not for the whole provider", async () => {
    const mallory = author();
    profile(mallory, { lud16: "mallory@wallet.example" });
    lnurl.resolveZapEndpoint.mockImplementation(async ({ lud16 }: { lud16: string }) =>
      provider(lud16.startsWith("mallory") ? FORGER_SK : PROVIDER_SK));
    await deliver(mallory.note, ada.note, receipt(mallory, { signer: FORGER_SK }), receipt(ada, { signer: FORGER_SK }));
    await pass(1_000);
    expect(count(mallory)).toBe(1);
    expect(count(ada)).toBe(0);
  });

  it("only for the author of the note, never for whom a receipt names", async () => {
    const victim = author();
    profile(victim, { lud16: "victim@elsewhere.example" });
    await deliver(ada.note, receipt(ada, { p: victim.pubkey }));
    await pass(20 * 60_000);
    expect(lnurl.resolveZapEndpoint).not.toHaveBeenCalled();
  });

  it("nobody, for a note that is not there", async () => {
    await deliver(receipt(ada));
    await pass(20 * 60_000);
    expect(lnurl.resolveZapEndpoint).not.toHaveBeenCalled();
  });

  it("a few at a time", async () => {
    let open = 0;
    let most = 0;
    lnurl.resolveZapEndpoint.mockImplementation(async () => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 200));
      open--;
      return provider(PROVIDER_SK);
    });
    const authors = Array.from({ length: 12 }, author);
    authors.forEach((a, i) => profile(a, { lud16: `a${i}@wallet.example` }));
    await deliver(...authors.map((a) => a.note), ...authors.map((a) => receipt(a)));
    await pass(5_000);
    expect(authors.map(count)).toEqual(authors.map(() => 1));
    expect(most).toBe(4);
  });
});

describe("my own notes", () => {
  it("do not wait for the providers of strangers", async () => {
    store.dispatch(login({ pubkey: ada.pubkey, signerType: "tauri_keystore" }));
    store.dispatch(setProfile({ profile: { lud16: "ada@wallet.example" }, createdAt: NOW }));
    lnurl.resolveZapEndpoint.mockImplementation(({ lud16 }: { lud16: string }) =>
      lud16 === "ada@wallet.example" ? Promise.resolve(provider(PROVIDER_SK)) : new Promise(() => {}));
    const strangers = Array.from({ length: 6 }, author);
    strangers.forEach((s, i) => profile(s, { lud16: `s${i}@slow.example` }));
    // One of them names my address, and gets in line for it before I do.
    profile(strangers[5], { lud16: "ada@wallet.example" });
    await deliver(...strangers.map((s) => s.note), ...strangers.map((s) => receipt(s)));
    await pass(1_000);
    await deliver(ada.note, receipt(ada));
    await pass(1_000);
    expect(count(ada)).toBe(1);
  });

  it("wait for the relays' copy of my profile when the saved one names another provider", async () => {
    store.dispatch(login({ pubkey: ada.pubkey, signerType: "tauri_keystore" }));
    profileCache.clear();
    profile(ada, { lud16: "ada@old.example" });
    lnurl.resolveZapEndpoint.mockImplementation(async ({ lud16 }: { lud16: string }) =>
      provider(lud16 === "ada@old.example" ? FORGER_SK : PROVIDER_SK));
    await deliver(ada.note, receipt(ada));
    await pass(500);
    expect(count(ada)).toBe(0);
    store.dispatch(setProfile({ profile: { lud16: "ada@wallet.example" }, createdAt: NOW }));
    await pass(2_000);
    expect(count(ada)).toBe(1);
  });
});

describe("the code", () => {
  const sources = import.meta.glob<string>("/src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true });
  const users = (name: string) =>
    Object.keys(sources)
      .filter((file) => !file.includes("__tests__") && new RegExp(`\\b${name}\\b`).test(sources[file]))
      .sort();

  it("fills the numbers in one place, behind the check", () => {
    expect(users("addZaps")).toEqual(["/src/lib/lightning/zapTotals.ts", "/src/store/slices/zapsSlice.ts"]);
  });

  it("takes no receipt at its word outside the check", () => {
    expect(users("readZapReceipt")).toEqual(["/src/lib/lightning/verifiedZap.ts", "/src/lib/lightning/zapReceipt.ts"]);
  });
});
