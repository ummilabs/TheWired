import { store } from "@/store";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { APP_RELAY } from "@/lib/nostr/constants";
import { buildDeletionEvent } from "@/lib/nostr/eventBuilder";
import { gatedSpaceIds, isGatedTags, resolvePublishTargets, scopeTagsOf } from "@/lib/nostr/gatedTargets";
import { publishSigned, signWith, type SignOptions } from "@/lib/nostr/publish";
import { fetchPage, fetchPages } from "@/lib/nostr/relayFetch";
import { relayManager } from "@/lib/nostr/relayManager";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import { confirmSpacePost } from "@/lib/nostr/spaceVerdicts";
import { isValidEventStructure } from "@/lib/nostr/validation";
import { verifyEventSync } from "@/lib/nostr/verifyEvent";
import { storedVersions, type Release } from "./releaseFiles";
import { sameAudience, type Audience } from "./releaseListing";
import { addressOf } from "./sharedKey/members";
import { tellStillOnline } from "./unpublishedRelease";
import { visibilityOf } from "./visibilityOf";

/** How long the relays have to say what they hold. */
const COPIES_WAIT_MS = 5_000;

/** More than anybody's releases fill, for a relay that gives a page twice. */
const MAX_PAGES = 50;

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
 * Which of `urls` may be asked about `author`. A shared project has a key of its
 * own, so asking for the key says that there is such a project. While it isn't
 * public, only relays are asked that have had something by the key. Once it was,
 * the app relay has a profile of it.
 */
async function mayBeAsked(
  urls: string[],
  author: string,
  releases: readonly Release[],
  stored: readonly NostrEvent[],
): Promise<string[]> {
  if (author === store.getState().identity.pubkey) return urls;
  const scopes = [...releases.map(scopeTagsOf), ...stored.flatMap((e) => (e.pubkey === author ? [e.tags] : []))];
  if (!scopes.every(isGatedTags)) return urls;
  const profile = { kinds: [0], authors: [author], limit: 1 };
  const { events } = await fetchPage(profile, [APP_RELAY], COPIES_WAIT_MS, () => {});
  const told = new Set(scopes.flatMap(relaysFor));
  return events.length > 0 ? urls : urls.filter((url) => told.has(url));
}

/**
 * The versions of `releases` (all by one author) that `urls` have, and which of
 * them have any. They are asked by author, so the question names no release.
 * One that can't answer has what it was sent, as far as `stored` tells. What
 * `stays` where it is isn't counted.
 */
async function findCopies(
  urls: string[],
  releases: readonly Release[],
  stored: readonly NostrEvent[],
  stays: (version: NostrEvent, url: string) => boolean = () => false,
): Promise<{ relays: string[]; versions: NostrEvent[] }> {
  const addresses = new Set(releases.map((r) => r.addressableId));
  const filter = {
    kinds: [...new Set(releases.map((r) => Number(r.addressableId.split(":")[0])))],
    authors: [releases[0].pubkey],
    limit: 500,
  };

  let late = false;
  const timeIsUp = new Promise<void>((resolve) => setTimeout(resolve, COPIES_WAIT_MS)).then(() => void (late = true));
  const relays = await mayBeAsked(urls, releases[0].pubkey, releases, stored);
  const found = await Promise.all(
    relays.map(async (url) => {
      const isCopy = (event: NostrEvent) => addresses.has(addressOf(event)) && !stays(event, url);
      const versions = new Map<string, NostrEvent>();
      const opts = {
        pages: MAX_PAGES,
        waitMs: COPIES_WAIT_MS,
        onSub: () => {},
        onPage: (page: NostrEvent[]) => {
          for (const event of page) if (isValidEventStructure(event) && isCopy(event)) versions.set(event.id, event);
        },
        stopped: () => late,
      };
      const saidAll = !isDown(url) && (await Promise.race([fetchPages(filter, [url], opts), timeIsUp]));
      const sent = saidAll ? [] : stored.filter((event) => isCopy(event) && relaysFor(event.tags).includes(url));
      // A deletion that I sign will name them. A relay could send the id of
      // anything else I ever signed.
      return [...[...versions.values()].filter(verifyEventSync), ...sent];
    }),
  );
  return { relays: relays.filter((_, i) => found[i].length > 0), versions: found.flat() };
}

