// Which conversation a direct message belongs to (docs/DM_WIRE_CONTRACT.md §4).
//
// The seal proves who sent a message. Everything else is the sender's word: the
// people its `p` tags name, and the room its `g` tag names. The functions here
// say how far each of these counts, so that every app files a message in the
// same place. They keep nothing themselves: the caller hands in the rooms it
// knows, and saves the room it gets back together with the message.

import type { UnwrappedDM } from "../crypto/giftWrap";
import { roomKeyFromParticipants } from "../crypto/nip17Room";

const KEY_RE = /^[0-9a-f]{64}$/;

/** The most people a room has besides me. Each message is encrypted and sent
 *  once for every one of them; NIP-17 advises against larger groups. */
export const MAX_ROOM_OTHERS = 10;

/** An answer in a room is addressed to its people. Versions before this date
 *  address it to the room's id, and to nobody else. */
export const ROOM_ANSWERS_NAME_PEOPLE_SINCE = Date.UTC(2027, 5, 1) / 1000;

/** What an app keeps about a conversation of several people. */
export interface DMRoom {
  /** Everybody but me. This list says who may write here and who gets an
   *  answer, not the last message. */
  participants: string[];
  subject?: string;
  /** The date of the message `subject` came with. */
  subjectAt?: number;
  /** When it began here: the date of the message that opened it, or of an older
   *  one of mine that names its people. */
  openedAt?: number;
  /** For each person when they came into the room, and who named them. Absent
   *  for people who were noted before this was. */
  since?: Record<string, { at: number; by: string }>;
  /** Everybody but me who has written here. Absent when nobody kept track. */
  writers?: string[];
}

/** The room that goes by this id. Ids are other people's strings, so only an
 *  entry of the record itself counts. */
export function roomOf(rooms: Readonly<Record<string, DMRoom>>, id: string): DMRoom | undefined {
  return Object.prototype.hasOwnProperty.call(rooms, id) ? rooms[id] : undefined;
}

/** The people whose keys an id is made of (`roomKeyFromParticipants`), me
 *  included; null for an id that is not made of keys. */
export function groupMembers(id: string): string[] | null {
  const keys = id.split(",");
  return keys.length > 1 && keys.every((key) => KEY_RE.test(key)) ? keys : null;
}

/** What a message says about where it belongs. */
export interface DMAddress {
  me: string;
  /** The key that signed the seal. */
  sender: string;
  /** Its `p` tags. The sender may be among them. */
  named: readonly string[];
  /** Its `g` tag. */
  roomTag?: string;
  /** Its date. */
  at: number;
}

/** The address an opened message carries. */
export function addressOf(dm: Pick<UnwrappedDM, "sender" | "tags" | "createdAt">, me: string): DMAddress {
  const values = (name: string) => dm.tags.filter((t) => t[0] === name && t[1]).map((t) => t[1]);
  return { me, sender: dm.sender, named: values("p"), roomTag: values("g")[0], at: dm.createdAt };
}

export type DMPlace =
  /** The chat with one person. `claims` is a room the message may belong to:
   *  - one it named although its sender is not in there. It moves once a member
   *    names them;
   *  - the id of this chat itself, for a message of mine that can be an answer
   *    in a room which is not here yet. When I or somebody I know opens that
   *    room, the chat becomes it. */
  | { kind: "person"; id: string; claims?: string }
  /** `names`: the people this message shows in the room, except me. None for an
   *  answer of mine that is addressed to the room's id. */
  | { kind: "room"; id: string; names: string[] };

