import { describe, it, expect } from "vitest";
import {
  addedLater,
  fitRoom,
  groupMembers,
  openedBy,
  placeDM,
  roomAfter,
  roomOf,
  sortDate,
  CLOCK_SLACK_SEC,
  MAX_ROOM_OTHERS,
  ROOM_ANSWERS_NAME_PEOPLE_SINCE,
  type DMPlace,
  type DMRoom,
  type DMRoomMessage,
} from "../dmConversation";
import { roomKeyFromParticipants } from "../../crypto/nip17Room";

const key = (c: string) => c.repeat(64);
const ME = key("0");
const ANN = key("a");
const BEN = key("b");
const CAT = key("c");
const DAN = key("d");
/** A random id, as an app makes one for a new room. */
const ROOM = key("9");

const person = (id: string, claims?: string): DMPlace => ({ kind: "person", id, ...(claims && { claims }) });
const room = (id: string, ...names: string[]): DMPlace => ({ kind: "room", id, names });
const peopleOf = (...others: string[]) => roomKeyFromParticipants([ME, ...others]);

const nobody = () => false;
/** Ann and Ben are in a room with me. */
const rooms = { [ROOM]: { participants: [ANN, BEN] } };

interface Case {
  title: string;
  from: string;
  to: string[];
  g?: string;
  rooms?: Record<string, DMRoom>;
  isPerson?: (id: string) => boolean;
  holdsAnswers?: (id: string) => boolean;
  at?: number;
  place: DMPlace;
}

const place = (c: Case) =>
  placeDM(
    { me: ME, sender: c.from, named: c.to, roomTag: c.g, at: c.at ?? ROOM_ANSWERS_NAME_PEOPLE_SINCE },
    c.rooms ?? {},
    c.isPerson ?? nobody,
    c.holdsAnswers,
  );
const OLD = ROOM_ANSWERS_NAME_PEOPLE_SINCE - 1;

describe("placeDM: a message between two people", () => {
  it.each<Case>([
    { title: "to me: the chat with its sender", from: ANN, to: [ME], place: person(ANN) },
    { title: "from me: the chat with whom I named", from: ME, to: [ANN], place: person(ANN) },
    { title: "from me to me: my notes", from: ME, to: [ME], place: person(ME) },
    { title: "from me to nobody: my notes", from: ME, to: [], place: person(ME) },
    { title: "names nobody: the chat with its sender", from: ANN, to: [], place: person(ANN) },
    { title: "names others but not me: the chat with its sender", from: ANN, to: [BEN, CAT], g: ROOM, place: person(ANN) },
    { title: "the sender names themselves too", from: ANN, to: [ANN, ME], place: person(ANN) },
    { title: "a g tag changes nothing", from: ANN, to: [ME], g: ROOM, place: person(ANN) },
    { title: "nor does the id of a room I know", from: ANN, to: [ME], g: ROOM, rooms, place: person(ANN) },
    { title: "nor somebody's key", from: ANN, to: [ME], g: BEN, place: person(ANN) },
    { title: "nor my own key", from: ANN, to: [ME], g: ME, place: person(ANN) },
    { title: "nor a tag on my own message", from: ME, to: [ANN], g: ROOM, rooms, place: person(ANN) },
    { title: "a key in capitals is the same key", from: ANN.toUpperCase(), to: [ME.toUpperCase()], place: person(ANN) },
    { title: "what is no key names nobody", from: ANN, to: [ME, "ben", "", "constructor"], place: person(ANN) },
  ])("$title", (c) => {
    expect(place(c)).toEqual(c.place);
  });
});

