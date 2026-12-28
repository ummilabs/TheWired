/**
 * Several apps in one voice channel, each with its real key manager, joined by
 * what the relay, LiveKit and the frame cryptor do:
 *
 *  - the relay keeps a wrap for 45 s and gives it once to every device of the
 *    person it names, at once or when that device is connected again;
 *  - LiveKit tells everyone who joins and leaves;
 *  - a remote signer takes its time, and wraps queue up behind it;
 *  - the cryptor reports media it has no working key for a few times, and is
 *    then quiet for a minute (`sdkDecryptErrors.test.ts` checks the real one).
 *
 * The question is always the same: who hears whom afterwards, and how many
 * wraps did that take?
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { bytesToHex } from "@noble/hashes/utils";
import { signalTtlFor } from "@ishtarservices/core";
import type { DMMediaKeyEnvelope } from "@ishtarservices/shared-types";
import { ChannelKeyManager, FREQUENT_ASKS, PERIODIC_ROTATE_MS } from "../channelKeys";

const ROOM = "space:chan";
const WRAP_LIFE_MS = signalTtlFor("media_key") * 1000;
const RELAY_LATENCY_MS = 150;
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const D = "d".repeat(64);

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/** Runs what it is given one after the other. */
function queue() {
  let last = Promise.resolve();
  return (job: () => Promise<void>) => (last = last.then(job));
}

interface App {
  person: string;
  identity: string;
  mgr: ChannelKeyManager;
  /** The keys its cryptor has, by identity and index. It never loses one. */
  keys: Map<string, string>;
  /** The key its encoder uses. */
  mine: { idx: number; key: string };
  /** Since when the app relay is out of reach, or null. */
  goneSince: number | null;
  read: Set<number>;
  open: (w: Wrap) => void;
}
interface Wrap {
  id: number;
  at: number;
  from: string;
  to: string;
  env: DMMediaKeyEnvelope;
}