/** Which of `releases` (all by one author) does a relay have? */
export async function publishedAmong(
  releases: readonly Release[],
  stored: readonly NostrEvent[],
): Promise<Release[]> {
  if (releases.length === 0) return [];
  const { versions } = await findCopies(everyHome(), releases, stored);
  const addresses = new Set(versions.map(addressOf));
  return releases.filter((release) => addresses.has(release.addressableId));
}

/** A signed kind 5 and the relays that it is for. */
interface Deletion {
  event: NostrEvent;
  relays: string[];
}

/** Sign for the author of `unsigned`, and for nobody else: the account can have
 *  changed while the relays were asked. */
async function signAsAuthor(unsigned: UnsignedEvent, auth: SignOptions): Promise<NostrEvent> {
  const event = await signWith(unsigned, auth);
  if (event.pubkey !== unsigned.pubkey) throw new Error("Signed by another account");
  return event;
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
    deletions.push({ event: await signAsAuthor(unsigned, auth), relays });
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
  await Promise.all(
    deletions.map(({ event, relays }) => {
      for (const url of relays) relayManager.connect(url, "read+write");
      return publishSigned(event, relays);
    }),
  );
}

/**
 * Sign the deletion of what `releases` (as they are, all by one author) leave
 * behind when they are for `audience` from now on: a relay that has a version
 * and isn't among `sentTo` goes on serving it. When they won't be public any
 * relay may have one, from an edit it missed.
 */
async function signOldCopies(
  releases: readonly Release[],
  audience: Audience,
  sentTo: readonly string[],
  auth: SignOptions,
): Promise<Deletion[]> {
  const homes = audience.visibility === "public" ? releases.flatMap(homesOf) : everyHome();
  const urls = [...new Set(homes)].filter((url) => !sentTo.includes(url));
  if (releases.length === 0 || urls.length === 0) return [];
  // Our server checks who asks. A version for the same people can stay there,
  // and goes on guarding the files.
  const stays = ({ tags }: NostrEvent, url: string) =>
    url === normalized(APP_RELAY) &&
    sameAudience({ visibility: visibilityOf(tags), spaceIds: gatedSpaceIds(tags) }, audience);
  const { relays, versions } = await findCopies(urls, releases, await storedVersions(), stays);
  // By event id only: the addresses are still in use.
  return sign(releases, { relays, eventIds: versions.map((event) => event.id), addressableIds: [] }, auth);
}

/**
 * Publish `versions` of releases for `audience`. `before` are the ones that were
 * there already, as they are, all by one author. `relays` are where a space's
 * releases go.
 *
 * When a relay that had a release for other people doesn't get the new version,
 * the old one is looked for there, and everything is signed before anything is
 * sent. So a signer that refuses, or a `meanwhile` that fails, changes nothing
 * about the releases, and what goes out is in the outbox at once. Another edit
 * doesn't wait: it takes down what an earlier one missed, or says that it
 * couldn't.
 *
 * Throws the reason when a space's relay refuses one of them. Everything has
 * been sent by then.
 */
export async function publishFor(
  audience: Audience,
  versions: readonly UnsignedEvent[],
  before: readonly Release[],
  relays: string[] | undefined,
  auth: SignOptions,
  meanwhile: () => Promise<void>,
): Promise<void> {
  const sentTo = relays?.map(normalized) ?? homesOf(audience);
  const oldCopies = signOldCopies(before, audience, sentTo, auth);
  const leaves = before.some((r) => !sameAudience(r, audience) && !homesOf(r).every((url) => sentTo.includes(url)));
  if (!leaves) oldCopies.then(sendDeletions).catch(() => tellStillOnline(before[0]));
  const deletions = leaves ? await oldCopies : [];
  const signed: NostrEvent[] = [];
  for (const version of versions) signed.push(await signAsAuthor(version, auth));
  await meanwhile();
  await Promise.all([...signed.map((event) => publishSigned(event, relays)), sendDeletions(deletions)]);
  await Promise.all(signed.map(({ id }) => confirmSpacePost(id)));
}
