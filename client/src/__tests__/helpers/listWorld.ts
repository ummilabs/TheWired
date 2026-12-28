import { vi } from "vitest";
import { setActivePubkey } from "@/lib/db/userStateStore";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "@/lib/nostr/constants";
import { relayManager } from "@/lib/nostr/relayManager";
import { store } from "@/store";
import { login, relayListAnswered, setRelayList } from "@/store/slices/identitySlice";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { pass, person, relayWorld, type Person } from "./relayWorld";

/**
 * Somebody who is signed in and changes one of their own lists, for the tests of
 * the follow, mute and pin writers. The app's relay manager, signing queue and
 * storage are real. The relays (`relayWorld`) and the signer are made up.
 *
 * The test file mocks `@/store` and `loginFlow`, whose `getSigner` answers with
 * the signer in `held`.
 */

export interface TestSigner {
  signEvent(event: UnsignedEvent): Promise<NostrEvent>;
}

export type ListWorld = ReturnType<typeof listWorld>;

export function listWorld(held: { signer: TestSigner | null }) {
  vi.useFakeTimers({ now: new Date("2027-01-01T12:00:00Z") });
  const world = relayWorld();
  const me = person();
  /** What signers were asked to sign. */
  const asked: UnsignedEvent[] = [];

  /** Their relay list names these, or they have none. That it is the newest one
   *  is certain: how the app finds that out is in relayListSearch.test.ts. */
  function useRelays(...urls: string[]): void {
    for (const url of [...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS]) store.dispatch(relayListAnswered(url));
    store.dispatch(setRelayList({ entries: urls.map((url) => ({ url, mode: "read+write" as const })), createdAt: 100 }));
    for (const url of home()) relayManager.connect(url);
  }

  /** Where their lists live. */
  function home(): string[] {
    const own = store.getState().identity.relayList.map((relay) => relay.url);
    return own.length > 0 ? [APP_RELAY, ...own] : BOOTSTRAP_RELAYS;
  }

  function signIn(who: Person, ...ownRelays: string[]): void {
    setActivePubkey(who.pubkey);
    store.dispatch({ type: "store/RESET_ALL" });
    store.dispatch(login({ pubkey: who.pubkey, signerType: "nip07" }));
    held.signer = {
      signEvent: async (event) => {
        asked.push(event);
        return who.sign(event);
      },
    };
    useRelays(...ownRelays);
  }

  /** The first two steps of leaving an account, in the app's order. */
  function leave(): void {
    held.signer = null;
    relayManager.disconnectAll();
  }

  signIn(me);

  return {
    ...world,
    me,
    asked,
    signIn,
    useRelays,
    leave,

    /** Their relays have `list`, or only the ones named. */
    hold(list: NostrEvent, ...urls: string[]): void {
      for (const url of urls.length > 0 ? urls : home()) world.relay(url).hold(list);
    },

    /** Their relays take nothing, or take things again. */
    refuse(reason: string | null = "blocked: no"): void {
      for (const url of home()) world.relay(url).refuses = reason;
    },

    /** This relay cannot be reached any more. */
    lose(url: string): void {
      const relay = world.relay(url);
      relay.mood = "down";
      relay.cut();
    },

    /** A signer that asks: each request waits here for its yes or no. */
    askingSigner(): ((yes: boolean) => void)[] {
      const requests: ((yes: boolean) => void)[] = [];
      held.signer = {
        signEvent: (event) => {
          asked.push(event);
          return new Promise((sign, refuse) => {
            requests.push((yes) => (yes ? sign(me.sign(event)) : refuse(new Error("User rejected"))));
          });
        },
      };
      return requests;
    },

    /** `happens` while the signer is asked. */
    whileSigning(happens: () => void): void {
      held.signer = {
        signEvent: async (event) => {
          asked.push(event);
          happens();
          return me.sign(event);
        },
      };
    },

    async end(): Promise<void> {
      leave();
      await pass(60_000); // what still runs notices that the account is gone
      world.close();
      vi.useRealTimers();
    },
  };
}

/** Let time go by until `work` is over. */
export async function settled<T>(work: Promise<T>): Promise<T> {
  let isOver = false;
  const over = () => void (isOver = true);
  work.then(over, over);
  for (let ms = 0; !isOver; ms += 50) {
    if (ms > 120_000) throw new Error("still running after two minutes");
    await pass(50);
  }
  return work;
}