function room() {
  const apps: App[] = [];
  const stored: Wrap[] = [];
  /** Every wrap anybody made, whether it arrived or not. */
  const made: Wrap[] = [];
  let counted = 0;
  const reports = new Map<string, { n: number; at: number }>();
  /** Whether a wrap of this person gets lost on its way to the relay. */
  let loses: (from: string) => boolean = () => false;
  let quiet = false;

  const hand = (app: App) => {
    for (const w of stored) {
      if (app.goneSince !== null || w.to !== app.person || app.read.has(w.id)) continue;
      if (Date.now() - w.at >= WRAP_LIFE_MS) continue;
      app.read.add(w.id);
      app.open(w);
    }
  };
  const hears = (a: App, b: App) => a.keys.get(`${b.identity}#${b.mine.idx}`) === b.mine.key;

  /** `keys`: what this person's cryptor still has from before. `signerMs`: how
   *  long their signer takes for one request, if it is a slow one. */
  function join(person: string, opts: { device?: string; keys?: Map<string, string>; signerMs?: number } = {}): App {
    // As signingQueue and decryptQueue do it for a remote signer: one request at a
    // time, two for a wrap in either direction, and one wrap opened at a time.
    const { signerMs } = opts;
    const requests = queue();
    const wraps = queue();
    const twoRequests = async () => {
      for (let i = 0; i < 2; i++) await requests(() => wait(signerMs!));
    };
    const app: App = {
      person,
      identity: opts.device ? `${person}:${opts.device}` : person,
      keys: opts.keys ?? new Map(),
      mine: { idx: -1, key: "" },
      goneSince: null,
      read: new Set(),
      open(w) {
        const arrivedAt = Date.now();
        const hand = () => void app.mgr.onRemoteKey(w.from, w.env, arrivedAt);
        if (signerMs) void wraps(() => twoRequests().then(hand));
        else hand();
      },
      mgr: new ChannelKeyManager({
        roomName: ROOM,
        myPubkey: person,
        myDevice: opts.device,
        sink: {
          async setSenderKey(identity, bytes, idx) {
            const key = bytesToHex(bytes);
            if (identity === app.identity) app.mine = { idx, key };
            else app.keys.set(`${identity}#${idx}`, key);
          },
        },
        send: async (to, env) => {
          if (signerMs) await twoRequests();
          const wrap = { id: made.length, at: Date.now(), from: person, to, env };
          made.push(wrap);
          if (app.goneSince !== null || loses(person)) return;
          stored.push(wrap);
          setTimeout(() => apps.forEach(hand), RELAY_LATENCY_MS);
        },
      }),
    };
    const present = apps.map((o) => o.identity);
    apps.forEach((o) => void o.mgr.onParticipantJoined(app.identity));
    apps.push(app);
    void app.mgr.start(present);
    return app;
  }

  /** One second of everybody's media. */
  function talk(): void {
    for (const a of apps) {
      for (const b of apps) {
        if (a === b || hears(a, b)) continue;
        const pair = `${a.identity} ${b.identity}`;
        const seen = reports.get(pair) ?? { n: 0, at: 0 };
        if (Date.now() - seen.at > 60_000) seen.n = 0;
        if (seen.n > 5) continue;
        reports.set(pair, { n: seen.n + 1, at: Date.now() });
        a.mgr.onCannotDecrypt(b.identity);
      }
    }
  }

  return {
    join,
    leave(app: App) {
      apps.splice(apps.indexOf(app), 1);
      app.mgr.dispose();
      apps.forEach((o) => {
        o.mgr.onParticipantLeft(app.identity);
        reports.delete(`${o.identity} ${app.identity}`);
      });
    },
    async pass(ms: number) {
      for (; ms > 0; ms -= 1000) {
        await vi.advanceTimersByTimeAsync(Math.min(ms, 1000));
        if (!quiet) talk();
      }
    },
    /** The app relay is out of reach for these; LiveKit is not. */
    cutOff: (...gone: App[]) => gone.forEach((app) => (app.goneSince = Date.now())),
    back(...again: App[]) {
      for (const app of again) {
        const away = Date.now() - app.goneSince!;
        app.goneSince = null;
        hand(app);
        if (away > 30_000) app.mgr.onRelayBack(); // see appRelayGap.ts
      }
    },
    /** The same, but the app has taken the dead connection for a live one. */
    backUnnoticed(app: App) {
      app.goneSince = null;
      hand(app);
    },
    loseFrom(...people: string[]) {
      loses = (from) => people.includes(from);
    },
    /** Nobody says a word, so no cryptor reports anything. */
    silence: () => (quiet = true),
    /** Who cannot hear whom, as "a>b". */
    deaf: () =>
      apps.flatMap((a) => apps.filter((b) => a !== b && !hears(a, b)).map((b) => `${a.identity[0]}>${b.identity[0]}`)),
    /** The wraps made since the last count, as { "from>to": how many }. */
    count() {
      const by: Record<string, number> = {};
      for (const w of made.slice(counted)) by[`${w.from[0]}>${w.to[0]}`] = (by[`${w.from[0]}>${w.to[0]}`] ?? 0) + 1;
      counted = made.length;
      return by;
    },
    close: () => apps.forEach((app) => app.mgr.dispose()),
  };
}

let r: ReturnType<typeof room>;
beforeEach(() => {
  vi.useFakeTimers();
  r = room();
});
afterEach(() => {
  r.close();
  vi.useRealTimers();
});

describe("nothing goes wrong", () => {
  it("a join and a leave cost what they always did: each pair twice, and nobody answers", async () => {
    r.join(A);
    await r.pass(60_000);
    r.join(B);
    await r.pass(60_000);
    expect(r.count()).toEqual({ "a>b": 2, "b>a": 2 });
    const c = r.join(C);
    await r.pass(60_000);
    expect(r.count()).toEqual({ "a>c": 2, "b>c": 2, "c>a": 2, "c>b": 2 });
    r.leave(c);
    await r.pass(120_000);
    expect(r.count()).toEqual({ "a>b": 2, "b>a": 2 });
    expect(r.deaf()).toEqual([]);
  });

  it("somebody's 30-minute change is answered once by each of the others", async () => {
    r.join(A);
    await r.pass(600_000);
    r.join(B);
    r.join(C);
    await r.pass(60_000);
    r.count();
    await r.pass(PERIODIC_ROTATE_MS - 600_000); // A's change, not yet theirs
    expect(r.count()).toEqual({ "a>b": 2, "a>c": 2, "b>a": 1, "c>a": 1 });
    expect(r.deaf()).toEqual([]);
  });
});

