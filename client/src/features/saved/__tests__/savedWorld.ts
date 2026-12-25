import { act } from "@testing-library/react";
import * as nip44 from "nostr-tools/nip44";
import { vi } from "vitest";
import { listWorld } from "@/__tests__/helpers/listWorld";
import { pass, type Person } from "@/__tests__/helpers/relayWorld";
import "@/lib/nostr/ownListWriters"; // loaded up front, so no test waits for the chunk
import { store } from "@/store";
import { login, type SignerType } from "@/store/slices/identitySlice";
import type { NostrEvent } from "@/types/nostr";
import { held, keyOf } from "./signer";

/** Somebody with a relay of their own, and what is on their saved list there.
 *  The test file mocks `@/store`, `nip44` and `loginFlow` (see `signer`). */

export const OWN = "wss://own.example";

export const id = (n: number) => n.toString(16).padStart(64, "0");
export const note = (n: number) => `e:${id(n)}`;

export type SavedWorld = ReturnType<typeof savedWorld>;

export function savedWorld() {
  const w = listWorld(held);
  Object.assign(held, { refuses: null, whileOpening: null, whileSealing: null, opened: 0, sealed: 0 });

  function signIn(who: Person = w.me, signerType: SignerType = "nip07"): void {
    held.secret = who.secret;
    w.signIn(who);
    const { signEvent } = held.signer!;
    held.signer = {
      signEvent: (event) => (held.refuses === "sign" ? Promise.reject(new Error("rejected")) : signEvent(event)),
    };
    // `listWorld` signs in with an extension.
    if (signerType !== "nip07") store.dispatch(login({ pubkey: who.pubkey, signerType }));
    w.useRelays(OWN);
  }

  function signOut(): void {
    w.leave();
    store.dispatch({ type: "store/RESET_ALL" });
  }

  const seal = (text: string) => nip44.encrypt(text, keyOf(w.me.secret));
  /** The encrypted half of a list, opened. */
  const privateTags = (list: NostrEvent | undefined): string[][] =>
    list?.content ? (JSON.parse(nip44.decrypt(list.content, keyOf(w.me.secret))) as string[][]) : [];

  signIn();
  return {
    ...w,
    signIn,
    signOut,
    seal,
    privateTags,
    /** A copy of the list. `content` as given takes the place of the private tags. */
    list(hidden: string[][], o: { publicTags?: string[][]; at?: number; content?: string } = {}): NostrEvent {
      const content = o.content ?? (hidden.length > 0 ? seal(JSON.stringify(hidden)) : "");
      return w.me.sign({ kind: 10003, created_at: o.at ?? 1_000, tags: o.publicTags ?? [], content });
    },
    /** What is on the list on their own relay. */
    listed: () => w.relay(OWN).copy(10003),
  };
}

/** Let time go by until `check` no longer fails, for components. `waitFor`
 *  does not know these timers. */
export async function eventually<T>(check: () => T): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return check();
    } catch (err) {
      if (tries === 1_000) throw err;
    }
    await act(async () => {
      await vi.dynamicImportSettled();
      await pass(20);
    });
  }
}
