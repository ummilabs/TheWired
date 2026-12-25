/** A copy of a reply or a mention for the relays its people read from (NIP-65). */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "@/types/nostr";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../constants";
import { __forgetInboxesForTest, sendToInboxes } from "../inboxRelays";
import { relayManager } from "../relayManager";

/** A connection to somebody else's relay. */
class Socket {
  static opened: Socket[] = [];
  sent: string[] = [];
  closed = false;
  onopen?: () => void;
  onmessage?: (message: { data: unknown }) => void;
  onclose?: () => void;
  constructor(readonly url: string) {
    if (url.startsWith("ws:")) throw new DOMException("not from a secure page", "SecurityError");
    Socket.opened.push(this);
  }
  send(frame: string) {
    this.sent.push(frame);
  }
  close() {
    this.closed = true;
    this.onclose?.();
  }
}
const dialed = () => Socket.opened.map((s) => s.url);

const net = {
  /** What the asked relays answer with. */
  lists: [] as NostrEvent[],
  asked: [] as string[][],
  askedRelays: [] as Array<string[] | undefined>,
  /** The sender's connected write relays. */
  mine: [] as string[],
};
type Relay = ReturnType<typeof relayManager.connect>;
vi.spyOn(relayManager, "subscribe").mockImplementation(({ filters, relayUrls, onEvent }) => {
  net.asked.push(filters[0].authors ?? []);
  net.askedRelays.push(relayUrls);
  for (const list of net.lists) onEvent(list, "wss://asked.example");
  return "sub";
});
const closeSubscription = vi.spyOn(relayManager, "closeSubscription").mockImplementation(() => undefined);
vi.spyOn(relayManager, "getWriteRelays").mockImplementation(() => net.mine.map((url) => ({ url }) as Relay));
/** The relay manager's own connections: some of them carry private messages. */
const shared = [
  vi.spyOn(relayManager, "connect").mockImplementation((url) => ({ url }) as Relay),
  vi.spyOn(relayManager, "connectPeer").mockImplementation((url) => ({ url }) as Relay),
  vi.spyOn(relayManager, "publish").mockReturnValue(0),
];

const ME = "a".repeat(64);
const person = () => {
  const key = generateSecretKey();
  return { key, pubkey: getPublicKey(key) };
};
const ada = person();
const bo = person();

/** `who`'s signed relay list; a relay without a mode is read and written. */
function list(who: { key: Uint8Array }, relays: Array<string | [string, "read" | "write"]>, created_at = 100): NostrEvent {
  const tags = relays.map((r) => (typeof r === "string" ? ["r", r] : ["r", ...r]));
  return finalizeEvent({ kind: 10002, created_at, tags, content: "" }, who.key) as NostrEvent;
}

const reply: NostrEvent = { id: "reply", pubkey: ME, created_at: 1, kind: 1, tags: [], content: "hi", sig: "" };

