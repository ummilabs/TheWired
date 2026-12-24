// Shared pieces for the screen-level NIP-05 save tests (profile settings, the
// profile edit modal, the onboarding wizard). Each test file declares its own
// vi.mock calls (they are hoisted per file) and uses these helpers for state
// and assertions.

import { screen, fireEvent } from "@testing-library/react";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import type { RootState } from "@/store";
import type { Kind0Profile } from "@/types/profile";

export const PUBKEY = "a".repeat(64);
export const BOTH_DOMAINS = ["thewired.app", "soot.win"];

/** A signed-in account whose profile has been read from the relays. */
export function signedInState(profile: Kind0Profile | null = null): Partial<RootState> {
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
