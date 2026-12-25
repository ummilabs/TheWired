import { EVENT_KINDS } from "@/types/nostr";
import { isNewerEvent } from "@/lib/nostr/replaceable";
import { store } from "@/store";
import { getAllCachedIds } from "./audioCache";
import { getDB, type TheWiredDB } from "./database";
import { deletionsToKeep } from "./eventStore";
import { addressesIn } from "./musicStore";
import { PROFILE_TTL } from "./profileStore";
import { isLocalOnlyList } from "./userStateStore";

/**
 * The upkeep of the event and profile cache: it throws out what a relay can
 * send again, so that the cache stops growing. Loaded after the first paint
 * (`app/afterStart.ts`), it works in small steps while the app is idle. What
 * was written in a space that no account here is in any more does not wait for
 * its time to be over.
 *
 * It only ever opens the `events` and `profiles` stores for writing. Messages,
 * settings, drafts, unsent posts, AI conversations and downloaded music are in
 * other stores and are none of its business. Of the events, these stay however
 * old they are:
 *  - releases that exist only on this computer (`music_local_ids`), always;
 *  - the newest version of whatever an account of this computer (or a shared
 *    project whose key it holds) published at an address, of what is saved in
 *    a library, filed in a folder or downloaded, and of the tracks on such an
 *    album or playlist;
 *  - the earlier versions of such an account's own releases, for as long as
 *    the release is there. Relays drop a version once it is replaced, and only
 *    the earlier ones tell which files and which spaces a release had before;
 *  - kind:5 deletions, up to a limit (`deletionsToKeep`). They are what keeps
 *    a deleted event from coming back, so what they name is removed first, and
 *    they go last.
 *
 * If any of the lists that say what must stay cannot be read, nothing is
 * removed.
 */

const DAY = 24 * 60 * 60 * 1000;
const REGULAR_TTL = 7 * DAY;
const ADDRESSABLE_TTL = 30 * DAY;

/** The most that is kept of what could be fetched again. */
const MAX_EVENTS = 50_000;
const MAX_CHARACTERS = 200_000_000;

const FIRST_RUN_AFTER = 60_000;
const RUN_EVERY = 6 * 60 * 60 * 1000;
const ROWS_PER_READ = 500;
const ROWS_PER_DELETE = 200;

const ACCOUNT = /^[0-9a-f]{64}(?=:)/;
const COLLECTIONS: number[] = [EVENT_KINDS.MUSIC_ALBUM, EVENT_KINDS.MUSIC_PLAYLIST];
const RELEASES: number[] = [EVENT_KINDS.MUSIC_TRACK, EVENT_KINDS.MUSIC_ALBUM];
const MADE_HERE: number[] = [...RELEASES, EVENT_KINDS.MUSIC_TRACK_NOTES];

/** What the upkeep has to know about a cached event. */
export interface CachedEvent {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  cachedAt: number;
  characters: number;
  /** `kind:pubkey:d`, when a newer version replaces this one. */
  address?: string;
  /** What a deletion names, or the tracks of an album or playlist. */
  refs?: { ids: string[]; addresses: string[] };
  /** The spaces it was written in. */
  spaces: string[];
}

export interface MustStay {
  ids: Set<string>;
  accounts: Set<string>;
  addresses: Set<string>;
  /** The spaces an account of this computer is in. */
  spaces: Set<string>;
}

type StoredEvent = TheWiredDB["events"]["value"];

export function describeEvent(row: StoredEvent): CachedEvent {
  const named = (name: string) => row.tags.filter((t) => t[0] === name && t[1]).map((t) => t[1]);
  const { id, pubkey, kind, created_at } = row;
  return {
    id,
    pubkey,
    kind,
    created_at,
    cachedAt: row._cachedAt ?? 0,
    characters: JSON.stringify(row).length,
    address: kind >= 30000 && kind < 40000 ? `${kind}:${pubkey}:${named("d")[0] ?? ""}` : undefined,
    refs: kind === EVENT_KINDS.DELETION || COLLECTIONS.includes(kind)
      ? { ids: named("e"), addresses: named("a") }
      : undefined,
    spaces: named("h"),
  };
}