/**
 * Where a message belongs.
 *
 *  - It names nobody but me, or not even me: the chat with its sender. One of
 *    mine that names one person: the chat with that person, whatever goes by
 *    their key here. It shows that the key is theirs, so the caller gives a
 *    room of that id its other id first (rule 8). Only one from before
 *    `ROOM_ANSWERS_NAME_PEOPLE_SINCE` can be an answer in the room of that id.
 *  - It names several people: the room of exactly these people. The id is made
 *    of their keys, so a `g` tag can only repeat it.
 *  - It names several people and a random id. A room I know by that id takes
 *    what its members and I write; from anybody else it is a chat with them. An
 *    id I do not know opens a room, unless it is somebody's key.
 *
 * `isPerson` tells whether an id is known to be somebody's key. A random id
 * looks just like one, so nothing in the id itself can tell. `holdsAnswers`
 * tells whether answers of mine to a room's id can be in this room (rule 2).
 * Without it none are.
 */
export function placeDM(
  msg: DMAddress,
  rooms: Readonly<Record<string, DMRoom>>,
  isPerson: (id: string) => boolean,
  holdsAnswers: (id: string) => boolean = () => false,
): DMPlace {
  const { me } = msg;
  const sender = msg.sender.toLowerCase();
  const mine = sender === me;
  const named = msg.named.map((p) => String(p).toLowerCase()).filter((p) => KEY_RE.test(p));
  if (!mine && !named.includes(me)) return { kind: "person", id: sender };

  const names = [...new Set([sender, ...named])].filter((p) => p !== me);
  if (names.length < 2) {
    const id = names[0] ?? me;
    if (!mine || id === me || msg.at >= ROOM_ANSWERS_NAME_PEOPLE_SINCE) return { kind: "person", id };
    // It says nothing about who is in the room.
    if (roomOf(rooms, id)) return holdsAnswers(id) ? { kind: "room", id, names: [] } : { kind: "person", id };
    return isPerson(id) ? { kind: "person", id } : { kind: "person", id, claims: id };
  }

  const tag = msg.roomTag && KEY_RE.test(msg.roomTag) ? msg.roomTag : undefined;
  const room = tag && roomOf(rooms, tag);
  if (tag && room) {
    return mine || room.participants.includes(sender)
      ? { kind: "room", id: tag, names }
      : { kind: "person", id: sender, claims: tag };
  }
  if (!mine && names.length > MAX_ROOM_OTHERS) return { kind: "person", id: sender };
  const opens = tag && tag !== me && !names.includes(tag) && !isPerson(tag);
  return { kind: "room", id: opens ? tag : roomKeyFromParticipants([me, ...names]), names };
}

/** A message in a room, as far as it says something about the room. */
export interface DMRoomMessage {
  me: string;
  /** Who sent it. */
  by: string;
  /** Whom it shows in the room (`DMPlace.names`). */
  names: readonly string[];
  subject?: string;
  at: number;
  /** It is of the backlog that opened the room, so it can be older than what
   *  was filed before it. */
  opening?: boolean;
}

/**
 * The room after a message in it, or the room a message opens. It is the same
 * object when the message tells nothing new.
 *
 * People only ever join: no message can put somebody out. Who is in a room (up
 * to the limit) and what it is called come out the same in whatever order the
 * messages arrive.
 *
 * What somebody else writes in a room that is here already dates nothing back:
 * whoever it names joins after the room began, so that it always shows. An
 * older message of mine does date it back, and so does one of the backlog that
 * opened the room. One that names nobody does not: who was there is not known.
 */
