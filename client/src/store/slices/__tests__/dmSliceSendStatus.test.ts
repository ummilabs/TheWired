import { describe, it, expect } from "vitest";
import { dmSlice, type DMMessage } from "../dmSlice";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { lunaVega, riverChen } from "@/__tests__/fixtures/testUsers";

// Own-message send state follows the mobile app: pending → sent on a relay OK,
// failed when none came; a relay echo of our own wrap rescues a pending or
// failed row; a pending row restored after a relaunch can never resolve.
const { addDMMessage, dmSendResolved, dmChangeStarted, dmChangeSettled, editDMMessage, reactDMMessage, remoteDeleteDMMessage, removeDMReaction, restoreDMState } =
  dmSlice.actions;

const ME = lunaVega.pubkey;
const PEER = riverChen.pubkey;

const own = (overrides: Partial<DMMessage> = {}): DMMessage => ({
  id: "w-self",
  senderPubkey: ME,
  content: "hi",
  createdAt: 1000,
  wrapId: "w-self",
  rumorId: "r".repeat(64),
  ...overrides,
});

function sendPending() {
  const store = createTestStore();
  store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: own({ status: "pending" }) }));
  const row = () => store.getState().dm.messages[PEER][0];
  return { store, row };
}

describe("dmSlice — own-message send status", () => {
  it("a relay OK moves pending to sent; no OK moves it to failed", () => {
    const a = sendPending();
    a.store.dispatch(dmSendResolved({ partnerPubkey: PEER, wrapId: "w-self", ok: true }));
    expect(a.row().status).toBe("sent");

    const b = sendPending();
    b.store.dispatch(dmSendResolved({ partnerPubkey: PEER, wrapId: "w-self", ok: false }));
    expect(b.row().status).toBe("failed");
  });

  it("only a pending row moves (a late answer cannot overturn a settled one)", () => {
    const { store, row } = sendPending();
    store.dispatch(dmSendResolved({ partnerPubkey: PEER, wrapId: "w-self", ok: true }));
    store.dispatch(dmSendResolved({ partnerPubkey: PEER, wrapId: "w-self", ok: false }));
    expect(row().status).toBe("sent");
  });

  it("our own wrap echoed back by a relay rescues a pending or failed row", () => {
    const a = sendPending();
    a.store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: own() }));
    expect(a.row().status).toBe("sent");
    expect(a.store.getState().dm.messages[PEER]).toHaveLength(1);

    const b = sendPending();
    b.store.dispatch(dmSendResolved({ partnerPubkey: PEER, wrapId: "w-self", ok: false }));
    b.store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: own() }));
    expect(b.row().status).toBe("sent");
  });

  it("a pending row restored from a previous session comes back failed", () => {
    const store = createTestStore();
    store.dispatch(
      restoreDMState({
        messages: { [PEER]: [own({ status: "pending" }), own({ id: "w2", wrapId: "w2", status: "sent" }), own({ id: "w3", wrapId: "w3" })] },
      }),
    );
    expect(store.getState().dm.messages[PEER].map((m) => m.status)).toEqual(["failed", "sent", undefined]);
  });
});