/**
 * Versions before this one forgot at logout which releases exist only on this
 * computer. Such a release was cached the moment it was made, so one that was
 * is never thrown out for its age.
 */
function mayExistOnlyHere(event: CachedEvent): boolean {
  return MADE_HERE.includes(event.kind) && Math.abs(event.cachedAt - event.created_at * 1000) < 5 * 60_000;
}

/** The ids to remove, in the order to remove them. `everything` is the person
 *  clearing the cache: age no longer matters, what must stay still does. */
export function eventsToRemove(
  events: CachedEvent[],
  mustStay: MustStay,
  now: number,
  everything = false,
): string[] {
  const deletions = events.filter((e) => e.kind === EVENT_KINDS.DELETION);
  const deletedIds = new Set<string>();
  const deletedAt = new Map<string, number>();
  for (const { pubkey, created_at, refs } of deletions) {
    // Only the author's word counts (NIP-09).
    for (const id of refs?.ids ?? []) deletedIds.add(`${pubkey}:${id}`);
    for (const address of refs?.addresses ?? []) {
      if (address.split(":")[1] === pubkey) deletedAt.set(address, Math.max(created_at, deletedAt.get(address) ?? 0));
    }
  }

  const newest = new Map<string, CachedEvent>();
  for (const e of events) {
    if (!e.address) continue;
    const other = newest.get(e.address);
    if (!other || isNewerEvent(e, other)) newest.set(e.address, e);
  }

  const isDeleted = ({ id, pubkey, address, created_at }: CachedEvent) =>
    deletedIds.has(`${pubkey}:${id}`) || (address !== undefined && (deletedAt.get(address) ?? -1) >= created_at);
  /** Has a newer version, and nobody needs this one any more. */
  const isReplaced = (e: CachedEvent) => {
    const latest = e.address === undefined ? e : newest.get(e.address)!;
    if (latest === e) return false;
    return isDeleted(latest) || !RELEASES.includes(e.kind) || !mustStay.accounts.has(e.pubkey);
  };

  const wanted = new Set(mustStay.addresses);
  for (const [address, { pubkey, refs }] of newest) {
    if (!mustStay.accounts.has(pubkey) && !mustStay.addresses.has(address)) continue;
    for (const track of refs?.addresses ?? []) wanted.add(track);
  }

  const remove: string[] = [];
  const mayGo: CachedEvent[] = [];
  for (const e of events) {
    // What arrived a moment ago may belong to something still being saved.
    if (e.kind === EVENT_KINDS.DELETION || mustStay.ids.has(e.id) || e.cachedAt > now - 60_000) continue;
    const { address } = e;
    const left = e.spaces.length > 0 && !e.spaces.some((id) => mustStay.spaces.has(id));
    if (isDeleted(e) || isReplaced(e)) remove.push(e.id);
    else if (address && (mustStay.accounts.has(e.pubkey) || wanted.has(address))) continue;
    else if (mayExistOnlyHere(e)) mayGo.push(e);
    else if (everything || left || e.cachedAt < now - (address ? ADDRESSABLE_TTL : REGULAR_TTL)) remove.push(e.id);
    else mayGo.push(e);
  }

  // What may exist only here is the last to go.
  mayGo.sort((a, b) => Number(mayExistOnlyHere(b)) - Number(mayExistOnlyHere(a)) || b.cachedAt - a.cachedAt);
  let characters = 0;
  mayGo.forEach((e, i) => {
    characters += e.characters;
    if (i >= MAX_EVENTS || characters > MAX_CHARACTERS) remove.push(e.id);
  });

  // The accounts here have a share of their own: nobody else's deletions can
  // push theirs out.
  const kept = new Set(
    deletionsToKeep(
      deletions,
      (pubkey) => mustStay.accounts.has(pubkey),
      ({ refs }) => (refs?.ids.length ?? 0) + (refs?.addresses.length ?? 0),
    ),
  );
  for (const e of deletions) if (!kept.has(e)) remove.push(e.id);
  return remove;
}