describe("placeDM: a message among several people", () => {
  const ALL = peopleOf(ANN, BEN);

  it.each<Case>([
    { title: "is in the room of these people", from: ANN, to: [ME, BEN], place: room(ALL, ANN, BEN) },
    { title: "whoever of them wrote it", from: BEN, to: [ANN, ME], place: room(ALL, BEN, ANN) },
    { title: "me included", from: ME, to: [BEN, ANN], place: room(ALL, BEN, ANN) },
    { title: "a g tag of their keys repeats it", from: ANN, to: [ME, BEN], g: ALL, place: room(ALL, ANN, BEN) },
    {
      title: "a g tag of other keys says nothing",
      from: CAT,
      to: [ME, DAN],
      g: ALL,
      rooms: { [ALL]: { participants: [ANN, BEN] } },
      place: room(peopleOf(CAT, DAN), CAT, DAN),
    },
    { title: "a random id opens a room", from: ANN, to: [ME, BEN], g: ROOM, place: room(ROOM, ANN, BEN) },
    { title: "from me too", from: ME, to: [ANN, BEN], g: ROOM, place: room(ROOM, ANN, BEN) },
    { title: "an id that is my key opens none", from: ANN, to: [ME, BEN], g: ME, place: room(ALL, ANN, BEN) },
    { title: "nor the key of somebody it names", from: ANN, to: [ME, BEN], g: BEN, place: room(ALL, ANN, BEN) },
    { title: "nor its sender's", from: ANN, to: [ME, BEN], g: ANN, place: room(ALL, ANN, BEN) },
    {
      title: "nor the key of anybody I know",
      from: ANN,
      to: [ME, BEN],
      g: CAT,
      isPerson: (id) => id === CAT,
      place: room(ALL, ANN, BEN),
    },
    ...["room-1", "constructor", "__proto__", "", key("A"), "9".repeat(63), `${ROOM} `, `${ANN},${key("A")}`].map(
      (g): Case => ({ title: `nor does "${g.slice(0, 12)}"`, from: ANN, to: [ME, BEN], g, place: room(ALL, ANN, BEN) }),
    ),
  ])("$title", (c) => {
    expect(place(c)).toEqual(c.place);
  });
});

describe("placeDM: one of mine from before 2027-06-01, to a key that no room goes by", () => {
  it.each<Case>([
    { title: "can be an answer in a room that comes later", from: ME, to: [ROOM], place: person(ROOM, ROOM) },
    { title: "but not when the key is somebody's", from: ME, to: [ANN], isPerson: (id) => id === ANN, place: person(ANN) },
    { title: "nor when it names several people", from: ME, to: [ANN, BEN], g: ROOM, place: room(ROOM, ANN, BEN) },
    { title: "nor when somebody else sent it", from: ANN, to: [ME], place: person(ANN) },
  ])("$title", (c) => {
    expect(place({ at: OLD, ...c })).toEqual(c.place);
  });
});

describe("placeDM: a room I know", () => {
  it.each<Case>([
    { title: "takes what a member writes", from: BEN, to: [ME, ANN], g: ROOM, place: room(ROOM, BEN, ANN) },
    { title: "and what I write", from: ME, to: [ANN, BEN], g: ROOM, place: room(ROOM, ANN, BEN) },
    { title: "also when a member names somebody new", from: ANN, to: [ME, BEN, CAT], g: ROOM, place: room(ROOM, ANN, BEN, CAT) },
    { title: "also when a member names fewer people", from: ANN, to: [ME, CAT], g: ROOM, place: room(ROOM, ANN, CAT) },
    { title: "from anybody else it is a chat with them", from: CAT, to: [ME, ANN, BEN], g: ROOM, place: person(CAT, ROOM) },
    { title: "but not what I write to one person alone, whatever goes by their key", from: ME, to: [ROOM], place: person(ROOM) },
    { title: "nor with its g tag", from: ME, to: [ROOM], g: ROOM, place: person(ROOM) },
    { title: "nor one from before 2027-06-01, where no answers can be in it", from: ME, to: [ROOM], at: OLD, place: person(ROOM) },
    {
      title: "takes one from before 2027-06-01 that is addressed to its id, where answers can be in it",
      from: ME,
      to: [ROOM],
      at: OLD,
      holdsAnswers: (id) => id === ROOM,
      place: room(ROOM),
    },
    { title: "but none from after that", from: ME, to: [ROOM], holdsAnswers: () => true, place: person(ROOM) },
    { title: "nor anybody else's", from: ANN, to: [ROOM], at: OLD, holdsAnswers: () => true, place: person(ANN) },
    { title: "nor my notes", from: ME, to: [ME], at: OLD, holdsAnswers: () => true, place: person(ME) },
  ])("$title", (c) => {
    expect(place({ rooms, ...c })).toEqual(c.place);
  });

  it("in any order of any messages, one of mine is with the one it names, or in the room it means", () => {
    // The same numbers in every run (mulberry32).
    let seed = 1;
    const random = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const people = [ME, ANN, BEN, CAT, DAN];
    const ids = [ROOM, key("8")];
    const tags = [undefined, ...ids, ANN, ME, peopleOf(ANN, BEN)];
    let inRooms = 0;
    for (let run = 0; run < 2000; run++) {
      const known: Record<string, DMRoom> = {};
      for (let i = 0; i < 8; i++) {
        const c = { from: people[random(5)], to: people.filter(() => random(2)), g: tags[random(tags.length)], at: OLD + random(3) };
        const where = place({ title: "", ...c, rooms: known, isPerson: (id) => people.includes(id), place: person(ME) });
        if (where.kind === "room") known[where.id] = roomAfter(known[where.id], { me: ME, by: c.from, names: where.names, at: c.at });
        if (c.from !== ME) continue;
        const named = c.to.filter((p) => p !== ME);
        if (where.kind === "person") {
          expect([where.id]).toEqual(named.length ? named : [ME]);
          continue;
        }
        inRooms++;
        expect(named.length).toBeGreaterThan(1);
        expect([peopleOf(...named), ...ids.filter((id) => id === c.g)]).toContain(where.id);
        expect(known[where.id].participants).toEqual(expect.arrayContaining(named));
        // Only a room with an id of its own can have more people than it names.
        if (where.id.includes(",")) expect(known[where.id].participants).toHaveLength(named.length);
      }
    }
    expect(inRooms).toBeGreaterThan(1000);
  });

  it("goes by its own id only, never by one that every object answers to", () => {
    expect(roomOf(rooms, ROOM)).toBe(rooms[ROOM]);
    expect(roomOf(rooms, "constructor")).toBeUndefined();
    expect(roomOf(rooms, "__proto__")).toBeUndefined();
  });
});