describe("somebody is cut off from the app relay", () => {
  /** A and B are here, and B's 30-minute change is `ms` away (A's has been). */
  async function beforeChangeOfB(ms: number) {
    const a = r.join(A);
    await r.pass(600_000);
    r.join(B);
    await r.pass(PERIODIC_ROTATE_MS - ms);
    r.count();
    return a;
  }

  it("for 20 s: nobody hands out anything, and a key that came meanwhile is still there to read", async () => {
    const a = await beforeChangeOfB(61_000);
    r.cutOff(a);
    await r.pass(20_000);
    r.back(a);
    await r.pass(40_000);
    expect(r.count()).toEqual({});

    r.cutOff(a);
    await r.pass(20_000); // B's change comes after one of them
    expect(r.deaf()).toEqual(["a>b"]);
    r.back(a);
    await r.pass(1000);
    expect(r.deaf()).toEqual([]);
    await r.pass(120_000);
    // What B's change costs when nobody is cut off.
    expect(r.count()).toEqual({ "b>a": 2, "a>b": 1 });
  });

  it("for a minute, in which the other's key changed: they hear each other again within seconds", async () => {
    const a = await beforeChangeOfB(5000);
    r.cutOff(a);
    await r.pass(60_000);
    expect(r.deaf()).toEqual(["a>b"]);
    r.count();
    r.back(a);
    await r.pass(3000);
    expect(r.deaf()).toEqual([]);
    await r.pass(120_000);
    // A's key and its repeat, and one answer.
    expect(r.count()).toEqual({ "a>b": 2, "b>a": 1 });
  });

  it("for ten minutes, but their app did not notice: they hear each other again within five", async () => {
    const a = await beforeChangeOfB(5000);
    r.cutOff(a);
    await r.pass(600_000);
    r.backUnnoticed(a);
    await r.pass(60_000);
    expect(r.deaf()).toEqual(["a>b"]);
    await r.pass(240_000);
    expect(r.deaf()).toEqual([]);
  });

  it("for a minute, in which somebody left and everyone's key changed", async () => {
    const a = r.join(A);
    r.join(B);
    const c = r.join(C);
    await r.pass(60_000);
    r.cutOff(a);
    r.leave(c);
    await r.pass(60_000);
    expect(r.deaf()).toEqual(["a>b", "b>a"]);
    r.count();
    r.back(a);
    await r.pass(3000);
    expect(r.deaf()).toEqual([]);
    await r.pass(120_000);
    // B could not hear A either and has asked for A's key a moment ago. That
    // wrap is still there for A, so B has nothing to answer.
    expect(r.count()).toEqual({ "a>b": 2 });
  });

  it("everyone at once, as when the relay restarts: each pair twice, and nobody answers on top", async () => {
    const all = [A, B, C, D].map((person) => r.join(person));
    await r.pass(60_000);
    r.cutOff(...all);
    await r.pass(60_000);
    r.count();
    r.back(...all);
    await r.pass(120_000);
    const each = r.count();
    expect(Object.keys(each)).toHaveLength(12);
    expect(new Set(Object.values(each))).toEqual(new Set([2]));
    expect(r.deaf()).toEqual([]);
  });

  it("one of a person's two devices: the others answer the person, once", async () => {
    r.join(A);
    await r.pass(600_000);
    const desktop = r.join(B);
    r.join(B, { device: "phone" });
    await r.pass(PERIODIC_ROTATE_MS - 605_000);
    r.cutOff(desktop);
    await r.pass(60_000); // with A's change in it
    expect(r.deaf()).toEqual(["b>a"]);
    r.count();
    r.back(desktop);
    await r.pass(3000);
    expect(r.deaf()).toEqual([]);
    await r.pass(120_000);
    // The desktop hands its key to A and to its own person, twice. A and the
    // phone answer. The phone reads A's answer too and answers that; there it
    // ends, as A has just handed out its own.
    expect(r.count()).toEqual({ "b>a": 3, "b>b": 3, "a>b": 1 });
  });
});

