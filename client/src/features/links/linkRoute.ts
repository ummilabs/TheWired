import * as nip19 from "nostr-tools/nip19";
import { musicRefType } from "@/lib/content/musicPost";
import { parsePlatformLink } from "@/lib/content/platformLinks";
import { publicWebUrl } from "@/lib/publicLinks";

/**
 * The page that shows what a link from outside the app points at, or null when
 * the app has none for it. Two spellings, both read like a share link:
 *
 * - `nostr:<note, nevent, naddr, npub or nprofile>` (NIP-21)
 * - `thewired:<path of a share link>`, such as `thewired:invite/<code>`
 *
 * A stranger wrote the link, and a web page may have opened it without asking.
 * So it leads only to things to look at: never to the settings, the editor or
 * a conversation, and an invite opens the question whether to join.
 *
 * Its relay hints are dropped. The app would connect to the relay they name
 * and sign the login that relay asks for, and whoever wrote the link would
 * learn who opened it.
 */
export function routeForLink(link: string): string | null {
  const path = /^(?:nostr|thewired):\/*(.+)$/i.exec(link)?.[1];
  const target = path ? parsePlatformLink(publicWebUrl(`/${path}`)) : null;
  if (!target) return null;

  switch (target.type) {
    case "event":
      return target.kind === 30023 ? `/article/${target.id}` : `/note/${target.id}`;
    case "address": {
      const { kind, pubkey, identifier } = target;
      if (kind === 30023) return `/article/${nip19.naddrEncode({ kind, pubkey, identifier })}`;
      const music = musicRefType(kind);
      return music && `/music/${music}/${pubkey}/${encodeURIComponent(identifier)}`;
    }
    case "invite":
      return target.spaceId ? `/invite/${target.code}/${target.spaceId}` : `/invite/${target.code}`;
    default:
      return target.path;
  }
}