describe("placeDM: how many people a room can have", () => {
  const crowd = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(64, "0")).filter((p) => p !== ME);
  const most = crowd(MAX_ROOM_OTHERS); // with Ann exactly as many as fit

  it("as many as I can answer", () => {
    expect(most).toHaveLength(MAX_ROOM_OTHERS - 1);
    expect(place({ title: "", from: ANN, to: [ME, ...most], place: person(ANN) }).kind).toBe("room");
  });

  it("a message that names more is a chat with its sender, with or without a g tag", () => {
    for (const g of [undefined, ROOM]) {
      expect(place({ title: "", from: ANN, to: [ME, ...most, BEN], g, place: person(ANN) })).toEqual(person(ANN));
    }
  });

  it("one of mine stays with the people I wrote to", () => {
    const { kind, id } = place({ title: "", from: ME, to: [...most, ANN, BEN], place: person(ME) });
    expect({ kind, id }).toEqual({ kind: "room", id: peopleOf(...most, ANN, BEN) });
  });

  it("nobody else can fill a room beyond that", () => {
    const opened = roomAfter(undefined, { me: ME, by: ANN, names: [ANN, BEN], at: 1 });
    const full = roomAfter(opened, { me: ME, by: ANN, names: [ANN, ...crowd(500)], at: 2 });
    expect(full.participants).toHaveLength(MAX_ROOM_OTHERS);
    expect(full.participants.slice(0, 2)).toEqual([ANN, BEN]);
    expect(Object.keys(full.since!)).toHaveLength(MAX_ROOM_OTHERS);
  });

  it("nor do I, from several devices", () => {
    const opened = roomAfter(undefined, { me: ME, by: ME, names: [ANN, BEN], at: 1 });
    const here = roomAfter(opened, { me: ME, by: ME, names: [ANN, ...crowd(7)], at: 2 });
    const there = roomAfter(here, { me: ME, by: ME, names: [ANN, CAT, ...crowd(20)], at: 3 });
    expect(there.participants).toEqual([ANN, BEN, ...crowd(7), CAT, ...crowd(20).slice(6)].slice(0, MAX_ROOM_OTHERS));
  });

  it("a stored list that is longer leaves out who joined last", () => {
    const r = roomAfter(undefined, { me: ME, by: ANN, names: [ANN, BEN], at: 1 });
    const late = crowd(13);
    r.participants.push(...late);
    late.forEach((p, i) => (r.since![p] = { at: 90 - i, by: ME }));
    const fits = fitRoom({ ...r, id: "kept" });
    expect(fits.participants).toEqual([ANN, BEN, ...late.slice(-8)]);
    expect(Object.keys(fits.since!).sort()).toEqual([...fits.participants].sort());
    expect(fits.id).toBe("kept");
  });

  it("but never somebody it opened with, or was stored with before that was noted", () => {
    const mine = roomAfter(undefined, { me: ME, by: ME, names: [ANN, BEN, ...crowd(14)], at: 1 });
    expect(mine.participants).toHaveLength(15);
    for (const r of [mine, { participants: crowd(14), openedAt: 1 }, { participants: crowd(14) }]) expect(fitRoom(r)).toBe(r);
  });
});

