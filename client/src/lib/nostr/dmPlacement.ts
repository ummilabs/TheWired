import {
  addressOf,
  groupMembers,
  openedBy,
  placeDM,
  roomKeyFromParticipants,
  sortDate,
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
// the rooms this account has, whose keys we know, and whom I know.

const KEY_RE = /^[0-9a-f]{64}$/;
/** How long a backlog, or the follow list, is waited for at most. */
const WAIT_MAX_MS = 10_000;

type OpenedDM = Pick<UnwrappedDM, "sender" | "tags" | "createdAt">;
type Knows = (who: string) => boolean;

/** Keys that have shown to be somebody's in this run: they signed something for
 *  us, or the person was picked by hand. */
const people = new Set<string>();

/** Keys that a message of mine in this run was addressed to alone, also when it
 *  still waits to be filed. */
const wroteTo = new Set<string>();

const rooms = () => store.getState().dm.contacts.filter((c) => c.isRoom);

/** Is this id known to be somebody's key? That another person names it in a
 *  room (`hearsay`) is enough to open no room under it. It moves no room that
 *  is there already. */
function isPersonKey(id: string, hearsay = true): boolean {
  const { identity, friendRequests, dm, events } = store.getState();
  return (
    [identity.pubkey, ...people, ...identity.followList, ...identity.knownFollowers, ...friendRequests.removedPubkeys].includes(id) ||
    identity.muteList.some((m) => m.value === id) ||
    [...friendRequests.requests, ...friendRequests.claims].some((r) => r.pubkey === id) ||
    dm.contacts.some((c) => (c.isRoom ? hearsay && c.participants?.includes(id) : c.pubkey === id && !isInDoubt(id))) ||
    !!profileCache.getCached(id) ||
    Object.values(events.entities).some((e) => e?.pubkey === id)
  );
}

/** A chat in which nothing stands but messages of mine that can be answers in a
 *  room (`DMPlace.claims`). It does not show whose key its id is. */
function isInDoubt(id: string): boolean {
  const messages = KEY_RE.test(id) ? store.getState().dm.messages[id] : undefined;
  return !!messages?.length && messages.every((m) => m.roomClaim === id);
}

/** Me, whom I follow, and whom I have written to alone. It is only asked about
 *  somebody who has signed a message. */
const iKnow: Knows = (who) => {
  const { identity, dm } = store.getState();
  const me = identity.pubkey;
  return who === me || identity.followList.includes(who) || wroteTo.has(who) || !!dm.messages[who]?.some((m) => m.senderPubkey === me);
};

/** Can an answer of mine that is addressed to the id of this room be in it?
 *  When I or somebody I know has opened it, or I have written there. */
function holdsAnswers(id: string, knows: Knows): boolean {
  const { identity, dm } = store.getState();
  const writers = (dm.messages[id] ?? []).map((m) => m.senderPubkey);
  const openers = openedBy(rooms().find((c) => c.pubkey === id) as DMRoom);
  return !isPersonKey(id, false) && (writers.includes(identity.pubkey ?? "") || (openers.length ? openers : writers).some(knows));
}

/** The conversation an opened message belongs to. Everything that carries a
 *  conversation id asks here. */
export function placeOf(dm: OpenedDM, me: string, knows = iKnow): DMPlace {
  return placeDM(
    { ...addressOf(dm, me), at: sortDate(dm.createdAt, Math.floor(Date.now() / 1000), []) },
    Object.fromEntries(rooms().map((c) => [c.pubkey, c as DMRoom])),
    (id) => isPersonKey(id) || (isInDoubt(id) && !knows(dm.sender)),
    (id) => holdsAnswers(id, knows),
  );
}

/** On a new computer the follow list can come after the messages. */
let waitedForFollows = false;
const followsAreHere = () => {
  const { followList, followListCreatedAt } = store.getState().identity;
  return waitedForFollows || followList.length > 0 || followListCreatedAt > 0;
};

/** Is the follow list not here yet, and does it depend on that where this goes? */
function needsFollows(dm: OpenedDM, me: string): boolean {
  if (followsAreHere()) return false;
  const [a, b] = [placeOf(dm, me), placeOf(dm, me, () => true)];
  return a.kind !== b.kind || a.id !== b.id;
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

/** What stands in the room `id` and stays in the chat with the person whose key
 *  that is: what they wrote before anybody in the room named them, and what I
 *  wrote to that key alone. */
const isTheirs = (id: string, people: string[]) => (m: DMMessage) =>
  (m.senderPubkey === id && !people.includes(id)) || m.roomClaim === id;

/** Somebody signed a message to me, or I wrote to this person or picked them:
 *  the key is theirs. The room that went by it goes on as the room of its
 *  people. The person is one of them if somebody in the room has named them.
 *  To be called before their chat is opened. */
export function notePerson(key: string): void {
  if (people.has(key)) return;
  people.add(key);
  const room = rooms().find((c) => c.pubkey === key);
  if (room) {
    const others = room.participants ?? [];
    const theirs = isTheirs(key, others);
    goOnAs(key, idOf(others), store.getState().dm.messages[key].filter((m) => !theirs(m)), others);
  }
  // What can have been an answer in a room was a message to them.
  const claims = store.getState().dm.messages[key]?.filter((m) => m.roomClaim === key);
  if (claims?.length) store.dispatch(moveDMs({ from: key, to: key, messages: claims }));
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
// Relays serve the newest message first. One that would open a room, or that
// may belong to a room (`DMPlace.claims`), waits until the rest has been read.

interface Waiting {
  dm: OpenedDM;
  me: string;
  file: File;
}
/** `opening`: the message is of the backlog that opens the room. */
type File = (place: DMPlace, opening?: boolean) => void;
let waiting: Waiting[] = [];

/** File a message, after what its place shows about whose key an id is. */
function put({ dm, me, file }: Waiting, place: DMPlace, opening?: boolean): void {
  const { roomTag } = addressOf(dm, me);
  // Whom I write to alone is a person. A room by that id moves first.
  if (place.kind === "person" && dm.sender === me && !place.claims) notePerson(place.id);
  // Nobody I know has opened a room by that id, so I wrote to a person there.
  if (place.kind === "room" && roomTag && roomTag !== place.id && isInDoubt(roomTag)) notePerson(roomTag);
  file(place, opening);
}

/** Would this open a room? One that is named by its people can be opened by any
 *  of its messages: they are the same people in all of them. */
const opensRoom = ({ kind, id }: DMPlace) => kind === "room" && KEY_RE.test(id) && !rooms().some((c) => c.pubkey === id);

/** Whom a message is addressed to, except me. */
const addressees = (dm: OpenedDM, me: string) => [...new Set(addressOf(dm, me).named)].filter((who) => who !== me);

/** Who says first who is in a room: I do, then the people I know, then others.
 *  Mine to one person come last: they can be answers in a room that one of the
 *  others opens. */
function rank({ dm, me }: Waiting): number {
  if (dm.sender === me) return addressees(dm, me).length > 1 ? 0 : 3;
  return iKnow(dm.sender) ? 1 : 2;
}

/** File these by rank, each rank by date. */
function fileAll(batch: Waiting[]): void {
  const here = new Set(rooms().map((c) => c.pubkey));
  const ranks = new Map(batch.map((w) => [w, rank(w)]));
  for (const w of batch.sort((a, b) => ranks.get(a)! - ranks.get(b)! || a.dm.createdAt - b.dm.createdAt)) {
    // Not marked as seen, so another account's come again when it signs in.
    if (store.getState().identity.pubkey !== w.me) continue;
    try {
      const place = placeOf(w.dm, w.me);
      put(w, place, !here.has(place.id));
    } catch {
      // A malformed message: the others are still to be filed.
    }
  }
}

/** File what waits when the backlog has been read. It takes the follow list
 *  too, because it says whom I know. While a long backlog is read, what goes to
 *  no new room is filed every ten seconds.
 *
 *  A room that I or somebody I know opens is there as soon as what has come is
 *  opened. One that only strangers open waits until the app relay has sent all
 *  it had: whoever began the room can be in the rest. */
async function fileWhenRead(batch: Waiting[]): Promise<void> {
  const end = Date.now() + WAIT_MAX_MS;
  let left = 0;
  while (batch.length) {
    const read = await decryptQueue.drained(WAIT_MAX_MS);
    // Another account has signed in.
    if (batch !== waiting) return;
    if (read && !followsAreHere() && Date.now() < end) continue;
    waitedForFollows ||= read;
    const all = read && decryptQueue.hasAll(WAIT_MAX_MS);
    // Nothing has come since the last look.
    if (read && !all && batch.length === left) continue;
    const placed = batch.splice(0).map((w) => ({ w, place: placeOf(w.dm, w.me) }));
    const opening = placed.filter(({ place }) => opensRoom(place));
    const known = new Set(opening.filter(({ w }) => read && rank(w) < 2).map(({ place }) => place.id));
    const later = new Set(opening.map(({ place }) => place.id).filter((id) => !all && !known.has(id)));
    const ready: Waiting[] = [];
    for (const { w, place } of placed) (later.has(place.id) || (!read && needsFollows(w.dm, w.me)) ? batch : ready).push(w);
    left = batch.length;
    fileAll(ready);
  }
}

/** Hand `file` the conversation of a message, now or when its backlog is read. */
export function whenPlaced(dm: OpenedDM, me: string, file: File): void {
  const to = addressees(dm, me);
  if (dm.sender === me && to.length === 1) wroteTo.add(to[0]);
  const place = placeOf(dm, me);
  const claims = place.kind === "person" && place.claims;
  if (!opensRoom(place) && !claims && !needsFollows(dm, me)) return put({ dm, me, file }, place);
  // A profile kept on this computer tells that the id is somebody's key.
  const id = claims || place.id;
  getProfile(id).then((profile) => profile && notePerson(id), () => {});
  waiting.push({ dm, me, file });
  if (waiting.length === 1) void fileWhenRead(waiting);
}

/** Another account signs in. */
export function resetPlacement(): void {
  people.clear();
  wroteTo.clear();
  waiting = [];
  waitedForFollows = false;
}

// ── Rooms saved before the rules ─────────────────────────────────────────────

/** Whom such a room keeps. Its list is the one its last message brought, so it
 *  counts when the author of that does: me, somebody I know, or somebody I have
 *  answered there. An author who is not on it did not bring it: that was a
 *  message that is gone. Otherwise the writers count for whom this holds. If
 *  there are none, it is those who wrote after me: they have what I wrote. */
function peopleOf(list: string[], messages: DMMessage[]): string[] {
  const { identity, dm } = store.getState();
  const me = identity.pubkey;
  // Dates are the sender's word, so it takes the order of arrival too.
  const arrival = new Map(dm.processedWrapIds.map((wrapId, i) => [wrapId, i]));
  const nth = (m: DMMessage) => arrival.get(m.wrapId) ?? -1;
  const mine = messages.filter((m) => m.senderPubkey === me);
  const answered = (who: string) =>
    messages.some((m) => m.senderPubkey === who && mine.some((a) => a.createdAt >= m.createdAt && nth(a) >= nth(m)));

  const writers = [...new Set(messages.map((m) => m.senderPubkey))].filter((who) => who !== me);
  const last = messages.reduce<DMMessage | undefined>((a, b) => (a && nth(a) > nth(b) ? a : b), undefined)?.senderPubkey;
  if (!last || last === me || (list.includes(last) && (iKnow(last) || answered(last)))) {
    return [...new Set([...list, ...writers.filter(iKnow)])];
  }
  const sure = writers.filter((who) => iKnow(who) || answered(who));
  return sure.length || !mine.length ? sure : writers;
}

/**
 * Sort by the rules the rooms that were saved before them, once, and whatever
 * came into ours without them, after somebody went back to an earlier version
 * for a while. Nothing is deleted: a message that is not the room's goes to the
 * chat with its sender, and back when a message opens the room again.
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
    if (isKey && !ours) people.add(id);
    const keys = groupMembers(id);
    let others = (room.participants ?? []).filter((who) => KEY_RE.test(who));
    let to = id;
    if (!ours) {
      others = isKey ? [id] : keys?.includes(me) ? keys.filter((who) => who !== me) : peopleOf(others, messages);
      if (!isKey && (!KEY_RE.test(id) || others.length < 2)) to = idOf(others);
    }

    const claim = KEY_RE.test(id) && !isKey ? id : undefined;
    for (const who of writers) {
      if (who === id || others.includes(who)) continue;
      store.dispatch(moveDMs({ from: id, to: who, messages: messages.filter((m) => m.senderPubkey === who), claim }));
    }
    if (ours) {
      if (isKey) notePerson(id);
      continue;
    }
    const rest = to === id ? [] : messages.filter((m) => m.senderPubkey === me || others.includes(m.senderPubkey));
    if (others.length || rest.length) goOnAs(id, to, rest, others, claim);
    else store.dispatch(deleteDMConversation(id));
  }
}
