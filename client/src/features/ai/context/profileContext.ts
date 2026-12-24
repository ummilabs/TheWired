/**
 * The "Ask AI" snapshot of a person. Not in `aiContext.ts`, which is in the
 * startup bundle: what is known about NIP-05 addresses is not.
 */
import { store } from "@/store";
import { knownNip05Handle } from "@/lib/nip05State";
import { profileCache } from "@/lib/nostr/profileCache";
import type { NostrEvent } from "@/types/nostr";
import type { AIContext } from "@/types/ai";
import { clamp, displayName, makeContext, mutedPubkeys, previewSnippet, renderEventLine } from "./aiContext";

/** A profile: metadata plus a sample of the author's recent notes. */
export function buildProfileContext(pubkey: string): AIContext {
  const state = store.getState();
  const profile = profileCache.getCached(pubkey);
  const address = knownNip05Handle(pubkey, profile?.nip05);
  const muted = mutedPubkeys();
  const noteIds = (state.events.notesByAuthor[pubkey] ?? []).slice(0, 12);
  const notes = noteIds
    .map((id) => state.events.entities[id])
    .filter((e): e is NostrEvent => !!e && !muted.has(e.pubkey))
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 12);

  const meta = [
    `Name: ${displayName(pubkey)}`,
    address ? `NIP-05 (${address.confirmed ? "confirmed by its domain" : "unverified claim"}): ${address.address}` : "",
    profile?.about ? `Bio: ${clamp(profile.about.replace(/\s+/g, " "), 500)}` : "",
  ];
  return makeContext({
    kind: "profile",
    label: `Profile · ${displayName(pubkey)}`,
    preview: previewSnippet(profile?.about || `@${pubkey.slice(0, 12)}`),
    parts: [
      "Profile metadata:",
      ...meta,
      notes.length ? `\nRecent notes (${notes.length}):` : "",
      ...notes.map(renderEventLine),
    ],
    refs: { pubkeys: [pubkey], eventIds: notes.map((n) => n.id) },
    defaultInstruction: "Give me a quick read on who this account is and what they post about.",
  });
}
