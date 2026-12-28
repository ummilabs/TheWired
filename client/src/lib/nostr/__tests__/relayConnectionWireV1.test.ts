import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { RelayConnection } from "../relayConnection";
import { StormDetector } from "../reconnect";
import { Negentropy, NegentropyStorageVector } from "@ishtarservices/core";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

/** Mock WebSocket; the test drives open/messages by hand. */
class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = MockWebSocket.CLOSED;
  }
  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
  receive(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  frames(): unknown[][] {
    return this.sent.map((s) => JSON.parse(s));
  }
}

const id = (n: number) => bytesToHex(sha256(utf8ToBytes(`ev-${n}`)));

beforeEach(() => {
  MockWebSocket.instances = [];
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function connect(withAuth = true) {
  const conn = new RelayConnection("wss://relay.test", "read", new StormDetector());
  const onAuth = vi.fn(async (challenge: string) => ({
    id: "auth-" + challenge,
    pubkey: "a".repeat(64),
    created_at: 1,
    kind: 22242,
    tags: [["relay", "wss://relay.test"], ["challenge", challenge]],
    content: "",
    sig: "0".repeat(128),
  }));
  conn.setCallbacks(withAuth ? { onAuth } : {});
  conn.connect();
  const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
  ws.open();
  return { conn, ws, onAuth };
}

describe("CLOSED auth-required → AUTH → re-REQ (docs/DM_WIRE_CONTRACT.md §7.1)", () => {
  it("re-sends the closed subscription after the AUTH OK", async () => {
    const { conn, ws } = connect();
    conn.subscribe("dm", [{ kinds: [1059], "#p": ["a".repeat(64)] }]);
    expect(ws.frames().filter((f) => f[0] === "REQ")).toHaveLength(1);

    // Relay: challenge, then refuse the pre-AUTH REQ.
    ws.receive(["AUTH", "chal-1"]);
    await vi.advanceTimersByTimeAsync(0);
    ws.receive(["CLOSED", "dm", "auth-required: gift wraps are served only to their recipient"]);
    // The AUTH answer went out; the REQ has NOT been re-sent yet.
    expect(ws.frames().filter((f) => f[0] === "AUTH")).toHaveLength(1);
    expect(ws.frames().filter((f) => f[0] === "REQ")).toHaveLength(1);

    ws.receive(["OK", "auth-chal-1", true, ""]);
    const reqs = ws.frames().filter((f) => f[0] === "REQ");
    expect(reqs).toHaveLength(2);
    expect(reqs[1][1]).toBe("dm");
  });

  it("asks a slow signer once per challenge, and again only if no signature came", async () => {
    const { conn, ws, onAuth } = connect();
    const signed = await onAuth("chal-s");
    onAuth.mockClear();
    const answers: ((e: typeof signed | null) => void)[] = [];
    onAuth.mockImplementation(() => new Promise((resolve) => answers.push(resolve as (typeof answers)[number])));
    conn.subscribe("a", [{ kinds: [1059] }]);
    conn.subscribe("b", [{ kinds: [9] }]);
    ws.receive(["AUTH", "chal-s"]);
    ws.receive(["CLOSED", "a", "auth-required: x"]);
    ws.receive(["CLOSED", "b", "auth-required: x"]);
    conn.tryAuth(); // the replay after login
    expect(onAuth).toHaveBeenCalledTimes(1);

    answers[0](null); // asked before the signer was there
    await vi.advanceTimersByTimeAsync(0);
    expect(onAuth).toHaveBeenCalledTimes(2);
    answers[1](null); // nobody asked again
    await vi.advanceTimersByTimeAsync(0);
    expect(onAuth).toHaveBeenCalledTimes(2);

    conn.tryAuth();
    conn.tryAuth();
    expect(onAuth).toHaveBeenCalledTimes(3);
    answers[2](signed);
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.frames().filter((f) => f[0] === "AUTH")).toHaveLength(1);
    expect(onAuth).toHaveBeenCalledTimes(3);
  });

  it("asks about a new challenge once the question about the old one is answered", async () => {
    const { ws, onAuth } = connect();
    const [old, next] = [await onAuth("chal-old"), await onAuth("chal-new")];
    onAuth.mockClear();
    let answer!: (e: typeof old) => void;
    onAuth.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    ws.receive(["AUTH", "chal-old"]);
    ws.receive(["AUTH", "chal-mid"]);
    ws.receive(["AUTH", "chal-new"]);
    expect(onAuth).toHaveBeenCalledTimes(1); // one prompt on screen
    answer(old);
    await vi.advanceTimersByTimeAsync(0);
    expect(onAuth.mock.calls.map(([challenge]) => challenge)).toEqual(["chal-old", "chal-new"]);
    expect(ws.frames().filter((f) => f[0] === "AUTH")).toEqual([["AUTH", next]]);
  });

  it("ends a read that the relay goes on refusing without ever answering our AUTH", async () => {
    const { conn, ws, onAuth } = connect();
    const reqs = () => ws.frames().filter((f) => f[0] === "REQ").length;
    const refuse = () => ws.receive(["CLOSED", "dm", "auth-required: x"]);
    conn.subscribe("dm", [{ kinds: [1059] }]);
    ws.receive(["AUTH", "chal-w"]);
    await vi.advanceTimersByTimeAsync(0);
    refuse(); // the AUTH went out: its OK sends the read again, no retry of its own
    await vi.advanceTimersByTimeAsync(2_900);
    expect(reqs()).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(reqs()).toBe(2);

    // No release is coming any more: the bounded retry, and then the end.
    for (let refused = 1, second = 0; second < 60; second++) {
      if (reqs() > refused) {
        refused = reqs();
        refuse();
      }
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(conn.hasSubscription("dm")).toBe(false);
    expect(reqs()).toBe(7);
    expect(onAuth).toHaveBeenCalledTimes(1);
  });

  it("gives up holding after the wedge timeout so a broken AUTH can't starve the sub", async () => {
    const { conn, ws } = connect();
    conn.subscribe("dm", [{ kinds: [1059] }]);
    ws.receive(["AUTH", "chal-2"]);
    await vi.advanceTimersByTimeAsync(0);
    ws.receive(["CLOSED", "dm", "auth-required: nope"]);
    await vi.advanceTimersByTimeAsync(3500);
    expect(ws.frames().filter((f) => f[0] === "REQ")).toHaveLength(2);
  });
});

describe("OK auth-required → AUTH → the event once more", () => {
  const REFUSED = "auth-required: sign in to manage a group";
  const event = (name: string) => ({
    id: name,
    pubkey: "a".repeat(64),
    created_at: 1,
    kind: 9007,
    tags: [["h", "g"]],
    content: "",
    sig: "0".repeat(128),
  });
  function publisher(withAuth = true) {
    const made = connect(withAuth);
    const onOK = vi.fn();
    made.conn.setCallbacks({ onOK });
    const events = () => made.ws.frames().filter((f) => f[0] === "EVENT").map((f) => (f[1] as { id: string }).id);
    return { ...made, onOK, events };
  }

  it("sends what was refused again, in order, and reports the second answer only", async () => {
    const { conn, ws, onOK, events } = publisher();
    conn.publish(event("create"));
    conn.publish(event("edit"));
    ws.receive(["AUTH", "c"]);
    ws.receive(["OK", "create", false, REFUSED]);
    ws.receive(["OK", "edit", false, REFUSED]);
    await vi.advanceTimersByTimeAsync(0);
    expect(events()).toEqual(["create", "edit"]);
    expect(onOK).not.toHaveBeenCalled();

    ws.receive(["OK", "auth-c", true, ""]);
    expect(events()).toEqual(["create", "edit", "create", "edit"]);
    ws.receive(["OK", "create", true, ""]);
    ws.receive(["OK", "edit", false, REFUSED]);
    expect(events()).toHaveLength(4); // once more, not for ever
    expect(onOK.mock.calls.filter((c) => c[0] !== "auth-c").map((c) => c.slice(0, 3))).toEqual([
      ["create", true, ""],
      ["edit", false, REFUSED],
    ]);
  });

  it("hands the refusal on when there is no sign-in to wait for", async () => {
    // Signed in already: this account may not do it.
    const signedIn = publisher();
    signedIn.ws.receive(["AUTH", "c"]);
    await vi.advanceTimersByTimeAsync(0);
    signedIn.ws.receive(["OK", "auth-c", true, ""]);
    signedIn.conn.publish(event("late"));
    signedIn.ws.receive(["OK", "late", false, REFUSED]);
    expect(signedIn.onOK).toHaveBeenLastCalledWith("late", false, REFUSED, "wss://relay.test");

    // No signer yet, or a relay this account does not sign in to.
    const anonymous = publisher();
    anonymous.onAuth.mockResolvedValue(null as never);
    anonymous.conn.publish(event("anonymous"));
    anonymous.ws.receive(["AUTH", "c"]);
    anonymous.ws.receive(["OK", "anonymous", false, REFUSED]);
    await vi.advanceTimersByTimeAsync(0);
    expect(anonymous.onOK).toHaveBeenCalledWith("anonymous", false, REFUSED, "wss://relay.test");

    // The relay does not accept the sign-in.
    const rejected = publisher();
    rejected.conn.publish(event("rejected"));
    rejected.ws.receive(["AUTH", "c"]);
    rejected.ws.receive(["OK", "rejected", false, REFUSED]);
    await vi.advanceTimersByTimeAsync(0);
    rejected.ws.receive(["OK", "auth-c", false, "auth-required: verification failed"]);
    expect(rejected.onOK).toHaveBeenCalledWith("rejected", false, REFUSED, "wss://relay.test");
    expect(rejected.events()).toEqual(["rejected"]);

    // The connection ends first.
    const dropped = publisher();
    dropped.conn.publish(event("dropped"));
    dropped.ws.receive(["AUTH", "c"]);
    dropped.ws.receive(["OK", "dropped", false, REFUSED]);
    dropped.ws.onclose?.();
    expect(dropped.onOK).toHaveBeenCalledWith("dropped", false, REFUSED, "wss://relay.test");
  });

  it("hands the refusal on where we do not sign in, and asks nobody", () => {
    const { conn, ws, onAuth, onOK, events } = publisher();
    conn.setCallbacks({ mayAuth: () => false });
    conn.publish(event("create"));
    ws.receive(["AUTH", "c"]);
    ws.receive(["OK", "create", false, REFUSED]);
    expect(onOK.mock.calls).toEqual([["create", false, REFUSED, "wss://relay.test"]]);
    expect(onAuth).not.toHaveBeenCalled();
    expect(events()).toEqual(["create"]);
  });

  it("waits for as long as the person thinks about it, and hands the refusals on when they say no", async () => {
    const { conn, ws, onAuth, onOK, events } = publisher();
    let declined = false;
    let decline!: () => void;
    conn.setCallbacks({ mayAuth: () => !declined }); // as relayManager does after a no
    onAuth.mockImplementation(() => new Promise((resolve) => {
      decline = () => { declined = true; resolve(null as never); };
    }));
    conn.publish(event("create"));
    ws.receive(["AUTH", "c"]);
    ws.receive(["OK", "create", false, REFUSED]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onOK).not.toHaveBeenCalled();
    decline();
    await vi.advanceTimersByTimeAsync(0);
    conn.publish(event("edit"));
    ws.receive(["OK", "edit", false, REFUSED]); // the next one at once
    expect(onOK.mock.calls.map((c) => c.slice(0, 3))).toEqual([["create", false, REFUSED], ["edit", false, REFUSED]]);
    expect(onAuth).toHaveBeenCalledTimes(1);
    expect(events()).toEqual(["create", "edit"]);
  });

  it("hands the refusal on when the relay does not answer the sign-in", async () => {
    const { conn, ws, onOK, events } = publisher();
    conn.publish(event("first"));
    ws.receive(["AUTH", "c"]);
    ws.receive(["OK", "first", false, REFUSED]);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(onOK).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onOK.mock.calls).toEqual([["first", false, REFUSED, "wss://relay.test"]]);

    // Nothing is left to wait for: the next one is not held at all.
    conn.publish(event("second"));
    ws.receive(["OK", "second", false, REFUSED]);
    expect(onOK).toHaveBeenLastCalledWith("second", false, REFUSED, "wss://relay.test");
    expect(events()).toEqual(["first", "second"]);
  });

  it("gives the relay its full time from the sign-in on, however long the signer took", async () => {
    const { conn, ws, onAuth, onOK, events } = publisher();
    const signed = await onAuth("c");
    let answer!: (e: typeof signed) => void;
    onAuth.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    conn.subscribe("dm", [{ kinds: [1059] }]);
    conn.publish(event("create"));
    ws.receive(["AUTH", "c"]);
    ws.receive(["CLOSED", "dm", "auth-required: x"]);
    ws.receive(["OK", "create", false, REFUSED]);
    await vi.advanceTimersByTimeAsync(2_900);
    answer(signed);
    await vi.advanceTimersByTimeAsync(500);
    expect(onOK).not.toHaveBeenCalled();
    ws.receive(["OK", "auth-c", true, ""]);
    expect(events()).toEqual(["create", "create"]);
  });

  it("keeps it for the second question when the first got no signature", async () => {
    const { conn, ws, onAuth, onOK, events } = publisher();
    const signed = await onAuth("c");
    const answers: ((e: typeof signed | null) => void)[] = [];
    onAuth.mockImplementation(() => new Promise((resolve) => answers.push(resolve as (typeof answers)[number])));
    ws.receive(["AUTH", "c"]);
    conn.publish(event("create"));
    ws.receive(["OK", "create", false, REFUSED]); // asks again
    answers[0](null);
    await vi.advanceTimersByTimeAsync(0);
    expect(onOK).not.toHaveBeenCalled();
    answers[1](signed);
    await vi.advanceTimersByTimeAsync(0);
    ws.receive(["OK", "auth-c", true, ""]);
    expect(events()).toEqual(["create", "create"]);

    // And lets go of it when that one gets none either.
    const second = publisher();
    second.onAuth.mockResolvedValue(null as never);
    second.ws.receive(["AUTH", "c"]);
    second.conn.publish(event("create"));
    second.ws.receive(["OK", "create", false, REFUSED]);
    await vi.advanceTimersByTimeAsync(0);
    expect(second.onAuth).toHaveBeenCalledTimes(2);
    expect(second.onOK).toHaveBeenCalledWith("create", false, REFUSED, "wss://relay.test");
  });

  it("keeps it for the next challenge when the signature was for an older one", async () => {
    const { conn, ws, onAuth, onOK, events } = publisher();
    const old = await onAuth("old");
    let answer!: (e: typeof old) => void;
    onAuth.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    ws.receive(["AUTH", "old"]);
    conn.publish(event("create"));
    ws.receive(["OK", "create", false, REFUSED]);
    ws.receive(["AUTH", "new"]);
    answer(old);
    await vi.advanceTimersByTimeAsync(0);
    expect(onOK).not.toHaveBeenCalled();
    ws.receive(["OK", "auth-new", true, ""]);
    expect(events()).toEqual(["create", "create"]);
  });

  it("keeps it for the sign-in under way when the relay may not ask once more", async () => {
    const { conn, ws, onAuth, onOK, events } = publisher();
    conn.publish(event("create"));
    ws.receive(["AUTH", "c0"]);
    ws.receive(["OK", "create", false, REFUSED]);
    for (const challenge of ["c1", "c2", "c3"]) {
      await vi.advanceTimersByTimeAsync(0);
      ws.receive(["AUTH", challenge]);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(onAuth).toHaveBeenCalledTimes(3);
    expect(onOK).not.toHaveBeenCalled();
    ws.receive(["OK", "auth-c2", true, ""]);
    expect(events()).toEqual(["create", "create"]);
  });

  it("does not take the answer to a question from before for the one that is open", async () => {
    const { conn, ws: gone, onAuth, onOK } = publisher();
    const signed = await onAuth("c2");
    const answers: ((e: typeof signed | null) => void)[] = [];
    onAuth.mockImplementation(() => new Promise((resolve) => answers.push(resolve as (typeof answers)[number])));
    gone.receive(["AUTH", "c1"]);
    gone.readyState = MockWebSocket.CLOSED;
    gone.onclose?.();
    while (MockWebSocket.instances.length < 2) await vi.advanceTimersByTimeAsync(1_000);
    const ws = MockWebSocket.instances[1];
    ws.open();
    ws.receive(["AUTH", "c2"]);
    conn.publish(event("create"));
    ws.receive(["OK", "create", false, REFUSED]);
    await vi.advanceTimersByTimeAsync(4 * 60_000); // longer than any signer waits: asked anew
    expect(answers).toHaveLength(2);

    answers[0](null); // the prompt left over from the first connection
    await vi.advanceTimersByTimeAsync(0);
    expect(onOK).not.toHaveBeenCalled();
    answers[1](signed);
    await vi.advanceTimersByTimeAsync(0);
    ws.receive(["OK", "auth-c2", true, ""]);
    expect(ws.frames().filter((f) => f[0] === "EVENT")).toHaveLength(2);
  });

  it("does not send again what its sender took back", async () => {
    // Held for the sign-in.
    const held = publisher();
    const kick = event("kick");
    held.conn.publish(kick);
    held.ws.receive(["AUTH", "c"]);
    held.ws.receive(["OK", "kick", false, REFUSED]);
    held.conn.takeBack(kick);
    await vi.advanceTimersByTimeAsync(0);
    held.ws.receive(["OK", "auth-c", true, ""]);
    expect(held.events()).toEqual(["kick"]);

    // On its way: the refusal comes after that.
    const late = publisher();
    late.conn.publish(kick);
    late.ws.receive(["AUTH", "c"]);
    late.conn.takeBack(kick);
    late.ws.receive(["OK", "kick", false, REFUSED]);
    await vi.advanceTimersByTimeAsync(0);
    late.ws.receive(["OK", "auth-c", true, ""]);
    expect(late.events()).toEqual(["kick"]);

    // Waiting for a connection.
    const offline = new RelayConnection("wss://relay.test", "read", new StormDetector());
    offline.publish(kick);
    offline.publish(event("message"));
    offline.takeBack(kick);
    offline.connect();
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
    ws.open();
    expect(ws.frames().map((f) => (f[1] as { id: string }).id)).toEqual(["message"]);
  });

  it("does not take having been removed from a group for a missing sign-in", () => {
    const { conn, ws, onOK, events } = publisher();
    conn.publish(event("chat"));
    ws.receive(["AUTH", "c"]);
    ws.receive(["OK", "chat", false, "auth-required: not a member of this group"]);
    expect(onOK).toHaveBeenCalledOnce();
    expect(events()).toEqual(["chat"]);
  });
});

describe("NIP-77 negentropySync (§7.5)", () => {
  it("reconciles against a responder and reports need/have; NEG-CLOSE follows", async () => {
    const { conn, ws } = connect(false);
    // The relay holds ids 1..30; the client holds 1..20 plus one it never published.
    const relayStorage = new NegentropyStorageVector();
    for (let i = 1; i <= 30; i++) relayStorage.insert(1000 + i, id(i));
    relayStorage.seal();
    const responder = new Negentropy(relayStorage, 60_000);

    const items = [];
    for (let i = 1; i <= 20; i++) items.push({ id: id(i), created_at: 1000 + i });
    items.push({ id: id(999), created_at: 5000 });

    const promise = conn.negentropySync({ kinds: [1059], "#p": ["a".repeat(64)] }, items);
    // Drive the exchange: every NEG-OPEN / NEG-MSG the client sends is answered.
    for (let round = 0; round < 10; round++) {
      const pending = ws.frames().filter((f) => f[0] === "NEG-OPEN" || f[0] === "NEG-MSG");
      const last = pending[pending.length - 1];
      if (!last) break;
      const subId = last[1] as string;
      const msg = (last[0] === "NEG-OPEN" ? last[3] : last[2]) as string;
      const reply = responder.reconcile(msg);
      if (reply === null) break;
      ws.receive(["NEG-MSG", subId, reply]);
      // stop when the client closed the session
      if (ws.frames().some((f) => f[0] === "NEG-CLOSE")) break;
    }
    const result = await promise;
    expect(result).not.toBeNull();
    const expectedNeed = [];
    for (let i = 21; i <= 30; i++) expectedNeed.push(id(i));
    expect(new Set(result!.need)).toEqual(new Set(expectedNeed));
    expect(result!.have).toEqual([id(999)]);
    expect(ws.frames().some((f) => f[0] === "NEG-CLOSE")).toBe(true);
  });

  it("resolves null when the relay does not speak NEG-* and short-circuits afterwards", async () => {
    const { conn, ws } = connect(false);
    const p = conn.negentropySync({ kinds: [1059] }, []);
    ws.receive(["NOTICE", "ERROR: bad msg: negentropy disabled"]);
    expect(await p).toBeNull();
    expect(await conn.negentropySync({ kinds: [1059] }, [])).toBeNull();
    expect(ws.frames().filter((f) => f[0] === "NEG-OPEN")).toHaveLength(1);
  });

  it("resolves null on NEG-ERR and on timeout", async () => {
    const { conn, ws } = connect(false);
    const p1 = conn.negentropySync({ kinds: [1059] }, []);
    const open1 = ws.frames().find((f) => f[0] === "NEG-OPEN")!;
    ws.receive(["NEG-ERR", open1[1], "blocked: too many records"]);
    expect(await p1).toBeNull();

    const p2 = conn.negentropySync({ kinds: [1059] }, [], 1000);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await p2).toBeNull();
  });
});
