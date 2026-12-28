import type { NostrEvent } from "../../types/nostr";
import { getDB, type TheWiredDB } from "./database";

type StoredEvent = TheWiredDB["events"]["value"];

/** The saved kind:5 events are how this app remembers a deletion after a
 *  restart. It keeps as many as name this many events between them, once for
 *  the accounts of this computer and once for everybody else. */
export const KEPT_DELETIONS = 2000;

/** A deletion that names more events than this has to wait for the others. */
export const BULK_DELETION = 100;

/**
 * Which of these deletions to keep, the most important one first, beginning
 * with those of the accounts that are `here`. Authors take turns, each with
 * their newest first and their bulk deletions last, and only what is kept
 * takes up room. So neither one enormous deletion nor somebody's very many
 * make the app forget the others.
 */
export function deletionsToKeep<T extends { pubkey: string; created_at: number }>(
  deletions: T[],
  here: (pubkey: string) => boolean,
  namesIn: (deletion: T) => number,
): T[] {
  const share = (ofHere: boolean) => {
    const used = new Map<string, number>();
    let named = 0;
    return deletions
      .filter(({ pubkey }) => here(pubkey) === ofHere)
      .map((deletion) => ({ deletion, names: Math.max(1, namesIn(deletion)) }))
      .sort((a, b) =>
        Number(a.names > BULK_DELETION) - Number(b.names > BULK_DELETION) || b.deletion.created_at - a.deletion.created_at)
      .map((turn) => {
        const upTo = (used.get(turn.deletion.pubkey) ?? 0) + turn.names;
        used.set(turn.deletion.pubkey, upTo);
        return { ...turn, upTo };
      })
      .sort((a, b) => a.upTo - b.upTo)
      .filter(({ names }) => {
        const fits = named + names <= KEPT_DELETIONS;
        if (fits) named += names;
        return fits;
      })
      .map(({ deletion }) => deletion);
  };
  return [...share(true), ...share(false)];
}

function toStored(event: NostrEvent): StoredEvent {
  const groupId = event.tags.find((t) => t[0] === "h")?.[1];
  return {
    ...event,
    _cachedAt: Date.now(),
    _groupId: groupId,
  };
}

export async function putEvent(event: NostrEvent): Promise<void> {
  const db = await getDB();
  await db.put("events", toStored(event));
}

export async function putEvents(events: NostrEvent[]): Promise<void> {
  const db = await getDB();
  const tx = db.transaction("events", "readwrite");
  for (const event of events) {
    tx.store.put(toStored(event));
  }
  await tx.done;
}

export async function getEvent(id: string): Promise<NostrEvent | undefined> {
  const db = await getDB();
  const stored = await db.get("events", id);
  return stored ? stripMeta(stored) : undefined;
}

export async function deleteEvent(id: string): Promise<void> {
  const db = await getDB();
  await db.delete("events", id);
}

/**
 * Delete ALL versions of an addressable event from IndexedDB.
 * Addressable events (kind 30000-39999) can have multiple entries with different
 * event IDs but the same kind:pubkey:d-tag. This function removes all of them.
 */
export async function deleteAddressableEvent(
  kind: number,
  pubkey: string,
  dTag: string,
): Promise<number> {
  const db = await getDB();
  const tx = db.transaction("events", "readwrite");
  let deleted = 0;

  // Scan by kind index and filter by pubkey + d-tag
  let cursor = await tx.store.index("by_kind").openCursor(kind);
  while (cursor) {
    const event = cursor.value;
    if (
      event.pubkey === pubkey &&
      event.tags.some(
        (t: string[]) => t[0] === "d" && t[1] === dTag,
      )
    ) {
      await cursor.delete();
      deleted++;
    }
    cursor = await cursor.continue();
  }

  await tx.done;
  return deleted;
}

/** The newest `limit` cached events of a kind, newest first, and after them the
 *  older ones that `keep` takes. */
export async function getEventsByKind(
  kind: number,
  limit = 50,
  keep?: (event: NostrEvent) => boolean,
): Promise<NostrEvent[]> {
  const db = await getDB();
  const index = db.transaction("events").store.index("by_kind_time");
  // Every [kind, created_at]: a shorter array sorts first, an array after any number.
  let range = IDBKeyRange.bound([kind], [kind, []]);
  const skip = keep ? 0 : (await index.count(range)) - limit;
  if (skip > 0) {
    // Step over the older ones without reading them.
    const oldestWanted = await (await index.openKeyCursor(range))?.advance(skip);
    if (oldestWanted) range = IDBKeyRange.bound(oldestWanted.key, [kind, []]);
  }
  // The filter is also for events of one second on both sides of that step.
  const events = (await index.getAll(range)).reverse();
  return events.filter((event, i) => i < limit || keep?.(event)).map(stripMeta);
}

export async function getEventsByGroup(
  groupId: string,
  kind: number,
  limit = 50,
): Promise<NostrEvent[]> {
  const db = await getDB();
  const all = await db.getAllFromIndex("events", "by_group", groupId);
  return all
    .filter((e) => e.kind === kind)
    .sort((a, b) => a.created_at - b.created_at)
    .slice(-limit)
    .map(stripMeta);
}

export async function getEventCount(): Promise<number> {
  const db = await getDB();
  return db.count("events");
}

function stripMeta(stored: StoredEvent): NostrEvent {
  return {
    id: stored.id,
    pubkey: stored.pubkey,
    created_at: stored.created_at,
    kind: stored.kind,
    tags: stored.tags,
    content: stored.content,
    sig: stored.sig,
  };
}