async function send(...pubkeys: string[]) {
  const done = sendToInboxes(reply, pubkeys.map((p) => ["p", p]));
  await vi.advanceTimersByTimeAsync(3_000);
  await done;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("WebSocket", Socket);
  Socket.opened = [];
  Object.assign(net, { lists: [], asked: [], askedRelays: [], mine: [] });
  closeSubscription.mockClear();
  for (const use of shared) use.mockClear();
  __forgetInboxesForTest();
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("sendToInboxes: which relays", () => {
  it("those the person reads from, not those they only write to", async () => {
    net.lists = [list(ada, [["wss://inbox.example", "read"], ["wss://outbox.example", "write"], "wss://both.example"])];
    await send(ada.pubkey);
    expect(dialed()).toEqual(["wss://inbox.example", "wss://both.example"]);
    expect(closeSubscription).toHaveBeenCalledWith("sub");
  });

  it("none for a person two of whose relays have it already", async () => {
    net.mine = ["wss://one.example", "wss://two.example"];
    net.lists = [
      list(ada, ["wss://one.example", "wss://two.example", "wss://three.example"]),
      list(bo, ["wss://one.example", "wss://four.example"]),
    ];
    await send(ada.pubkey, bo.pubkey);
    expect(dialed()).toEqual(["wss://four.example"]);
  });

  it("none inside the sender's network, none they turned off, and no indexer", async () => {
    store.dispatch(setDisabledRelays(["wss://off.example/"]));
    net.lists = [
      list(ada, ["wss://127.0.0.1:7787", "wss://192.168.1.1", "wss://localhost", "wss://off.example", INDEXER_RELAYS[0], "wss://ok.example"]),
    ];
    await send(ada.pubkey);
    expect(dialed()).toEqual(["wss://ok.example"]);
  });

  it("asks no relay for a list that the sender turned off", async () => {
    const [first, ...rest] = [...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS];
    store.dispatch(setDisabledRelays([`${first}/`]));
    await send(ada.pubkey);
    expect(net.askedRelays).toEqual([rest]);

    store.dispatch(setDisabledRelays([first, ...rest]));
    await send(ada.pubkey);
    expect(net.askedRelays).toHaveLength(1);
  });

  it("goes by the person's own newest list", async () => {
    const forged = { ...list(ada, ["wss://trap.example"], 300), content: "changed" };
    net.lists = [
      list(ada, ["wss://new.example"], 200),
      list(ada, ["wss://old.example"], 100),
      forged,
      { ...list(bo, ["wss://trap.example"], 400), pubkey: ada.pubkey },
      finalizeEvent({ kind: 1, created_at: 600, tags: [["r", "wss://trap.example"]], content: "" }, ada.key) as NostrEvent,
      list(bo, ["wss://not-asked.example"], 500),
    ];
    await send(ada.pubkey);
    expect(dialed()).toEqual(["wss://new.example"]);
    await send(bo.pubkey); // the list nobody asked for was not kept either
    expect(net.asked).toHaveLength(2);
  });

  it("has a limit for each person, for all of them, and for how many it looks up", async () => {
    const crowd = Array.from({ length: 12 }, person);
    net.lists = crowd.map((p, i) => list(p, [1, 2, 3, 4].map((n) => `wss://r${n}.p${i}.example`)));
    await send(crowd[0].pubkey);
    expect(dialed()).toHaveLength(3);
    Socket.opened = [];
    await send(...crowd.map((p) => p.pubkey));
    expect(net.asked[1]).toHaveLength(9); // ten people, one of them known
    expect(dialed()).toHaveLength(8);
  });

  it("remembers a list, and asks again for a person whose list was not found", async () => {
    net.lists = [list(ada, ["wss://inbox.example"])];
    await send(ada.pubkey, bo.pubkey);
    await send(ada.pubkey, bo.pubkey);
    expect(net.asked).toEqual([[ada.pubkey, bo.pubkey], [bo.pubkey]]);
    expect(dialed()).toHaveLength(2);
  });

  it("asks for nobody when it names only the sender, or nothing that is an account", async () => {
    await send(ME);
    await sendToInboxes(reply, [["p"], ["p", "npub1x"], ["e", ada.pubkey]]);
    expect(net.asked).toEqual([]);
  });

  it("none once another account has signed in", async () => {
    net.lists = [list(ada, ["wss://inbox.example"])];
    const done = sendToInboxes(reply, [["p", ada.pubkey]]);
    store.dispatch(login({ pubkey: bo.pubkey, signerType: "nip07" }));
    await vi.advanceTimersByTimeAsync(3_000);
    await done;
    expect(dialed()).toEqual([]);
  });
});

describe("sendToInboxes: the connection", () => {
  async function dial(...relays: string[]): Promise<Socket[]> {
    net.lists = [list(ada, relays)];
    await send(ada.pubkey);
    return Socket.opened;
  }

  it("carries the event and nothing else, not even a sign-in the relay asks for", async () => {
    const [socket] = await dial("wss://inbox.example");
    expect(socket.sent).toEqual([]);
    socket.onopen?.();
    socket.onmessage?.({ data: '["AUTH","challenge"]' });
    expect(socket.sent.map((f) => JSON.parse(f))).toEqual([["EVENT", reply]]);
    expect(socket.closed).toBe(false);
  });

  it("is its own: the shared ones may carry private messages to the same relay", async () => {
    const [socket] = await dial("wss://inbox.example");
    socket.onopen?.();
    for (const use of shared) expect(use).not.toHaveBeenCalled();
  });

  it.each([true, false])("is closed after the answer (taken: %s)", async (taken) => {
    const [socket] = await dial("wss://inbox.example");
    socket.onopen?.();
    socket.onmessage?.({ data: JSON.stringify(["OK", "reply", taken, ""]) });
    expect(socket.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is closed when no answer comes", async () => {
    const [silent, open] = await dial("wss://silent.example", "wss://open.example");
    open.onopen?.();
    await vi.advanceTimersByTimeAsync(8_000);
    expect([silent.closed, open.closed]).toEqual([true, true]);
  });

  it("goes on to the next when the webview refuses an address", async () => {
    expect((await dial("ws://plain.example", "wss://ok.example")).map((s) => s.url)).toEqual(["wss://ok.example"]);
  });
});
