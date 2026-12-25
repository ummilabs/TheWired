/**
 * A signer that never answers: a remote one that is away, an extension whose
 * question nobody sees. A key that waits for the signer counts as handed out
 * (channelKeys.ts), so every step has to end by itself, or that person would never
 * be handed our key again. The whole way as it runs: session, key manager, sender,
 * sealing and signing queue. Only the signer and the relay are stand-ins.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { getPublicKey } from "nostr-tools/pure";
import type { UnsignedEvent } from "@/types/nostr";

type Step = "encrypt" | "sign";

const h = vi.hoisted(() => ({
  signer: null as unknown,
  silentAt: null as "encrypt" | "sign" | null,
  asked: [] as ("encrypt" | "sign")[],
  publish: vi.fn((..._a: unknown[]) => ({ accepted: Promise.resolve("wss://app.test") })),
  invoke: vi.fn(async (_command: string): Promise<unknown> => undefined),
}));
vi.mock("@/lib/nostr/loginFlow", () => ({ getSigner: () => h.signer }));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: { connect: vi.fn(), isConnected: () => true, publishTracked: (...a: unknown[]) => h.publish(...a) },
}));
vi.mock("@/lib/nostr/dmRelayList", () => ({ APP_RELAY_URL: "wss://app.test" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: (command: string) => h.invoke(command) }));
vi.mock("livekit-client", () => ({ BaseKeyProvider: class {} }));
vi.mock("../e2eeWorker", () => ({ createE2EEWorker: vi.fn() }));

import { createE2EESession } from "../session";
import { ASK_EVERY_MS, RESEND_DELAY_MS } from "../channelKeys";
import type { NostrKeyProvider } from "../NostrKeyProvider";
import { NIP07Signer } from "@/lib/nostr/nip07Signer";
import { TauriSigner } from "@/lib/nostr/tauriSigner";
import { NIP46_REQUEST_TIMEOUT_MS } from "@/lib/nostr/nip46Perms";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";

const ME = getPublicKey(new Uint8Array(32).fill(1));
const PEER = getPublicKey(new Uint8Array(32).fill(2));

function answer<T>(step: Step, value: T): Promise<T> {
  h.asked.push(step);
  return h.silentAt === step ? new Promise(() => {}) : Promise.resolve(value);
}
const encrypt = () => answer("encrypt", "ciphertext");
const signature = { id: "1".repeat(64), sig: "2".repeat(128) };
const sign = (event: UnsignedEvent) => answer("sign", { ...event, ...signature });

const signers: Record<"nip07" | "tauri_keystore" | "nip46", () => unknown> = {
  nip07: () => {
    window.nostr = { getPublicKey: async () => ME, signEvent: sign, nip44: { encrypt, decrypt: vi.fn() } };
    return new NIP07Signer();
  },
  tauri_keystore: () => {
    h.invoke.mockImplementation((command) =>
      command === "keystore_nip44_encrypt" ? encrypt() : answer("sign", signature),
    );
    return new TauriSigner();
  },
  nip46: () => ({ nip44Encrypt: encrypt, signEvent: sign }),
};

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  store.dispatch(resetAll());
  h.publish.mockClear();
  h.asked.length = 0;
  h.silentAt = null;
});
afterEach(() => {
  delete window.nostr;
  vi.useRealTimers();
});

describe.each(["nip07", "tauri_keystore", "nip46"] as const)("%s", (signerType) => {
  it.each<Step>(["encrypt", "sign"])("asked to %s, it stays silent: they are handed our key again when it is back", async (step) => {
    store.dispatch(login({ pubkey: ME, signerType }));
    h.signer = signers[signerType]();
    const session = createE2EESession({ kind: "channel", roomName: "space:chan" }, ME, {
      supported: true,
      worker: { terminate: vi.fn() } as unknown as Worker,
      provider: { setSenderKey: vi.fn(async () => {}) } as unknown as NostrKeyProvider,
    });
    await session.start([PEER]);
    await pass(RESEND_DELAY_MS);
    expect(h.publish).toHaveBeenCalledTimes(2);

    // No key of theirs has come, so they are handed ours again.
    h.silentAt = step;
    await pass(ASK_EVERY_MS);
    expect(h.asked[h.asked.length - 1]).toBe(step);
    await pass(NIP46_REQUEST_TIMEOUT_MS); // no signer gets longer than that
    expect(h.publish).toHaveBeenCalledTimes(2);

    h.silentAt = null;
    await pass(ASK_EVERY_MS);
    expect(h.publish).toHaveBeenCalledTimes(3);
    session.dispose();
  });
});