// A change we made to a message (edit, delete, reaction, its removal) is
// followed the same way, on the message it belongs to.
describe("dmSlice — changes that have not reached the other side", () => {
  const anchor = { partnerPubkey: PEER, rumorId: "r".repeat(64) };
  const withMessage = (over: Partial<DMMessage> = {}) => {
    const store = createTestStore();
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: own(over) }));
    return { store, row: () => store.getState().dm.messages[PEER][0] };
  };

  it("the answer settles the attempt it belongs to: gone when delivered, marked when not", () => {
    const { store, row } = withMessage();
    store.dispatch(dmChangeStarted({ ...anchor, change: { type: "edit", wrapId: "w1" } }));
    store.dispatch(dmChangeStarted({ ...anchor, change: { type: "react", emoji: "🔥", wrapId: "w2" } }));
    store.dispatch(dmChangeSettled({ ...anchor, wrapId: "w1", ok: false }));
    store.dispatch(dmChangeSettled({ ...anchor, wrapId: "w2", ok: true }));
    expect(row().unsent).toEqual([{ type: "edit", wrapId: "w1", failed: true }]);
    store.dispatch(dmChangeSettled({ ...anchor, wrapId: "w1", ok: true }));
    expect(row()).not.toHaveProperty("unsent");
  });

  it("a change takes the place of the one it makes moot", () => {
    const { store, row } = withMessage();
    const start = (change: Parameters<typeof dmChangeStarted>[0]["change"]) => store.dispatch(dmChangeStarted({ ...anchor, change }));
    start({ type: "edit", failed: true });
    start({ type: "react", emoji: "🔥", failed: true });
    start({ type: "react", emoji: "👍", failed: true });
    start({ type: "edit", wrapId: "w2" });
    start({ type: "unreact", emoji: "🔥", wrapId: "w3" });
    expect(row().unsent).toEqual([
      { type: "react", emoji: "👍", failed: true },
      { type: "edit", wrapId: "w2" },
      { type: "unreact", emoji: "🔥", wrapId: "w3" },
    ]);
    start({ type: "delete", wrapId: "w4" });
    expect(row().unsent).toEqual([{ type: "delete", wrapId: "w4" }]);
  });

  it("an edit or a delete from another device of ours ends what was still marked here", () => {
    const { store, row } = withMessage();
    const failed = { type: "edit", failed: true } as const;
    store.dispatch(dmChangeStarted({ ...anchor, change: failed }));
    store.dispatch(editDMMessage({ ...anchor, newContent: "newer", editedAt: 2000, senderPubkey: ME, wrapId: "w-other" }));
    expect(row().unsent).toBeUndefined();
    store.dispatch(dmChangeStarted({ ...anchor, change: failed }));
    store.dispatch(remoteDeleteDMMessage({ ...anchor, senderPubkey: ME, wrapId: "w-other-2" }));
    expect(row().unsent).toBeUndefined();
  });

  const by = { ...anchor, wrapId: "w1" };
  const changes = {
    "an edit": { change: { type: "edit" }, apply: editDMMessage({ ...by, newContent: "newer", editedAt: 2000, senderPubkey: ME }) },
    "a delete": { change: { type: "delete" }, apply: remoteDeleteDMMessage({ ...by, senderPubkey: ME }) },
    "a reaction": { change: { type: "react", emoji: "🔥" }, apply: reactDMMessage({ ...by, emoji: "🔥", reactorPubkey: ME }) },
    "a removed reaction": { change: { type: "unreact", emoji: "🔥" }, apply: removeDMReaction({ ...by, emoji: "🔥", reactorPubkey: ME }) },
  } as const;

  it.each(
    (Object.keys(changes) as (keyof typeof changes)[]).flatMap((type) => [[type, "while the app runs"] as const, [type, "after a relaunch"] as const]),
  )("our own copy of %s that comes back from a relay clears its mark, %s", (type, when) => {
    let { store } = withMessage();
    store.dispatch(changes[type].apply);
    store.dispatch(dmChangeStarted({ ...anchor, change: { ...changes[type].change, wrapId: "w1" } }));
    store.dispatch(dmChangeStarted({ ...anchor, change: { type: "react", emoji: "👍", failed: true } }));
    store.dispatch(dmChangeSettled({ ...anchor, wrapId: "w1", ok: false }));
    if (when === "after a relaunch") {
      const { messages, contacts, processedWrapIds } = store.getState().dm;
      store = createTestStore();
      store.dispatch(restoreDMState({ messages, contacts, processedWrapIds }));
    }
    const row = () => store.getState().dm.messages[PEER][0];
    expect(row().unsent).toHaveLength(2);
    const saved = store.getState().dm.mutationCounter;

    store.dispatch(changes[type].apply);

    // Only the one that came back: but nothing outlives a delete.
    expect(row().unsent).toEqual(type === "a delete" ? undefined : [{ type: "react", emoji: "👍", failed: true }]);
    expect(store.getState().dm.mutationCounter).toBeGreaterThan(saved);
  });

  it("a change still waiting when the app was closed is marked after a relaunch", () => {
    const { store } = withMessage();
    store.dispatch(dmChangeStarted({ ...anchor, change: { type: "delete", wrapId: "w1" } }));
    const saved = store.getState().dm;
    const next = createTestStore();
    next.dispatch(restoreDMState({ messages: saved.messages, contacts: saved.contacts }));
    expect(next.getState().dm.messages[PEER][0].unsent).toEqual([{ type: "delete", wrapId: "w1", failed: true }]);
  });
});
