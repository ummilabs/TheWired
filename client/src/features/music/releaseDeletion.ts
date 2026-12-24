import { store } from "@/store";
import type { NostrEvent } from "@/types/nostr";
import { APP_RELAY } from "@/lib/nostr/constants";
import { buildDeletionEvent } from "@/lib/nostr/eventBuilder";
import { isGatedTags, resolvePublishTargets, scopeTagsOf } from "@/lib/nostr/gatedTargets";
import { publishSigned, signWith, type SignOptions } from "@/lib/nostr/publish";
import { fetchPage } from "@/lib/nostr/relayFetch";
import { relayManager } from "@/lib/nostr/relayManager";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import { isValidEventStructure } from "@/lib/nostr/validation";
import { verifyEventSync } from "@/lib/nostr/verifyEvent";
import { storedVersions, type Release } from "./releaseFiles";
import type { Audience } from "./releaseListing";
import { addressOf } from "./sharedKey/members";

/** How long a relay has to say what it holds. */
const COPIES_WAIT_MS = 5_000;

/** Our relay refuses a kind 5 with more targets than this. */
export const MAX_TARGETS = 100;

const normalized = (url: string) => normalizeRelayUrl(url) ?? url;

/** Where my public releases go. A relay that is down counts too: it still has
 *  what it was sent before, and what it is sent now waits for it. */
function writeRelays(): string[] {
  return [...relayManager.getAllConnections().values()]
    .filter((relay) => relay.mode !== "read" && !relayManager.isPeerOnly(relay.url))
    .map((relay) => relay.url);
}

function isDown(url: string): boolean {
  const status = relayManager.getAllConnections().get(url)?.getStatus();
  return status === "disconnected" || status === "error";
}

/** The relays an event with these tags is sent to. */
function relaysFor(tags: string[][]): string[] {
  const relays =
    resolvePublishTargets(tags, undefined, store.getState().spaces.list) ?? [APP_RELAY, ...writeRelays()];
  return [...new Set(relays.map(normalized))];
}

/** The relays a release for this audience is sent to. */
export const homesOf = (audience: Audience) => relaysFor(scopeTagsOf(audience));

/** Every relay that a version of a release of mine can have been sent to. */
function everyHome(): string[] {
  const inSpaces = store.getState().spaces.list.map((space) => ["h", space.id]);
  return [...new Set([...relaysFor([]), ...relaysFor(inSpaces)])];
}

/**
 * The versions of `releases` (all by one author) that `urls` have, and which of
 * them have any. They are asked by author, so the question names no release.
 * One that can't answer has what it was sent, as far as `stored` tells.
 */
async function findCopies(
  urls: string[],
  releases: readonly Release[],
  stored: readonly NostrEvent[],
): Promise<{ relays: string[]; versions: NostrEvent[] }> {
  const addresses = new Set(releases.map((r) => r.addressableId));
  const filter = {
    kinds: [...new Set(releases.map((r) => Number(r.addressableId.split(":")[0])))],
    authors: [releases[0].pubkey],
    limit: 500,
  };
  const isVersion = (event: NostrEvent) => addresses.has(addressOf(event));
  // A deletion that I sign will name it. A relay could send the id of anything
  // else I ever signed.
  const isReal = (event: NostrEvent) => isValidEventStructure(event) && isVersion(event) && verifyEventSync(event);
  const found = await Promise.all(
    urls.map(async (url) => {
      const { events, complete } = isDown(url)
        ? { events: [], complete: false }
        : await fetchPage(filter, [url], COPIES_WAIT_MS, () => {});
      const sent = complete ? [] : stored.filter((event) => isVersion(event) && relaysFor(event.tags).includes(url));
      return [...events.filter(isReal), ...sent];
    }),
  );
  return { relays: urls.filter((_, i) => found[i].length > 0), versions: found.flat() };
}