describe("a remote signer is slow", () => {
  // Wraps wait behind it for longer than the 40 s after which a key is answered.
  // Nobody may take the answer to their own key for a new one to answer.
  const PEOPLE = [..."123456789abcdef"].map((digit) => digit.repeat(64));

  /** These many come last, all at once, and that long their signers take for each
   *  request. */
  async function comeLast(slow: number, signerMs = 1000, people = PEOPLE) {
    for (const person of people.slice(slow)) r.join(person);
    await r.pass(60_000);
    r.count();
    for (const person of people.slice(0, slow)) r.join(person, { signerMs });
  }

  it("that of one person: they hand out their key twice, get one answer from each, and that is all", async () => {
    await comeLast(1);
    await r.pass(90_000);
    expect(r.deaf()).toEqual([]);
    const each = r.count();
    for (const other of "23456789abcdef") {
      expect([each[`1>${other}`], each[`${other}>1`]], other).toEqual([2, 3]);
    }
    await r.pass(20 * 60_000);
    expect(r.count()).toEqual({});
  });

  it("those of three people: everyone hears everyone after two minutes, and it ends", async () => {
    await comeLast(3);
    await r.pass(125_000);
    expect(r.deaf()).toEqual([]);
    r.count();
    await r.pass(20 * 60_000);
    expect(r.count()).toEqual({});
  });

  it("and slower still: a key that waits for more than two minutes counts all the same", async () => {
    await comeLast(3, 2000, PEOPLE.slice(0, 12));
    await r.pass(225_000);
    expect(r.deaf()).toEqual([]);
    await r.pass(60_000);
    r.count();
    await r.pass(20 * 60_000);
    expect(r.count()).toEqual({});
  });

  it("those of everybody, with five seconds for each wrap: it takes four minutes, and it ends", async () => {
    await comeLast(10, 2500, PEOPLE.slice(0, 10));
    await r.pass(250_000);
    expect(r.deaf()).toEqual([]);
    await r.pass(110_000);
    r.count();
    await r.pass(20 * 60_000);
    expect(r.count()).toEqual({});
  });
});

describe("a key is lost on the way", () => {
  /** B was here, left, and is back with a new key 0. Nobody gets it. */
  async function comesBackUnheard() {
    const a = r.join(A);
    const b = r.join(B);
    await r.pass(60_000);
    r.leave(b);
    await r.pass(10_000);
    r.loseFrom(B);
    r.join(B, { keys: b.keys });
    expect(a.keys.has(`${B}#0`)).toBe(true); // the old one
    await r.pass(4000);
    r.loseFrom();
    expect(r.deaf()).toEqual(["a>b"]);
    r.count();
  }

  it("of somebody who left and came back: their old key 0 is not taken for the new one", async () => {
    await comesBackUnheard();
    await r.pass(43_000);
    expect(r.deaf()).toEqual(["a>b"]);
    await r.pass(3000);
    expect(r.deaf()).toEqual([]);
    await r.pass(120_000);
    expect(r.count()).toEqual({ "a>b": 1, "b>a": 1 });
  });

  it("the same while nobody talks, so that no cryptor has anything to report", async () => {
    r.silence();
    await comesBackUnheard();
    await r.pass(46_000);
    expect(r.deaf()).toEqual([]);
    expect(r.count()).toEqual({ "a>b": 1, "b>a": 1 });
  });

  it("of somebody who has long been here: the cryptor tells, and the second time asked they answer", async () => {
    r.join(A);
    await r.pass(600_000);
    r.join(B);
    await r.pass(PERIODIC_ROTATE_MS - 1000);
    r.count();
    r.loseFrom(B);
    await r.pass(10_000);
    r.loseFrom();
    expect(r.deaf()).toEqual(["a>b"]);
    await r.pass(45_000);
    expect(r.deaf()).toEqual([]);
    await r.pass(120_000);
    // Asked at once, B takes the key it has just handed out for still on its way.
    expect(r.count()).toEqual({ "b>a": 3, "a>b": 2 });
  });

  it("every time: they are asked five times, 45 s apart, and then every five minutes until it comes", async () => {
    r.loseFrom(B);
    r.join(A);
    r.join(B);
    await r.pass(4000);
    r.count();
    await r.pass(44_000);
    for (let asked = 1; asked < FREQUENT_ASKS; asked++) {
      expect(r.count()["a>b"]).toBe(1);
      await r.pass(45_000);
    }
    for (let minutes = 0; minutes < 15; minutes += 5) {
      expect(r.count()["a>b"]).toBe(1);
      await r.pass(295_000);
      expect(r.count()["a>b"]).toBeUndefined();
      await r.pass(5000);
    }
    expect(r.deaf()).toEqual(["a>b"]);
    r.loseFrom();
    await r.pass(300_000);
    expect(r.deaf()).toEqual([]);
    r.count();
    await r.pass(310_000);
    expect(r.count()).toEqual({});
  });
});
