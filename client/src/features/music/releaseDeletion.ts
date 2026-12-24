import type { MusicAlbum, MusicTrack } from "@/types/music";
import type { NostrEvent } from "@/types/nostr";
import { fetchPage } from "@/features/notifications/activity/relayFetch";
import { buildDeletionEvent } from "@/lib/nostr/eventBuilder";
import { publishExisting, signAndPublish, type SignOptions } from "@/lib/nostr/publish";
import { groupByRelays } from "@/lib/nostr/releaseRelays";
import { relayManager } from "@/lib/nostr/relayManager";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import { addressOf } from "./sharedKey/members";

type Release = Pick<MusicTrack | MusicAlbum, "addressableId" | "eventId" | "pubkey">;

const COPIES_WAIT_MS = 5_000;

function deletionOf(releases: readonly Release[]) {
  return buildDeletionEvent(releases[0].pubkey, {
    eventIds: releases.map((r) => r.eventId),
    addressableIds: releases.map((r) => r.addressableId),
  });
}

/**
 * Publish the deletion of `releases` (all by one author). A deletion names
 * what it deletes, so releases that belong on different relays get one each.
 */
export async function publishDeletion(releases: readonly Release[], auth: SignOptions): Promise<void> {
  for (const { relays, items } of groupByRelays(releases)) {
    const deletion = await signAndPublish(deletionOf(items), undefined, auth);
    if (relays) void deleteOldCopies(items, deletion, relays, auth).catch(() => {});
  }
}

/**
 * A protected release may have been public before, and a public relay can still
 * hold that copy. It has to go too, and a relay that holds one learns nothing
 * from being told to delete it. Which relays those are is asked by author, so
 * the question names no release.
 */
async function deleteOldCopies(
  releases: readonly Release[],
  deletion: NostrEvent,
  told: readonly string[],
  auth: SignOptions,
): Promise<void> {
  const done = new Set(told.map((url) => normalizeRelayUrl(url) ?? url));
  const filter = {
    kinds: [...new Set(releases.map((r) => Number(r.addressableId.split(":")[0])))],
    authors: [releases[0].pubkey],
    limit: 500,
  };
  const others = relayManager.getWriteRelays().filter((relay) => !done.has(relay.url));
  await Promise.all(
    others.map(async ({ url }) => {
      const { events } = await fetchPage(filter, [url], COPIES_WAIT_MS, () => {});
      const held = new Set(events.map(addressOf));
      const copies = releases.filter((r) => held.has(r.addressableId));
      if (copies.length === releases.length) await publishExisting(deletion, [url]);
      else if (copies.length > 0) await signAndPublish(deletionOf(copies), [url], auth);
    }),
  );
}
