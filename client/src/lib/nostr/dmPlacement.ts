import {
  addressOf,
  groupMembers,
  placeDM,
  roomKeyFromParticipants,
  ROOM_ANSWERS_NAME_PEOPLE_SINCE,
  type DMPlace,
  type DMRoom,
  type UnwrappedDM,
} from "@ishtarservices/core";
import { store } from "@/store";
import { deleteDMConversation, moveDMs, type DMMessage } from "@/store/slices/dmSlice";
import { getProfile } from "@/lib/db/profileStore";
import { moveDrafts } from "@/features/drafts/messageDrafts";
import { decryptQueue } from "./decryptQueue";
import { profileCache } from "./profileCache";

// Which conversation a direct message belongs to. The rules are core's
// `placeDM` (docs/DM_WIRE_CONTRACT.md §4). Here is what they are asked with:
// the rooms this account has, and whose keys we know.

const KEY_RE = /^[0-9a-f]{64}$/;
/** How long a backlog is waited for at most. */
const BACKLOG_MAX_MS = 10_000;

type OpenedDM = Pick<UnwrappedDM, "sender" | "tags" | "createdAt">;

/** Keys that have shown to be somebody's in this run: they signed something for
 *  us, or the person was picked by hand. */
const people = new Set<string>();

/** Is this id known to be somebody's key? That another person names it in a
 *  room (`hearsay`) is enough to open no room under it. It moves no room that
 *  is there already. */
function isPersonKey(id: string, hearsay = true): boolean {
  const { identity, friendRequests, dm, events } = store.getState();
  return (
    [identity.pubkey, ...people, ...identity.followList, ...identity.knownFollowers, ...friendRequests.removedPubkeys].includes(id) ||
    identity.muteList.some((m) => m.value === id) ||
    [...friendRequests.requests, ...friendRequests.claims].some((r) => r.pubkey === id) ||
    dm.contacts.some((c) => (c.isRoom ? hearsay && c.participants?.includes(id) : c.pubkey === id)) ||
    !!profileCache.getCached(id) ||
    Object.values(events.entities).some((e) => e?.pubkey === id)
  );
}

/** The conversation an opened message belongs to. Everything that carries a
 *  conversation id asks here. */
export function placeOf(dm: OpenedDM, me: string): DMPlace {
  const rooms = store.getState().dm.contacts.filter((c) => c.isRoom);
  const place = placeDM(addressOf(dm, me), Object.fromEntries(rooms.map((c) => [c.pubkey, c as DMRoom])), isPersonKey);
  // Whom I write to alone is a person. A room by that id moves first.
  if (place.kind === "person" && dm.sender === me && dm.createdAt >= ROOM_ANSWERS_NAME_PEOPLE_SINCE) notePerson(place.id);
  return place;
}

/** The conversation of me and these people, when it has no id of its own. */
function idOf(others: string[]): string {
  const me = store.getState().identity.pubkey ?? "";
  return others.length > 1 ? roomKeyFromParticipants([me, ...others]) : (others[0] ?? me);
}

/** The room `from` goes on as `to`, with these people. */
function goOnAs(from: string, to: string, messages: DMMessage[], people: string[], claim?: string): void {
  moveDrafts(store.getState().identity.pubkey, `dm:${from}`, `dm:${to}`);
  store.dispatch(moveDMs({ from, to, messages, people, claim: people.length > 1 ? undefined : claim }));
}

/** This id is a person's. The room that went by it goes on as the room of its
 *  people. The person is one of them if somebody in the room has named them. */
function giveBack(id: string): void {
  const { contacts, messages } = store.getState().dm;
  const room = contacts.find((c) => c.isRoom && c.pubkey === id);
  if (!room) return;
  const others = room.participants ?? [];
  goOnAs(id, idOf(others), messages[id].filter((m) => m.senderPubkey !== id || others.includes(id)), others);
}

/** Somebody signed a message to me, or I wrote to this person or picked them:
 *  the key is theirs. To be called before their chat is opened. */
export function notePerson(key: string): void {
  if (people.has(key)) return;
  people.add(key);
  giveBack(key);
}

/** A member of a room can name somebody whose messages came before that. They
 *  are in the chat with that person, and go to the room now. */
export function takeInClaimed(roomId: string): void {
  const { contacts, messages } = store.getState().dm;
  for (const who of contacts.find((c) => c.pubkey === roomId)?.participants ?? []) {
    const claimed = messages[who]?.filter((m) => m.roomClaim === roomId);
    if (claimed?.length) store.dispatch(moveDMs({ from: who, to: roomId, messages: claimed }));
  }
}

// ── Backlog ──────────────────────────────────────────────────────────────────
// Relays serve the newest message first. One that would open a room, or whose
// sender nobody in the room has named yet, waits until the rest has been read.

interface Waiting {
  dm: OpenedDM;
  me: string;
  file: File;
}
/** `opening`: the message is of the backlog that opens the room. */
type File = (place: DMPlace, opening?: boolean) => void;
let waiting: Waiting[] = [];

/** Mine to several people first: they say who is in a room. Then what others
 *  wrote, oldest first. Mine to one person last: answers in a room used to be
 *  addressed to the room's id. */
function rank({ dm, me }: Waiting): number {
  if (dm.sender !== me) return 1;
  return addressOf(dm, me).named.length > 1 ? 0 : 2;
}