export function roomAfter(room: DMRoom | undefined, msg: DMRoomMessage): DMRoom {
  const { me, by, names, subject, at } = msg;
  const participants = [...(room?.participants ?? [])];
  const since = { ...room?.since };
  const datesBack = !room || (names.length > 0 && (by === me || !!msg.opening));
  const openedAt = datesBack ? Math.min(room?.openedAt ?? at, at) : (room.openedAt ?? at);
  const joinedAt = datesBack ? at : Math.max(at, openedAt + 1);
  let news = !room;

  for (const who of names) {
    const first = since[who];
    if (!participants.includes(who)) {
      // Nobody makes a room so large that I could not answer in it, nor do two
      // of my devices together.
      if (room && participants.length >= MAX_ROOM_OTHERS) continue;
      participants.push(who);
    } else if (
      !datesBack ||
      !first ||
      at > first.at ||
      // How somebody came in is for others to say, unless they opened the room.
      (by === who && at > openedAt) ||
      // Their first message can be of the same second as the one that names them.
      (at === first.at && (first.by !== who || by === who))
    ) {
      continue;
    }
    since[who] = { at: joinedAt, by };
    news = true;
  }

  const next: DMRoom = { ...room, participants, since, openedAt };
  const writers = room ? room.writers : [];
  if (writers && by !== me && !writers.includes(by)) {
    next.writers = [...writers, by];
    news = true;
  } else if (writers) {
    next.writers = writers;
  }
  if (subject && at >= (room?.subjectAt ?? 0) && (subject !== room?.subject || at !== room?.subjectAt)) {
    next.subject = subject;
    next.subjectAt = at;
    news = true;
  }
  return room && !news && openedAt === room.openedAt ? room : next;
}

/** Who opened a room: whoever sent the message it began with. Nobody for a room
 *  that was noted before `since` was. */
export function openedBy({ since, openedAt }: DMRoom): string[] {
  return [...new Set(Object.values(since ?? {}).filter((s) => s.at === openedAt).map((s) => s.by))];
}

/** The room with no more people than an answer can go to. Left out are those
 *  who joined last; the ones it opened with stay, however many they are. */
export function fitRoom<T extends DMRoom>(room: T): T {
  const { participants, since = {}, openedAt = Infinity } = room;
  const joined = participants.filter((p) => since[p]?.at > openedAt).sort((a, b) => since[a].at - since[b].at);
  const gone = joined.slice(Math.max(0, MAX_ROOM_OTHERS - participants.length + joined.length));
  if (!gone.length) return room;
  return {
    ...room,
    participants: participants.filter((p) => !gone.includes(p)),
    since: Object.fromEntries(Object.entries(since).filter(([p]) => !gone.includes(p))),
  };
}

/** Somebody brought people into a room that was there already. */
export interface DMRoomAdded {
  at: number;
  by: string;
  who: string[];
}

/** Who joined a room later, oldest first. The people it opened with were there
 *  from the start. Somebody of whom only their own word is here joined without
 *  our seeing how. */
export function addedLater(room: DMRoom): DMRoomAdded[] {
  const added: DMRoomAdded[] = [];
  for (const [who, { at, by }] of Object.entries(room.since ?? {})) {
    if (by === who || at <= (room.openedAt ?? Infinity)) continue;
    const same = added.find((a) => a.at === at && a.by === by);
    if (same) same.who.push(who);
    else added.push({ at, by, who: [who] });
  }
  return added.sort((a, b) => a.at - b.at);
}

/** How far ahead of ours another clock may be, in seconds. */
export const CLOCK_SLACK_SEC = 120;
/** Messages that arrived within this time of each other may be one backlog. */
const BACKLOG_SEC = 600;

/**
 * The date a message is sorted by. That is the date it carries, unless this is
 * further ahead than clocks differ: then it is the time it arrived, or it would
 * stay below everything that is written after it.
 *
 * When it is our own clock that is slow, a whole backlog can be ahead, and the
 * newest message of it comes first. So a message never goes below one that is
 * `here` already and was sent after it. Among equal dates `sentAt`, the date a
 * message came with, decides.
 */
export function sortDate(
  sentAt: number,
  now: number,
  here: readonly { createdAt: number; sentAt?: number }[],
): number {
  if (sentAt >= 0 && sentAt <= now + CLOCK_SLACK_SEC) return sentAt;
  let at = now;
  for (const m of here) {
    if (m.sentAt !== undefined && m.sentAt > sentAt && m.createdAt > now - BACKLOG_SEC) at = Math.min(at, m.createdAt);
  }
  return at;
}
