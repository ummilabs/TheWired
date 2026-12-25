import * as nip44 from "nostr-tools/nip44";
import { getPublicKey } from "nostr-tools/pure";
import type { TestSigner } from "@/__tests__/helpers/listWorld";

/**
 * The signer in the tests of the saved list, with real NIP-44. It stands apart
 * from `savedWorld`, which loads the app, so that a mock can be made of it:
 *
 *   vi.mock("@/lib/nostr/nip44", async () => (await import("./signer")).nip44Module);
 */
export const held = {
  /** What signs: `listWorld` sees to it. */
  signer: null as TestSigner | null,
  /** The key of whoever is signed in, for what only they can open. */
  secret: new Uint8Array(32) as Uint8Array,
  /** What it says no to. */
  refuses: null as "open" | "seal" | "sign" | null,
  /** Run while it is busy with that. */
  whileOpening: null as (() => void | Promise<void>) | null,
  whileSealing: null as (() => void) | null,
  /** How often it was asked to open something, and to encrypt something. */
  opened: 0,
  sealed: 0,
};

export const keyOf = (secret: Uint8Array) => nip44.getConversationKey(secret, getPublicKey(secret));

export const nip44Module = {
  nip44Decrypt: async (_from: string, cipher: string) => {
    const key = keyOf(held.secret);
    held.opened++;
    await held.whileOpening?.();
    if (held.refuses === "open") throw new Error("rejected");
    return nip44.decrypt(cipher, key);
  },
  nip44Encrypt: async (_to: string, text: string) => {
    const key = keyOf(held.secret);
    held.sealed++;
    held.whileSealing?.();
    if (held.refuses === "seal") throw new Error("rejected");
    return nip44.encrypt(text, key);
  },
};

export const loginFlowModule = {
  getSigner: () => held.signer,
  getSignerTimeoutMs: () => 600_000,
  takeRelayList: () => Promise.resolve(),
};
