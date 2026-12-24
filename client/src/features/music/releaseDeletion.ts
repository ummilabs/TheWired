import { store } from "@/store";
import type { MusicAlbum, MusicTrack } from "@/types/music";
import type { NostrEvent } from "@/types/nostr";
import { fetchPage } from "@/features/notifications/activity/relayFetch";
import { APP_RELAY } from "@/lib/nostr/constants";
import { buildDeletionEvent } from "@/lib/nostr/eventBuilder";
import { resolvePublishTargets, scopeTagsOf } from "@/lib/nostr/gatedTargets";
import { publishExisting, signAndPublish, type SignOptions } from "@/lib/nostr/publish";
import { groupByRelays } from "@/lib/nostr/releaseRelays";
import { relayManager } from "@/lib/nostr/relayManager";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import type { Audience } from "./releaseListing";
import { addressOf } from "./sharedKey/members";

type Release = Pick<MusicTrack | MusicAlbum, "addressableId" | "eventId" | "pubkey">;

const COPIES_WAIT_MS = 5_000;

function deletionOf(releases: readonly Release[]) {
  return buildDeletionEvent(releases[0].pubkey, {
    eventIds: releases.map((r) => r.eventId),
    addressableIds: releases.map((r) => r.addressableId),
  });
}

const normalized = (url: string) => normalizeRelayUrl(url) ?? url;

/** What `url` holds of `releases` (all by one author). It is asked by author,
 *  so the question names no release. */
async function copiesOn(url: string, releases: readonly Release[]): Promise<NostrEvent[]> {
  const filter = {
    kinds: [...new Set(releases.map((r) => Number(r.addressableId.split(":")[0])))],
    authors: [releases[0].pubkey],
    limit: 500,
  };
  const { events } = await fetchPage(filter, [url], COPIES_WAIT_MS, () => {});
  const addresses = new Set(releases.map((r) => r.addressableId));
  return events.filter((event) => addresses.has(addressOf(event)));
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
 * from being told to delete it.
 */
async function deleteOldCopies(
  releases: readonly Release[],
  deletion: NostrEvent,
  told: readonly string[],
  auth: SignOptions,
): Promise<void> {
  const done = new Set(told.map(normalized));
  const others = relayManager.getWriteRelays().filter((relay) => !done.has(relay.url));
  await Promise.all(
    others.map(async ({ url }) => {
      const held = new Set((await copiesOn(url, releases)).map(addressOf));
      const copies = releases.filter((r) => held.has(r.addressableId));
      if (copies.length === releases.length) await publishExisting(deletion, [url]);
      else if (copies.length > 0) await signAndPublish(deletionOf(copies), [url], auth);
    }),
  );
}

/** The relays a release for this audience is sent to. */
function homesOf(audience: Audience): string[] {
  const relays =
    resolvePublishTargets(scopeTagsOf(audience), undefined, store.getState().spaces.list) ??
    relayManager.getWriteRelays().map((relay) => relay.url);
  return relays.map(normalized);
}

/**
 * `releases` (as they were, all by one author) are now for `audience`. A relay
 * that got the last version and doesn't get the new one would go on serving
 * the old: ask it to delete that copy. The request names events only, not the
 * addresses, which stay in use.
 */
export async function deleteWiderCopies(
  releases: readonly (Release & Audience)[],
  audience: Audience,
  auth: SignOptions,
): Promise<void> {
  // The app relay replaces the old version itself, whatever the audience.
  const homes = new Set([normalized(APP_RELAY), ...homesOf(audience)]);
  const left = [...new Set(releases.flatMap(homesOf))].filter((url) => !homes.has(url));
  const held = await Promise.all(left.map(async (url) => ({ url, copies: await copiesOn(url, releases) })));
  const holders = held.filter(({ copies }) => copies.length > 0);
  if (holders.length === 0) return;
  const eventIds = [...new Set(holders.flatMap(({ copies }) => copies.map((event) => event.id)))];
  await signAndPublish(buildDeletionEvent(releases[0].pubkey, { eventIds }), holders.map(({ url }) => url), auth);
}