/** Which of `releases` (all by one author) does a relay have? */
export async function publishedAmong(releases: readonly Release[]): Promise<Release[]> {
  if (releases.length === 0) return [];
  const { versions } = await findCopies(everyHome(), releases, []);
  const addresses = new Set(versions.map(addressOf));
  return releases.filter((release) => addresses.has(release.addressableId));
}

/** A signed kind 5 and the relays that it is for. */
interface Deletion {
  event: NostrEvent;
  relays: string[];
}

async function sign(
  releases: readonly Release[],
  { relays, eventIds, addressableIds }: { relays: string[]; eventIds: string[]; addressableIds: string[] },
  auth: SignOptions,
): Promise<Deletion[]> {
  const kinds = releases.map((r) => r.addressableId.split(":")[0]);
  const targets = [...addressableIds.map((a) => ["a", a]), ...[...new Set(eventIds)].map((id) => ["e", id])];
  const deletions: Deletion[] = [];
  for (let i = 0; i < targets.length; i += MAX_TARGETS) {
    const named = (type: string) =>
      targets.slice(i, i + MAX_TARGETS).flatMap(([name, value]) => (name === type ? [value] : []));
    const unsigned = buildDeletionEvent(
      releases[0].pubkey,
      { eventIds: named("e"), addressableIds: named("a") },
      undefined,
      kinds,
    );
    deletions.push({ event: await signWith(unsigned, auth), relays });
  }
  return deletions;
}

/**
 * Sign the deletion of `releases` (all by one author, on the relays `home`).
 * Another relay can still have a version from when a release was public, or in
 * another space.
 *
 * An address is made from the title. So those relays are told event ids, which
 * give nothing away, and the addresses of versions that were public. That takes
 * a second signature, unless all of them were.
 */
export async function signDeletion(
  releases: readonly Release[],
  home: string[],
  stored: readonly NostrEvent[],
  auth: SignOptions,
): Promise<Deletion[]> {
  const eventIds = releases.map((r) => r.eventId);
  const addressableIds = releases.map((r) => r.addressableId);
  const { relays, versions } = await findCopies(everyHome().filter((url) => !home.includes(url)), releases, stored);
  if (relays.length === 0) return sign(releases, { relays: home, eventIds, addressableIds }, auth);

  const older = versions.map((event) => event.id);
  const open = new Set([
    ...releases.filter((r) => r.visibility === "public").map((r) => r.addressableId),
    ...versions.filter((event) => !isGatedTags(event.tags)).map(addressOf),
  ]);
  if (open.size === releases.length) {
    return sign(releases, { relays: [...home, ...relays], eventIds: [...eventIds, ...older], addressableIds }, auth);
  }
  return [
    ...(await sign(releases, { relays: home, eventIds, addressableIds }, auth)),
    ...(await sign(releases, { relays, eventIds: older, addressableIds: [...open] }, auth)),
  ];
}

export async function sendDeletions(deletions: readonly Deletion[]): Promise<void> {
  for (const { event, relays } of deletions) {
    for (const url of relays) relayManager.connect(url, "read+write");
    await publishSigned(event, relays);
  }
}

/**
 * `releases` (as they were, all by one author) are now for `audience`. A relay
 * that has an earlier version and doesn't get the new one would go on serving
 * the old. For a release that isn't public any relay may still have one, from
 * an edit it missed.
 */
export async function deleteWiderCopies(
  releases: readonly Release[],
  audience: Audience,
  auth: SignOptions,
): Promise<void> {
  // The app relay replaces the old version itself, whatever the audience.
  const homes = new Set(homesOf(audience));
  const before = audience.visibility === "public" ? releases.flatMap(homesOf) : everyHome();
  const urls = [...new Set(before)].filter((url) => !homes.has(url));
  if (releases.length === 0 || urls.length === 0) return;
  const { relays, versions } = await findCopies(urls, releases, await storedVersions());
  // By event id only: the addresses are still in use.
  const request = { relays, eventIds: versions.map((event) => event.id), addressableIds: [] };
  await sendDeletions(await sign(releases, request, auth));
}