async function readWhatMustStay(): Promise<MustStay> {
  const db = await getDB();
  const mustStay: MustStay = { ids: new Set(), accounts: new Set(), addresses: new Set(await getAllCachedIds()), spaces: new Set() };
  for (const key of (await db.getAllKeys("user_state")) as string[]) {
    const account = ACCOUNT.exec(key)?.[0];
    if (account) mustStay.accounts.add(account);
    const read = async () => (await db.get("user_state", key))?.data;
    if (isLocalOnlyList(key)) for (const id of (await read()) as string[]) mustStay.ids.add(id);
    else if (/(^|:)(music_library|music_folders)$/.test(key)) addressesIn(await read(), mustStay.addresses);
    else if (/(^|:)spaces$/.test(key)) for (const { id } of (await read()) as { id: string }[]) mustStay.spaces.add(id);
  }
  // A shared project signs its releases with a key of its own.
  for (const project in store.getState().music.heldProjectKeys) mustStay.accounts.add(project);
  return mustStay;
}

/** The next moment the app has nothing better to do. WebKit has no idle callback. */
export function idle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => resolve(), { timeout: 2000 });
    else setTimeout(resolve, 30);
  });
}

type Stores = "events" | "profiles" | "user_state" | "outbox" | "aiConversations" | "aiMessages" | "aiPendingWrites" | "articleDrafts";

/** Reads a store some rows at a time, with a pause after each lot. */
export async function* rowsOf<S extends Stores>(store: S): AsyncGenerator<TheWiredDB[S]["value"][]> {
  const db = await getDB();
  let after: IDBKeyRange | undefined;
  for (;;) {
    const tx = db.transaction(store);
    // Asked for together, so both see the same rows.
    const [rows, keys] = await Promise.all([
      tx.store.getAll(after, ROWS_PER_READ) as Promise<TheWiredDB[S]["value"][]>,
      tx.store.getAllKeys(after, ROWS_PER_READ),
    ]);
    yield rows;
    if (keys.length < ROWS_PER_READ) return;
    after = IDBKeyRange.lowerBound(keys[keys.length - 1], true);
    await idle();
  }
}

/** Removes these rows, but not one that was written again since the run began. */
async function removeRows(store: "events" | "profiles", keys: string[], begun: number): Promise<void> {
  const db = await getDB();
  for (let i = 0; i < keys.length; i += ROWS_PER_DELETE) {
    await idle();
    const tx = db.transaction(store, "readwrite");
    const fresh = new Set(await tx.store.index("by_cached_at").getAllKeys(IDBKeyRange.lowerBound(begun)));
    for (const key of keys.slice(i, i + ROWS_PER_DELETE)) if (!fresh.has(key)) void tx.store.delete(key);
    await tx.done;
  }
}

async function run(everything: boolean): Promise<void> {
  const now = Date.now();
  const events: CachedEvent[] = [];
  for await (const rows of rowsOf("events")) events.push(...rows.map(describeEvent));
  // After the events, which take a while: something may be saved meanwhile.
  const mustStay = await readWhatMustStay();
  await removeRows("events", eventsToRemove(events, mustStay, now, everything), now);
  // A profile past its time is not served any more, so nothing is lost with it.
  const old = IDBKeyRange.upperBound(everything ? now : now - PROFILE_TTL);
  const profiles = await (await getDB()).getAllKeysFromIndex("profiles", "by_cached_at", old);
  await removeRows("profiles", profiles as string[], now);
}

let last: Promise<void> = Promise.resolve();

/** One at a time: a person's "clear cache" waits for the upkeep it meets. */
function inTurn(everything: boolean): Promise<void> {
  const next = last.then(() => run(everything));
  last = next.catch(() => {});
  return next;
}

export const runUpkeep = (): Promise<void> => inTurn(false);

/** Everything a relay can send again, whatever its age. */
export const clearCache = (): Promise<void> => inTurn(true);

let timer: ReturnType<typeof setTimeout> | undefined;

/** Starts once, for as long as the app runs. */
export function startUpkeep(): void {
  if (timer) return;
  const tick = () => {
    timer = setTimeout(tick, RUN_EVERY);
    runUpkeep().catch((err) => console.warn("[db] cache upkeep failed:", err));
  };
  timer = setTimeout(tick, FIRST_RUN_AFTER);
}