describe("groupMembers", () => {
  it("reads the people back from an id made of their keys", () => {
    expect(groupMembers(peopleOf(ANN, BEN))).toEqual([ME, ANN, BEN]);
  });
  it("is null for any other id", () => {
    for (const id of [ROOM, "", ",", "a,b", `${ANN},`, `${ANN},ben`]) expect(groupMembers(id)).toBeNull();
  });
});

describe("roomAfter", () => {
  const says = (by: string, names: string[], at: number, subject?: string): DMRoomMessage => ({
    me: ME,
    by,
    names: by === ME ? names : [by, ...names],
    at,
    subject,
  });
  const after = (...messages: DMRoomMessage[]) =>
    messages.reduce<DMRoom | undefined>((r, m) => roomAfter(r, m), undefined)!;

  /** Every order in which these can arrive. */
  function orders<T>(items: T[]): T[][] {
    if (items.length < 2) return [items];
    return items.flatMap((item, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
  }
  /** What does not depend on the order: the lists are sets. */
  const settled = (r: DMRoom) => ({ ...r, participants: [...r.participants].sort(), writers: [...r.writers!].sort() });

  it("opens with everybody the first message shows", () => {
    expect(after(says(ANN, [BEN], 5, "Trip"))).toEqual({
      participants: [ANN, BEN],
      since: { [ANN]: { at: 5, by: ANN }, [BEN]: { at: 5, by: ANN } },
      openedAt: 5,
      subject: "Trip",
      subjectAt: 5,
      writers: [ANN],
    });
  });

  it("takes in whom a member names, and lets nobody go", () => {
    const r = after(says(ANN, [BEN], 1), says(BEN, [ANN, CAT], 2), says(ANN, [], 3));
    expect(r.participants).toEqual([ANN, BEN, CAT]);
    expect(r.since![CAT]).toEqual({ at: 2, by: BEN });
  });

  it("dates nothing back for what others write", () => {
    const r = after(says(ANN, [BEN], 100), says(BEN, [ANN, CAT], 50));
    expect(r.openedAt).toBe(100);
    expect(addedLater(r)).toEqual([{ at: 101, by: BEN, who: [CAT] }]);
    expect(roomAfter(r, says(ANN, [BEN, CAT], 40))).toBe(r);
    expect(roomAfter(r, says(BEN, [ANN, CAT], 100))).toBe(r);
    expect(addedLater(after(says(ANN, [BEN], 100), says(BEN, [CAT], 100)))).toEqual([{ at: 101, by: BEN, who: [CAT] }]);
  });

  it("goes back to what I wrote before", () => {
    const r = after(says(ANN, [BEN], 100), says(BEN, [ANN, CAT], 120), says(ME, [ANN, BEN, CAT], 50));
    expect(r.openedAt).toBe(50);
    expect(addedLater(r)).toEqual([]);
    expect(roomAfter(r, says(ME, [ANN, BEN, CAT], 60))).toBe(r);
  });

  it("does not go back to an answer of mine that names nobody", () => {
    const opened = after(says(ANN, [BEN], 100));
    expect(roomAfter(opened, says(ME, [], 50))).toBe(opened);
    expect(roomAfter(opened, { ...says(ME, [], 50), opening: true })).toBe(opened);
    expect(addedLater(opened)).toEqual([]);
  });

  it("is the same in whatever order the messages arrive, with those of a backlog that opens it", () => {
    const messages = [
      says(ME, [ANN, BEN], 1, "Trip"),
      says(ANN, [BEN], 2),
      says(ANN, [BEN, CAT], 4, "Road trip"),
      says(CAT, [ANN, BEN], 4),
      says(BEN, [ANN], 6),
    ];
    const all = orders(messages).map((order) => settled(after(...order.map((m) => ({ ...m, opening: true })))));
    expect(all).toHaveLength(120);
    for (const r of all) expect(r).toEqual(all[0]);
    expect(all[0]).toMatchObject({
      participants: [ANN, BEN, CAT],
      openedAt: 1,
      subject: "Road trip",
      since: { [CAT]: { at: 4, by: ANN } },
    });
    // One by one, it has the same people and the same title.
    for (const { participants, subject } of orders(messages).map((order) => settled(after(...order)))) {
      expect([participants, subject]).toEqual([[ANN, BEN, CAT], "Road trip"]);
    }
  });

  it("is the same object when a message tells nothing new", () => {
    const r = after(says(ANN, [BEN], 1, "Trip"), says(BEN, [ANN], 2));
    expect(roomAfter(r, says(BEN, [ANN], 9))).toBe(r);
    expect(roomAfter(r, says(ME, [], 9))).toBe(r);
    expect(roomAfter(r, says(ANN, [BEN], 1, "Trip"))).toBe(r);
  });

  it("does not change what it was given", () => {
    const r = after(says(ANN, [BEN], 5));
    const before = JSON.parse(JSON.stringify(r));
    roomAfter(r, says(BEN, [CAT], 2, "Trip"));
    expect(r).toEqual(before);
  });

  it("claims no dates for people who were noted without one", () => {
    const old: DMRoom = { participants: [ANN, BEN], openedAt: 10 };
    const r = roomAfter(old, says(ANN, [BEN, CAT], 12));
    expect(r.since).toEqual({ [CAT]: { at: 12, by: ANN } });
    expect(r.writers).toBeUndefined();
    expect(addedLater(r)).toEqual([{ at: 12, by: ANN, who: [CAT] }]);
  });
});

describe("openedBy", () => {
  const says = (by: string, names: string[], at: number) => ({ me: ME, by, names, at });

  it("is who sent the message the room began with", () => {
    const opened = roomAfter(undefined, says(ANN, [ANN, BEN], 5));
    expect(openedBy(opened)).toEqual([ANN]);
    // Whoever joins later has not opened it, whatever date the message carries.
    const later = roomAfter(roomAfter(opened, says(BEN, [BEN, ANN, CAT], 5)), says(CAT, [CAT, ANN, DAN], 1));
    expect(openedBy(later)).toEqual([ANN]);
    expect(openedBy(roomAfter(later, says(ME, [ANN, BEN], 3)))).toEqual([ME]);
    expect(openedBy(roomAfter(opened, { ...says(BEN, [BEN, ANN], 2), opening: true }))).toEqual([BEN]);
  });

  it("is nobody where that was not noted", () => {
    expect(openedBy({ participants: [ANN, BEN] })).toEqual([]);
    expect(openedBy({ participants: [ANN, BEN, CAT], openedAt: 5, since: { [CAT]: { at: 9, by: ANN } } })).toEqual([]);
  });
});

describe("addedLater", () => {
  const opened = roomAfter(undefined, { me: ME, by: ANN, names: [ANN, BEN], at: 1 });

  it("is nobody while a room has the people it opened with", () => {
    expect(addedLater(opened)).toEqual([]);
    expect(addedLater({ participants: [ANN, BEN] })).toEqual([]);
  });

  it("names those who joined, with whoever brought them, oldest first", () => {
    const [EVA, FAY] = [key("e"), key("f")];
    let r = roomAfter(opened, { me: ME, by: ME, names: [ANN, BEN, FAY], at: 9 });
    r = roomAfter(r, { me: ME, by: BEN, names: [BEN, CAT, DAN], at: 4 });
    r = roomAfter(r, { me: ME, by: EVA, names: [EVA], at: 6 });
    expect(addedLater(r)).toEqual([
      { at: 4, by: BEN, who: [CAT, DAN] },
      { at: 9, by: ME, who: [FAY] },
    ]);
  });
});

describe("sortDate", () => {
  const NOW = 1_800_000_000;

  it("is the date a message carries, up to as far ahead as clocks differ", () => {
    for (const at of [0, 1, NOW - 9_000_000, NOW, NOW + CLOCK_SLACK_SEC]) expect(sortDate(at, NOW, [])).toBe(at);
  });

  it("is the time of arrival for one further ahead, or for no date at all", () => {
    for (const at of [NOW + CLOCK_SLACK_SEC + 1, NOW * 1000, Infinity, NaN, -1]) expect(sortDate(at, NOW, [])).toBe(NOW);
  });

  it("does not put a message below one that was sent after it and came first", () => {
    const here = [
      { createdAt: NOW - 3, sentAt: NOW + 9_000 },
      { createdAt: NOW - 2, sentAt: NOW + 5_000 },
    ];
    expect(sortDate(NOW + 7_000, NOW, here)).toBe(NOW - 3);
    expect(sortDate(NOW + 9_500, NOW, here)).toBe(NOW);
    expect(sortDate(NOW + 1_000, NOW, here)).toBe(NOW - 3);
  });

  it("looks only at what came in just now, and at dates that were ahead", () => {
    expect(sortDate(NOW + 1_000, NOW, [{ createdAt: NOW - 86_400, sentAt: NOW + 9_000 }, { createdAt: NOW - 5 }])).toBe(NOW);
  });
});
