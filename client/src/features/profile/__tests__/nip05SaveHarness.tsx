// Shared pieces for the screen-level tests of saving the profile (profile
// settings, the profile edit modal, the onboarding wizard). Each test file
// declares its own vi.mock calls (they are hoisted per file) and uses these
// helpers for state and assertions.

import { screen, fireEvent } from "@testing-library/react";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import type { ListChange } from "@/lib/nostr/ownListRelays";
import type { RootState } from "@/store";
import type { NostrEvent } from "@/types/nostr";
import type { Kind0Profile } from "@/types/profile";

export const PUBKEY = "a".repeat(64);
export const BOTH_DOMAINS = ["thewired.app", "soot.win"];

/** The version of the profile that the relays have. */
export const relays = {
  newest: null as NostrEvent | null,
  /** Why nothing can be read or saved. */
  problem: null as string | null,
  hold(profile: object | null, created_at = 1_700_000_000, tags: string[][] = []) {
    this.newest = profile && { id: "", sig: "", pubkey: PUBKEY, kind: 0, created_at, tags, content: JSON.stringify(profile) };
  },
};

/** ownListRelays over `relays`, which answer at once. What is saved goes
 *  through `signAndPublish`. */
export const ownListRelaysOver = (signAndPublish: (event: unknown) => Promise<NostrEvent>) => ({
  whileSignedIn: <T,>(_pubkey: string, work: Promise<T>) => work,
  async changeOwnList({ pubkey, kind, change, adopt }: ListChange) {
    if (relays.problem) throw new Error(relays.problem);
    const base = relays.newest;
    const next = await change(base, { missing: [], extraAnswered: true });
    if (next && (next.content !== base?.content || next.tags !== base.tags)) {
      relays.newest = await signAndPublish({ pubkey, kind, ...next, created_at: (base?.created_at ?? 1_700_000_000) + 1 });
    }
    if (relays.newest) adopt?.(relays.newest);
    return relays.newest;
  },
});

/** A signed-in account whose profile has been read from the relays. */
export function signedInState(profile: Kind0Profile | null = null): Partial<RootState> {
  relays.hold(profile);
  relays.problem = null;
  const base = createTestStore().getState();
  return {
    ...base,
    identity: {
      ...base.identity,
      pubkey: PUBKEY,
      signerType: "nip07",
      profile,
      profileChecked: true,
      profileCreatedAt: profile ? 1_700_000_000 : 0,
    },
  } as Partial<RootState>;
}

/** The input under a plain (unassociated) field label. */
export function inputUnder(label: string): HTMLInputElement {
  const el = screen.getByText(label).parentElement?.querySelector("input");
  if (!el) throw new Error(`no input under the "${label}" label`);
  return el as HTMLInputElement;
}

export function type(input: HTMLInputElement, value: string): void {
  fireEvent.change(input, { target: { value } });
}

/** The kind 0 content of the n-th event handed to signAndPublish. */
export function publishedProfile(
  signAndPublish: { mock: { calls: unknown[][] } },
  call = 0,
): Record<string, string> {
  const event = signAndPublish.mock.calls[call]?.[0] as { kind: number; content: string } | undefined;
  if (!event) throw new Error(`signAndPublish was not called ${call + 1} time(s)`);
  if (event.kind !== 0) throw new Error(`expected a kind 0, got kind ${event.kind}`);
  return JSON.parse(event.content) as Record<string, string>;
}

/** An API error as lib/api/client throws it: a message plus the server's code. */
export function apiError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}
