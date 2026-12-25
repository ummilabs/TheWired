import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { BunkerSigner } from "nostr-tools/nip46";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "../../../types/nostr";

type Unsigned = Omit<NostrEvent, "id" | "sig">;
const sign = async (u: Unsigned): Promise<NostrEvent> => ({ ...u, id: "auth-" + u.tags[1][1], sig: "f".repeat(128) });
/** Every call is one question to the person: a prompt in the extension or in the bunker. */
const signEvent = vi.fn(sign);
let signer = { signEvent };
vi.mock("../loginFlow", () => ({ getSigner: () => signer }));
vi.mock("../../../store", () => ({ store: { getState: () => ({ identity: { pubkey: "a".repeat(64) } }) } }));

import { nameFailure } from "../nip46Signer";
import { relayManager } from "../relayManager";
import { RelayConnection } from "../relayConnection";
import { StormDetector } from "../reconnect";
import { RECONNECT, SEARCH_RELAY } from "../constants";
import { createGroup } from "../../../features/spaces/e2ee/relayGroupCheck";

/** A relay that keeps some reads back until we sign in, and a person who does
 *  not want to: they are asked once, and not again until they say so. */

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  sent: unknown[][] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    sockets.push(this);
  }
  /** Set: the relay refuses gift wraps and every event until an AUTH was accepted. */
  gated = false;
  /** Set: an AUTH never does. The relay "refuses" the read again, or "rejects"
   *  the AUTH, and sends a new challenge along each time. */
  stubborn?: "refuses" | "rejects";
  signedIn = false;
  send(data: string) {
    const frame = JSON.parse(data) as unknown[];
    this.sent.push(frame);
    if (!this.gated) return;
    if (this.stubborn) return this.nag(frame);
    if (frame[0] === "AUTH") {
      this.signedIn = true;
      this.answer(["OK", (frame[1] as NostrEvent).id, true, ""]);
    } else if (frame[0] === "REQ") {
      const wantsWraps = (frame[2] as { kinds?: number[] }).kinds?.includes(1059);
      this.answer(wantsWraps && !this.signedIn ? ["CLOSED", frame[1], "auth-required: not yours"] : ["EOSE", frame[1]]);
    } else if (frame[0] === "EVENT") {
      this.answer(["OK", (frame[1] as NostrEvent).id, this.signedIn, this.signedIn ? "" : SIGN_IN_FIRST]);
    }
  }
  private nag([type, arg]: unknown[]) {
    const again = ["AUTH", `again-${this.sent.length}`];
    if (type === "AUTH" && this.stubborn === "refuses") this.answer(["OK", (arg as NostrEvent).id, true, ""]);
    else if (type === "AUTH") setTimeout(() => [["OK", (arg as NostrEvent).id, false, "auth-required: no"], again].forEach((f) => this.receive(f)), 100);
    else if (type === "REQ") setTimeout(() => [again, ["CLOSED", arg, "auth-required: no"]].forEach((f) => this.receive(f)), 100);
  }
  /** Never while send() is still running, like a real socket. */
  private answer(frame: unknown[]) { queueMicrotask(() => this.receive(frame)); }
  close() { this.readyState = MockWebSocket.CLOSED; }
  open() { this.readyState = MockWebSocket.OPEN; this.onopen?.(); }
  drop() { this.readyState = MockWebSocket.CLOSED; this.onclose?.(); }
  receive(frame: unknown[]) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  /** How often a sub's REQ went out on this socket. */
  reqs(subId: string) { return this.sent.filter((f) => f[0] === "REQ" && f[1] === subId).length; }
  count(type: string) { return this.sent.filter((f) => f[0] === type).length; }
}
let sockets: MockWebSocket[] = [];
const last = (url: string) => sockets.filter((s) => s.url === url).pop()!;
const noop = () => {};
const RELAY = "wss://gated.example";
const SIGN_IN_FIRST = "auth-required: sign in to manage a group";
const WRAPS = [{ kinds: [1059] }];
const NOTES = [{ kinds: [1] }];
const read = (filters = WRAPS) => relayManager.subscribe({ filters, relayUrls: [RELAY], onEvent: noop });

