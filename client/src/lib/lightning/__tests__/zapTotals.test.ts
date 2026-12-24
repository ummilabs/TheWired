/** Zap numbers, from a relay's event to the store. Real signatures, a made-up provider. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "@/types/nostr";

const lnurl = vi.hoisted(() => ({ resolveZapEndpoint: vi.fn() }));
vi.mock("@/lib/lightning/lnurl", () => lnurl);
const verify = vi.hoisted(() => ({ fails: false }));
vi.mock("@/lib/nostr/verifyWorkerBridge", async () => {
  const { verifyEventSync } = await import("@/lib/nostr/verifyEvent");
  return {
    verifyBridge: {
      verify: async (event: NostrEvent) => {
        if (verify.fails && event.kind === 9734) throw new Error("Verification timeout");
        return verifyEventSync(event);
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
const profile = (who: Author, content: object) =>
  profileCache.handleProfileEvent(signed(who.sk, 0, [], JSON.stringify(content)));
const count = (who: Author) => selectZapCount(store.getState(), who.note.id);
const provider = (sk: Uint8Array) => ({ allowsNostr: true, nostrPubkey: getPublicKey(sk) });

let ada: Author;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  store.dispatch(resetAll());
  resetEventPipelineCaches();
  profileCache.clear();
  forgetProviderKeys();
  verify.fails = false;
  lnurl.resolveZapEndpoint.mockReset().mockResolvedValue(provider(PROVIDER_SK));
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