function fileWaiting(): void {
  const batch = waiting.sort((a, b) => rank(a) - rank(b) || a.dm.createdAt - b.dm.createdAt);
  waiting = [];
  const here = new Set(store.getState().dm.contacts.map((c) => c.pubkey));
  for (const { dm, me, file } of batch) {
    // Not marked as seen, so another account's come again when it signs in.
    if (store.getState().identity.pubkey !== me) continue;
    try {
      const place = placeOf(dm, me);
      file(place, !here.has(place.id));
    } catch {
      // A malformed message: the others are still to be filed.
    }
  }
}

/** Hand `file` the conversation of a message, now or when its backlog is read. */
export function whenPlaced(dm: OpenedDM, me: string, file: File): void {
  const place = placeOf(dm, me);
  const { id } = place;
  const known =
    id === dm.sender || !KEY_RE.test(id) || store.getState().dm.contacts.some((c) => c.pubkey === id) || isPersonKey(id);
  if (known && !("claims" in place && place.claims)) return file(place);
  // A profile kept on this computer tells that the id is somebody's key.
  if (!known) getProfile(id).then((profile) => profile && notePerson(id), () => {});
  if (!waiting.length) void decryptQueue.drained(BACKLOG_MAX_MS).then(fileWaiting);
  waiting.push({ dm, me, file });
}

/** Another account signs in. */
export function resetPlacement(): void {
  people.clear();
  waiting = [];
}

// ── Rooms saved by an earlier version ────────────────────────────────────────

/** Whom such a room keeps. Its list is the one its last message brought, so it
 *  counts when the author of that does: me, somebody I know, or somebody I have
 *  answered there. Otherwise the writers count for whom this holds. If there
 *  are none, it is those who wrote after me: they have what I wrote. */
function peopleOf(list: string[], messages: DMMessage[]): string[] {
  const { identity, dm } = store.getState();
  const me = identity.pubkey;
  // Dates are the sender's word, so it takes the order of arrival too.
  const arrival = new Map(dm.processedWrapIds.map((wrapId, i) => [wrapId, i]));
  const nth = (m: DMMessage) => arrival.get(m.wrapId) ?? -1;
  const mine = messages.filter((m) => m.senderPubkey === me);
  const iKnow = (who: string) =>
    who === me || identity.followList.includes(who) || !!dm.messages[who]?.some((m) => m.senderPubkey === me);
  const answered = (who: string) =>
    messages.some((m) => m.senderPubkey === who && mine.some((a) => a.createdAt >= m.createdAt && nth(a) >= nth(m)));

  const writers = [...new Set(messages.map((m) => m.senderPubkey))].filter((who) => who !== me);
  const last = messages.reduce<DMMessage | undefined>((a, b) => (a && nth(a) > nth(b) ? a : b), undefined);
  if (!last || iKnow(last.senderPubkey) || answered(last.senderPubkey)) return [...new Set([...list, ...writers.filter(iKnow)])];
  const sure = writers.filter((who) => iKnow(who) || answered(who));
  return sure.length || !mine.length ? sure : writers;
}

/**
 * Sort by the rules what an earlier version has saved: its rooms once, and what
 * it put into ours when somebody went back to it for a while. Nothing is
 * deleted: a message that is not the room's goes to the chat with its sender,
 * and back when a message opens the room again.
 *
 * A room of this version whose id is known to be a person's by now is given
 * back here too: whom I follow, or whose profile is here.
 */
export async function settleSavedRooms(): Promise<void> {
  const me = store.getState().identity.pubkey;
  for (const { pubkey: id } of store.getState().dm.contacts.filter((c) => c.isRoom)) {
    const hasProfile = KEY_RE.test(id) && !!(await getProfile(id).catch(() => undefined));
    const { identity, dm } = store.getState();
    // Another account has signed in.
    if (!me || identity.pubkey !== me) return;
    const room = dm.contacts.find((c) => c.isRoom && c.pubkey === id);
    const messages = dm.messages[id];
    // Deleted meanwhile.
    if (!room || !messages) continue;

    const ours = room.openedAt !== undefined;
    const writers = [...new Set(messages.map((m) => m.senderPubkey))].filter((who) => who !== me);
    const isKey = hasProfile || isPersonKey(id, false) || (!ours && writers.includes(id));
    if (isKey) people.add(id);
    const keys = groupMembers(id);
    let others = (room.participants ?? []).filter((who) => KEY_RE.test(who));
    let to = id;
    if (ours) {
      if (isKey) to = idOf(others);
    } else if (isKey) {
      others = [id];
    } else if (keys?.includes(me)) {
      others = keys.filter((who) => who !== me);
    } else {
      others = peopleOf(others, messages);
      if (!KEY_RE.test(id) || others.length < 2) to = idOf(others);
    }

    const claim = KEY_RE.test(id) && !isKey ? id : undefined;
    for (const who of writers) {
      if (who === id || others.includes(who)) continue;
      store.dispatch(moveDMs({ from: id, to: who, messages: messages.filter((m) => m.senderPubkey === who), claim }));
    }
    if (ours && to === id) continue;
    const rest = to === id ? [] : messages.filter((m) => m.senderPubkey === me || others.includes(m.senderPubkey));
    if (others.length || rest.length) goOnAs(id, to, rest, others, claim);
    else store.dispatch(deleteDMConversation(id));
  }
}