/** Let the AUTH handler's dynamic imports and the signer settle. */
async function settle() {
  await vi.dynamicImportSettled();
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
async function pass(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}
/** The relay's socket opens and it asks who we are (or, without a challenge,
 *  only once it refuses a read). */
async function open(challenge?: string) {
  const ws = last(RELAY);
  ws.gated = true;
  ws.open();
  if (challenge) ws.receive(["AUTH", challenge]);
  await settle();
  return ws;
}
async function reconnect(challenge?: string) {
  const before = last(RELAY);
  before.drop();
  while (last(RELAY) === before) await pass(1_000);
  return open(challenge);
}

/** How a bunker request really fails, in the words of the installed nostr-tools:
 *  a version with other words fails here and not at somebody's bunker. */
async function bunkerFailure(how: "refused" | "silent" | "unreachable" | "dropped"): Promise<Error> {
  const bunkerKey = generateSecretKey();
  let on!: { onevent: (e: { content: string }) => void; onclose: () => void };
  const pool = {
    subscribe: (_relays: string[], _filter: unknown, handlers: typeof on) => {
      on = handlers;
      return { close: noop };
    },
    publish: (_relays: string[], event: NostrEvent) => {
      if (how === "unreachable") return [Promise.reject(new Error("no network"))];
      const key = getConversationKey(bunkerKey, event.pubkey);
      const { id } = JSON.parse(decrypt(event.content, key)) as { id: string };
      if (how === "refused") on.onevent({ content: encrypt(JSON.stringify({ id, error: "user rejected" }), key) });
      if (how === "dropped") on.onclose();
      return [Promise.resolve("")];
    },
  };
  const bunker = BunkerSigner.fromBunker(
    generateSecretKey(),
    { pubkey: getPublicKey(bunkerKey), relays: ["wss://bunker.example"], secret: null },
    { pool: pool as never, timeout: 5 },
  );
  return bunker.signEvent({ kind: 22242, created_at: 1, tags: [], content: "" }).catch(nameFailure).then(
    () => { throw new Error("signed"); },
    (err: Error) => err,
  );
}
const failures = {} as Record<"refused" | "silent" | "unreachable" | "dropped", Error>;
beforeAll(async () => {
  for (const how of ["refused", "silent", "unreachable", "dropped"] as const) failures[how] = await bunkerFailure(how);
});

beforeEach(() => {
  sockets = [];
  signer = { signEvent };
  signEvent.mockReset().mockImplementation(sign);
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no nip11")));
  vi.spyOn(console, "warn").mockImplementation(noop);
  relayManager.disconnectAll();
  relayManager.connect(RELAY);
});
afterEach(() => {
  relayManager.disconnectAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a sign-in the person declined", () => {
  it.each([
    ["an extension", () => new Error("User rejected")],
    ["a bunker", () => failures.refused],
    ["the desktop keystore", () => "Authentication cancelled"],
  ])("is asked for once, however many reads the relay refuses (%s)", async (_who, refusal) => {
    signEvent.mockRejectedValue(refusal());
    const wraps = read();
    const ws = await open("c1");
    await pass(60_000);
    const more = [read(), read()]; // the person looks at something else that is kept back
    await pass(30 * 60_000);

    expect(signEvent).toHaveBeenCalledTimes(1);
    for (const sub of [wraps, ...more]) expect(ws.reqs(sub)).toBe(1);
    expect(relayManager.isSignInRefused(RELAY)).toBe(true);
  });

  it("is one question on screen, however many challenges come with the refusals", async () => {
    let decline!: (err: Error) => void;
    signEvent.mockImplementation(() => new Promise((_, reject) => (decline = reject)));
    const ws = last(RELAY);
    ws.open();
    for (let i = 0; i < 8; i++) {
      const sub = read();
      ws.receive(["CLOSED", sub, "auth-required: not yours"]);
      ws.receive(["AUTH", `c${i}`]);
    }
    await settle();
    expect(signEvent).toHaveBeenCalledTimes(1);
    decline(new Error("User rejected"));
    await pass(60_000);
    expect(signEvent).toHaveBeenCalledTimes(1);
    expect(relayManager.isSignInRefused(RELAY)).toBe(true);
  });

  it("counts after a yes on the same connection too", async () => {
    signEvent.mockImplementationOnce(sign).mockRejectedValue(new Error("User rejected"));
    const ws = await open("c1");
    expect(ws.count("AUTH")).toBe(1);
    for (let i = 0; i < 60; i++) {
      ws.receive(["AUTH", `again-${i}`]); // it wants to be told once more, every second
      await pass(1_000);
    }
    expect(signEvent).toHaveBeenCalledTimes(2);
    expect(relayManager.isSignInRefused(RELAY)).toBe(true);
  });

  it("does not keep public reads waiting, now or on the next connection", async () => {
    signEvent.mockRejectedValue(new Error("User rejected"));
    read();
    await open("c1");
    const notes = read(NOTES);
    expect(last(RELAY).reqs(notes)).toBe(1);

    const ws = await reconnect("c2");
    expect(ws.reqs(notes)).toBe(1); // not after the 3 s an AUTH is waited for
    expect((await reconnect()).reqs(notes)).toBe(1); // nor when the relay asks only with a refusal
    expect(signEvent).toHaveBeenCalledTimes(1);
  });

  it("is not asked for again by the connections that follow", async () => {
    signEvent.mockRejectedValue(new Error("User rejected"));
    read();
    await open("c1");
    for (const challenge of ["c2", "c3", "c4"]) await reconnect(challenge);
    relayManager.replayAuth();
    await pass(60_000);
    expect(signEvent).toHaveBeenCalledTimes(1);
  });

  it("is asked for again when the person wants to sign in, and what was refused is loaded", async () => {
    signEvent.mockRejectedValueOnce(new Error("User rejected"));
    const wraps = read();
    const ws = await open("c1");
    expect(ws.count("AUTH")).toBe(0);

    relayManager.signIn(RELAY);
    await settle();
    expect(signEvent).toHaveBeenCalledTimes(2);
    expect(ws.count("AUTH")).toBe(1);
    expect(ws.reqs(wraps)).toBe(2);
    expect(relayManager.isSignInRefused(RELAY)).toBe(false);
    // Signed in: the next connection signs in by itself, as before.
    await reconnect("c2");
    expect(signEvent).toHaveBeenCalledTimes(3);
  });

  it("lets the search relay close when it is idle", async () => {
    signEvent.mockRejectedValue(new Error("User rejected"));
    const sub = relayManager.subscribe({ filters: NOTES, relayUrls: [SEARCH_RELAY], onEvent: noop });
    last(SEARCH_RELAY).open();
    last(SEARCH_RELAY).receive(["AUTH", "c1"]);
    await settle();
    relayManager.closeSubscription(sub);
    await pass(RECONNECT.IDLE_CLOSE_AFTER + 2 * RECONNECT.IDLE_SWEEP_EVERY);
    expect(relayManager.getAllConnections().has(SEARCH_RELAY)).toBe(false);

    // The next search is not a wish to sign in.
    relayManager.subscribe({ filters: NOTES, relayUrls: [SEARCH_RELAY], onEvent: noop });
    last(SEARCH_RELAY).open();
    last(SEARCH_RELAY).receive(["AUTH", "c2"]);
    await settle();
    expect(signEvent).toHaveBeenCalledTimes(1);
  });

  it("says nothing about the account that signs in next", async () => {
    let decline!: (err: Error) => void;
    signEvent.mockImplementationOnce(() => new Promise((_, reject) => (decline = reject)));
    read();
    await open("c1");
    const next = { signEvent: vi.fn(sign) };
    signer = next;
    decline(new Error("User rejected"));
    await settle();
    expect(relayManager.isSignInRefused(RELAY)).toBe(false);
    expect(next.signEvent).toHaveBeenCalledTimes(1);
  });

  it("does not count when it is a leftover prompt: a newer one was approved", async () => {
    let decline!: (err: Error) => void;
    signEvent.mockImplementationOnce(() => new Promise((_, reject) => (decline = reject)));
    await open("c1");
    const ws = await reconnect("c2");
    expect(signEvent).toHaveBeenCalledTimes(1); // the first prompt may still be answered
    await pass(5 * 60_000); // longer than any signer waits: that one is lost
    expect(signEvent).toHaveBeenCalledTimes(2);
    expect(ws.count("AUTH")).toBe(1);
    decline(new Error("User rejected"));
    await settle();
    expect(relayManager.isSignInRefused(RELAY)).toBe(false);
    expect((await reconnect("c3")).count("AUTH")).toBe(1);
  });

  it("answers for the next connection too, if that one opened while the person was asked", async () => {
    const answers: { yes: () => void; no: () => void }[] = [];
    signEvent.mockImplementation((u) => new Promise((resolve, reject) => {
      answers.push({ yes: () => resolve(sign(u)), no: () => reject(new Error("User rejected")) });
    }));
    await open("c1");
    const ws = await reconnect("c2");
    expect(answers).toHaveLength(1);
    answers[0].yes(); // for a connection that is gone: ask for the one there is
    await settle();
    expect(answers).toHaveLength(2);
    expect(ws.count("AUTH")).toBe(0);
    await reconnect("c3");
    answers[1].no();
    await pass(10 * 60_000);
    expect(answers).toHaveLength(2);
    expect(relayManager.isSignInRefused(RELAY)).toBe(true);
  });

  it("is forgotten with the session", async () => {
    signEvent.mockRejectedValueOnce(new Error("User rejected"));
    await open("c1");
    relayManager.disconnectAll();
    relayManager.connect(RELAY);
    await open("c2");
    expect(signEvent).toHaveBeenCalledTimes(2);
  });
});

describe("a sign-in nobody answered", () => {
  it("is asked for once more by the next connection, not by this one", async () => {
    signEvent.mockRejectedValueOnce(failures.silent);
    const wraps = read();
    const ws = await open("c1");
    read();
    ws.receive(["AUTH", "c1b"]); // some relays send a new challenge with every refusal
    await pass(30 * 60_000);
    expect(signEvent).toHaveBeenCalledTimes(1);
    expect(ws.reqs(wraps)).toBe(1);
    expect(relayManager.isSignInRefused(RELAY)).toBe(true);

    await reconnect("c2");
    expect(signEvent).toHaveBeenCalledTimes(2);
    expect(relayManager.isSignInRefused(RELAY)).toBe(false);
  });

  it.each(["unreachable", "dropped"] as const)("is tried again by itself if the bunker was %s: no person said no", async (how) => {
    signEvent.mockRejectedValueOnce(failures[how]).mockRejectedValueOnce(failures[how]);
    const wraps = read();
    const ws = await open("c1");
    expect(signEvent).toHaveBeenCalledTimes(2); // the challenge, and the read that was refused meanwhile
    expect(relayManager.isSignInRefused(RELAY)).toBe(false);
    await pass(31_000);
    expect(signEvent).toHaveBeenCalledTimes(3);
    expect(ws.count("AUTH")).toBe(1);
    expect(ws.reqs(wraps)).toBe(2);
  });

  it("does not try more often because more reads were refused", async () => {
    signEvent.mockRejectedValue(failures.unreachable);
    await open("c1");
    for (let i = 0; i < 10; i++) read();
    await settle();
    signEvent.mockClear();
    await pass(5 * 60_000);
    expect(signEvent.mock.calls.length).toBeLessThanOrEqual(10); // once per 30 s
  });
});

describe("a sign-in the relay is not content with", () => {
  it.each([
    ["refuses the read all the same", "refuses"],
    ["rejects the AUTH", "rejects"],
  ] as const)("is asked for three times on a connection, not without end (the relay %s)", async (_what, stubborn) => {
    const start = async (ws: Promise<MockWebSocket>) => {
      (await ws).stubborn = stubborn;
      (await ws).receive(["AUTH", "c1"]);
      read();
      await pass(60_000);
    };
    await start(open());
    expect(signEvent).toHaveBeenCalledTimes(3);
    await pass(60 * 60_000);
    expect(signEvent).toHaveBeenCalledTimes(3);
    expect(relayManager.isSignInRefused(RELAY)).toBe(false); // the person never said no

    await start(reconnect());
    expect(signEvent).toHaveBeenCalledTimes(6);
    relayManager.signIn(RELAY); // the person tries again
    await pass(60_000);
    expect(signEvent).toHaveBeenCalledTimes(9);
  });
});

describe("a relay we do not sign in to", () => {
  it("gets the public reads of its next connection at once, if it asks only with a refusal", async () => {
    relayManager.suppressAuth(RELAY); // a preview
    const notes = read(NOTES);
    await open("c1");
    expect((await reconnect()).reqs(notes)).toBe(1);

    const peer = "wss://peer-inbox.example";
    relayManager.connectPeer(peer);
    const sub = relayManager.subscribe({ filters: NOTES, relayUrls: [peer], onEvent: noop });
    const first = last(peer);
    first.open();
    first.receive(["AUTH", "c1"]);
    first.drop();
    while (last(peer) === first) await pass(1_000);
    last(peer).open();
    expect(last(peer).reqs(sub)).toBe(1);
    expect(signEvent).not.toHaveBeenCalled();
  });
});

describe("reads that wait for the sign-in", () => {
  const signed = { id: "auth-1", pubkey: "a".repeat(64), created_at: 1, kind: 22242, tags: [], content: "", sig: "0" };
  function connect(onAuth: () => Promise<NostrEvent | null>) {
    const conn = new RelayConnection("wss://direct.example", "read", new StormDetector());
    conn.setCallbacks({ onAuth });
    conn.connect();
    const ws = last("wss://direct.example");
    ws.open();
    return { conn, ws };
  }
  const refuse = (ws: MockWebSocket, subId: string) => ws.receive(["CLOSED", subId, "auth-required: x"]);

  it("are asked for once and then only after the AUTH, however long the signer takes", async () => {
    let answer!: (event: NostrEvent) => void;
    const { conn, ws } = connect(() => new Promise((resolve) => (answer = resolve)));
    ws.receive(["AUTH", "c1"]);
    conn.subscribe("dm", WRAPS);
    refuse(ws, "dm");
    await pass(60_000);
    conn.subscribe("notes", NOTES);
    expect(ws.reqs("notes")).toBe(1);
    expect(ws.reqs("dm")).toBe(1);

    answer(signed);
    await settle();
    ws.receive(["OK", signed.id, true, ""]);
    expect(ws.reqs("dm")).toBe(2);
    await pass(60_000);
    expect(ws.reqs("dm")).toBe(2);
  });

  it("are sent again although the relay never acknowledged the AUTH", async () => {
    const { conn, ws } = connect(async () => signed);
    conn.subscribe("dm", WRAPS);
    ws.receive(["AUTH", "c1"]);
    refuse(ws, "dm"); // it had the REQ before the AUTH
    await pass(3_500);
    expect(ws.reqs("dm")).toBe(2);
  });

  it("are given up when the relay refuses them after the sign-in too", async () => {
    const { conn, ws } = connect(async () => signed);
    ws.receive(["AUTH", "c1"]);
    await settle();
    ws.receive(["OK", signed.id, true, ""]);
    conn.subscribe("dm", WRAPS);
    for (let i = 0; i < 600; i++) {
      const sent = ws.reqs("dm");
      if (ws.sent.length > 0) refuse(ws, "dm");
      while (ws.reqs("dm") === sent && conn.hasSubscription("dm")) await pass(1_000);
      if (!conn.hasSubscription("dm")) break;
    }
    expect(conn.hasSubscription("dm")).toBe(false);
    expect(ws.reqs("dm")).toBe(6); // the first, and five retries that come further and further apart
  });

  it("do not go out without a slot on a full relay", async () => {
    let answer!: (event: NostrEvent) => void;
    const { conn, ws } = connect(() => new Promise((resolve) => (answer = resolve)));
    conn.setMaxSubscriptions(1);
    ws.receive(["AUTH", "c1"]);
    conn.subscribe("dm", WRAPS, { priority: "background" });
    refuse(ws, "dm");
    conn.subscribe("screen", NOTES, { priority: "view" }); // takes the only slot
    expect(ws.reqs("screen")).toBe(1);
    answer(signed);
    await settle();
    ws.receive(["OK", signed.id, true, ""]);
    expect(ws.reqs("dm")).toBe(1);
    conn.closeSubscription("screen");
    expect(ws.reqs("dm")).toBe(2);
  });
});

describe("an order the relay takes only after a sign-in", () => {
  const order: NostrEvent = {
    id: "order", pubkey: "a".repeat(64), created_at: 1, kind: 9001, tags: [["h", "g"]], content: "", sig: "0".repeat(128),
  };
  const give = () => relayManager.publishWithConfirmation(order, [RELAY]);
  /** The person answers when the test says so. */
  function slowPerson() {
    let approve!: () => void;
    signEvent.mockImplementation((u) => new Promise((resolve) => { approve = () => resolve(sign(u)); }));
    return () => approve();
  }

  it("is refused at once if the person has declined, and asks them again when they want it done", async () => {
    signEvent.mockRejectedValueOnce(new Error("User rejected"));
    await open("c1");
    const first = give();
    await settle();
    expect(await first).toEqual([{ relayUrl: RELAY, success: false, message: SIGN_IN_FIRST }]);
    expect(signEvent).toHaveBeenCalledTimes(1);

    relayManager.signIn(RELAY);
    const second = give();
    await settle();
    expect(await second).toEqual([{ relayUrl: RELAY, success: true, message: "" }]);
    expect(signEvent).toHaveBeenCalledTimes(2);
  });

  it("is not carried out by a sign-in that comes after it was given up on", async () => {
    const approve = slowPerson();
    const ws = await open("c1");
    const given = give();
    await pass(10_000);
    expect(await given).toEqual([]);
    approve();
    await pass(60_000);
    expect(ws.count("AUTH")).toBe(1);
    expect(ws.count("EVENT")).toBe(1);
  });

  it("creates a group although the person takes longer than one wait for the answer", async () => {
    const approve = slowPerson();
    const ws = await open("c1");
    const created = createGroup(order, RELAY);
    await pass(25_000);
    approve();
    await pass(2_000);
    expect(await created).toBe("");
    expect(ws.count("AUTH")).toBe(1);
    const sent = ws.count("EVENT");
    await pass(60_000);
    expect(ws.count("EVENT")).toBe(sent);
  });
});
