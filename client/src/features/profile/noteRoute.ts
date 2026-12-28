import * as nip19 from "nostr-tools/nip19";
import { decodeEntityRef } from "@/lib/content/platformLinks";
import { isSafeRelayUrl } from "@/lib/security/ssrfGuard";

export type NoteRouteTarget =
  | { type: "note"; id: string; relays: string[] }
  | { type: "redirect"; path: string };

/** Relay hints taken from a link: untrusted, so only safe ones, and few. */
const MAX_ROUTE_HINTS = 3;

function safeHints(relays: string[] | undefined): string[] {
  return (relays ?? []).filter((url) => isSafeRelayUrl(url)).slice(0, MAX_ROUTE_HINTS);
}

/**
 * What `/note/:noteId` shows. The param is whatever a shared link carried: a
 * hex id, `note1…` or `nevent1…` (its relay hints help find the note). An
 * article `naddr` belongs to the reader. Anything else is null: not found.
 */
export function resolveNoteRoute(param: string): NoteRouteTarget | null {
  const ref = decodeEntityRef(param);
  if (ref?.type === "event") return { type: "note", id: ref.id, relays: safeHints(ref.relays) };
  if (ref?.type === "address" && ref.kind === 30023) {
    // Re-encoded so the reader only ever sees hints that are safe to dial.
    const { kind, pubkey, identifier } = ref;
    return { type: "redirect", path: `/article/${nip19.naddrEncode({ kind, pubkey, identifier, relays: safeHints(ref.relays) })}` };
  }
  return null;
}
