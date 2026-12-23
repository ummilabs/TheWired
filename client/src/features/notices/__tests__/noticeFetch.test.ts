import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_NOTICE_D_TAG, PROJECT_NOTICE_KIND } from "@ishtarservices/shared-types/notices";
import { NOTICE_FETCH_TIMEOUT_MS, askMirror, askRelay } from "../noticeFetch";

/** A relay that does what the test tells it to. */
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static last: FakeSocket | null = null;
  static refuse = false;

  readyState = FakeSocket.CONNECTING;
  sent: unknown[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string) {
    if (FakeSocket.refuse) throw new Error("refused");
    FakeSocket.last = this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
    this.readyState = FakeSocket.CLOSED;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  /** The subscription id the client chose. */
  get sub(): string {
    return (this.sent[0] as [string, string])[1];
  }
  say(frame: unknown) {
    this.onmessage?.({ data: typeof frame === "string" ? frame : JSON.stringify(frame) });
  }
}

const AUTHOR = "a".repeat(64);

beforeEach(() => {
  FakeSocket.last = null;
  FakeSocket.refuse = false;
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("askRelay", () => {
  it("asks one question, for the pinned keys' document only", async () => {
    const pending = askRelay("ws://relay.test", [AUTHOR]);
    const socket = FakeSocket.last!;
    expect(socket.url).toBe("ws://relay.test");
    socket.open();
    expect(socket.sent).toHaveLength(1);
    const [verb, , filter] = socket.sent[0] as [string, string, Record<string, unknown>];
    expect(verb).toBe("REQ");
    expect(filter).toMatchObject({ kinds: [PROJECT_NOTICE_KIND], authors: [AUTHOR], "#d": [PROJECT_NOTICE_D_TAG] });

    socket.say(["EVENT", socket.sub, { id: "1" }]);
    socket.say(["EVENT", socket.sub, { id: "2" }]);
    socket.say(["EOSE", socket.sub]);
    await expect(pending).resolves.toEqual({ answered: true, events: [{ id: "1" }, { id: "2" }] });
    expect(socket.sent[socket.sent.length - 1]).toEqual(["CLOSE", socket.sub]);
    expect(socket.closed).toBe(true);
  });

  it("an end with no events is an answer", async () => {
    const pending = askRelay("ws://relay.test", [AUTHOR]);
    const socket = FakeSocket.last!;
    socket.open();
    socket.say(["EOSE", socket.sub]);
    await expect(pending).resolves.toEqual({ answered: true, events: [] });
  });

  it("ignores what is not for its question, what is not JSON and what is too large", async () => {
    const pending = askRelay("ws://relay.test", [AUTHOR]);
    const socket = FakeSocket.last!;
    socket.open();
    socket.say(["AUTH", "challenge"]);
    socket.say(["EVENT", "someone-else", { id: "x" }]);
    socket.say("not json");
    socket.say(["EVENT", socket.sub, { id: "big", content: "x".repeat(70_000) }]);
    socket.onmessage?.({ data: new ArrayBuffer(8) });
    socket.say(["EOSE", "someone-else"]);
    socket.say(["EVENT", socket.sub, { id: "1" }]);
    socket.say(["EOSE", socket.sub]);
    await expect(pending).resolves.toEqual({ answered: true, events: [{ id: "1" }] });
  });

  it("keeps a bounded number of events however many the relay sends", async () => {
    const pending = askRelay("ws://relay.test", [AUTHOR]);
    const socket = FakeSocket.last!;
    socket.open();
    for (let i = 0; i < 500; i += 1) socket.say(["EVENT", socket.sub, { id: String(i) }]);
    socket.say(["EOSE", socket.sub]);
    const answer = await pending;
    expect(answer.answered && answer.events.length).toBe(16);
  });

  it("a refusal (CLOSED) is not an answer", async () => {
    const pending = askRelay("ws://relay.test", [AUTHOR]);
    const socket = FakeSocket.last!;
    socket.open();
    socket.say(["CLOSED", socket.sub, "auth-required: sign in"]);
    await expect(pending).resolves.toEqual({ answered: false });
    expect(socket.closed).toBe(true);
  });

  it("no connection is not an answer", async () => {
    const pending = askRelay("ws://relay.test", [AUTHOR]);
    FakeSocket.last!.onerror?.();
    await expect(pending).resolves.toEqual({ answered: false });

    FakeSocket.refuse = true;
    await expect(askRelay("ws://relay.test", [AUTHOR])).resolves.toEqual({ answered: false });
  });

  it("a connection that drops before the end is not an answer, whatever arrived", async () => {
    const pending = askRelay("ws://relay.test", [AUTHOR]);
    const socket = FakeSocket.last!;
    socket.open();
    socket.say(["EVENT", socket.sub, { id: "1" }]);
    socket.onclose?.();
    await expect(pending).resolves.toEqual({ answered: false });
  });

  it("gives up after the timeout and closes the connection", async () => {
    vi.useFakeTimers();
    const pending = askRelay("ws://relay.test", [AUTHOR]);
    const socket = FakeSocket.last!;
    socket.open();
    await vi.advanceTimersByTimeAsync(NOTICE_FETCH_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ answered: false });
    expect(socket.closed).toBe(true);
    // A late end changes nothing.
    socket.say(["EOSE", socket.sub]);
  });
});

describe("askMirror", () => {
  function serve(body: string, ok = true) {
    const fetchMock = vi.fn(async () => ({ ok, text: async () => body }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("reads one signed event, or an array of them", async () => {
    serve('{"id":"1"}');
    await expect(askMirror("https://mirror.test/n.json")).resolves.toEqual([{ id: "1" }]);
    serve('[{"id":"1"},{"id":"2"}]');
    await expect(askMirror("https://mirror.test/n.json")).resolves.toEqual([{ id: "1" }, { id: "2" }]);
  });

  it("sends no cookies and no referrer, and does not use a cached copy", async () => {
    const fetchMock = serve("[]");
    await askMirror("https://mirror.test/n.json");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://mirror.test/n.json",
      expect.objectContaining({ cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" }),
    );
  });

  it("answers null for anything it cannot read", async () => {
    serve("nope");
    await expect(askMirror("https://mirror.test/n.json")).resolves.toBeNull();
    serve('"text"');
    await expect(askMirror("https://mirror.test/n.json")).resolves.toBeNull();
    serve("[]", false);
    await expect(askMirror("https://mirror.test/n.json")).resolves.toBeNull();
    serve(`["${"x".repeat(200_001)}"]`);
    await expect(askMirror("https://mirror.test/n.json")).resolves.toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    await expect(askMirror("https://mirror.test/n.json")).resolves.toBeNull();
  });

  it("gives up after the timeout", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      ),
    );
    const pending = askMirror("https://mirror.test/n.json");
    await vi.advanceTimersByTimeAsync(NOTICE_FETCH_TIMEOUT_MS);
    await expect(pending).resolves.toBeNull();
  });
});
