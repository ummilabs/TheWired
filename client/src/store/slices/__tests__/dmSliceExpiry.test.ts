import { describe, it, expect } from "vitest";
import { dmSlice, type DMMessage } from "../dmSlice";
import { login } from "../identitySlice";
import { addNotification } from "../notificationSlice";
import { emptyDMReadState } from "@ishtarservices/core";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { lunaVega, riverChen } from "@/__tests__/fixtures/testUsers";

// Disappearing messages (docs/DM_WIRE_CONTRACT.md §5): when the time of one is
// up it leaves this device, with every copy of its text.
const { addDMMessage, applyReadStateRecord, deleteDMMessage, editDMMessage, pruneExpiredDMs, remoteDeleteDMMessage, restoreDMState } = dmSlice.actions;

const ME = lunaVega.pubkey;
const PEER = riverChen.pubkey;

/** A message of the other person's, sent at `at` and named after it. */
const at = (createdAt: number, over: Partial<DMMessage> = {}): DMMessage => ({
  id: `w${createdAt}`,
  senderPubkey: PEER,
  content: `sent at ${createdAt}`,
  createdAt,
  wrapId: `w${createdAt}`,
  rumorId: `r${createdAt}`,
  ...over,
});

function storeWith(...messages: DMMessage[]) {
  const store = createTestStore();
  for (const message of messages) store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message }));
  return store;
}
type Store = ReturnType<typeof storeWith>;
const prune = (store: Store, now: number) => store.dispatch(pruneExpiredDMs({ now, myPubkey: ME }));
const texts = (store: Store) => (store.getState().dm.messages[PEER] ?? []).map((m) => m.content);
const row = (store: Store) => store.getState().dm.contacts.find((c) => c.pubkey === PEER);

describe("dmSlice — disappearing messages", () => {
  it("one whose time is up is gone from the conversation, the list's preview and the unread count", () => {
    const store = storeWith(
      at(100, { editedContent: "first, edited" }),
      at(200, { senderPubkey: ME }),
      at(300, { isDeleted: true, content: "" }),
      at(400, { expiresAt: 500 }),
      at(450, { expiresAt: 500 }),
    );
    store.dispatch(deleteDMMessage({ partnerPubkey: PEER, wrapId: "w200" }));
    expect(row(store)).toMatchObject({ unreadCount: 4, lastMessagePreview: "sent at 450" });
    const { mutationCounter } = store.getState().dm;

    prune(store, 500);

    expect(texts(store)).toEqual(["sent at 100", ""]);
    expect(row(store)).toMatchObject({ unreadCount: 2, lastMessagePreview: "first, edited" });
    // The saved copy is rewritten when this moves.
    expect(store.getState().dm.mutationCounter).toBeGreaterThan(mutationCounter);
  });

  it.each([
    ["a newer message has disappeared since", () => storeWith(at(100), at(200), at(400, { expiresAt: 500 }))],
    ["the last word was mine", () => storeWith(at(100), at(200), at(400, { senderPubkey: ME }))],
  ])("what was read on another device is read here too, when %s", (_when, filled) => {
    const store = filled();
    store.dispatch(login({ pubkey: ME, signerType: null }));
    prune(store, 500);
    expect(row(store)?.unreadCount).toBe(2);
    const read = (at: number) => store.dispatch(applyReadStateRecord({ ...emptyDMReadState(), lastRead: { [PEER]: at } }));
    read(100);
    expect(row(store)?.unreadCount).toBe(1);
    read(200);
    expect(row(store)?.unreadCount).toBe(0);
  });

  it("counts only what is still there and unread: neither what was read, nor our own", () => {
    const store = storeWith(at(100), at(200), at(300, { senderPubkey: ME }), at(400, { expiresAt: 500 }));
    store.dispatch(restoreDMState({ lastReadTimestamps: { [PEER]: 200 } }));
    prune(store, 500);
    expect(row(store)?.unreadCount).toBe(0);
  });

  it("nothing is touched while no time is up", () => {
    const store = storeWith(at(100), at(200, { expiresAt: 500 }));
    const before = store.getState().dm;
    prune(store, 499);
    expect(store.getState().dm).toBe(before);
  });

  it("the conversation stays in the list when all of it has disappeared, also after a relaunch", () => {
    const store = storeWith(at(100, { expiresAt: 500 }));
    prune(store, 500);
    expect(row(store)).toMatchObject({ lastMessageAt: 100, lastMessagePreview: "", unreadCount: 0 });

    const { messages, contacts } = store.getState().dm;
    const next = createTestStore();
    next.dispatch(restoreDMState({ messages, contacts }));
    expect(row(next)).toMatchObject({ pubkey: PEER, lastMessagePreview: "" });
    expect(texts(next)).toEqual([]);
  });

  it("a message that was never sent stays, for the person to send again or delete", () => {
    const store = storeWith(
      at(100, { senderPubkey: ME, status: "failed", expiresAt: 500 }),
      at(200, { senderPubkey: ME, status: "sent", expiresAt: 500 }),
    );
    prune(store, 500);
    expect(texts(store)).toEqual(["sent at 100"]);
  });

  it("an edit still waiting for its message goes at the message's time too", () => {
    const store = createTestStore();
    const edit = (rumorId: string, expiresAt?: number) =>
      store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId, newContent: "edited", editedAt: 1, senderPubkey: PEER, expiresAt }));
    edit("r-disappears", 500);
    edit("r-stays");
    prune(store, 499);
    expect(Object.keys(store.getState().dm.pendingControl)).toEqual(["r-disappears", "r-stays"]);
    const { mutationCounter } = store.getState().dm;
    prune(store, 500);
    expect(Object.keys(store.getState().dm.pendingControl)).toEqual(["r-stays"]);
    expect(store.getState().dm.mutationCounter).toBeGreaterThan(mutationCounter);
  });

  it("the bell drops an entry that quotes it, and no other", () => {
    const store = createTestStore();
    const entry = { type: "dm", title: "New direct message", contextId: PEER, timestamp: 1 } as const;
    store.dispatch(addNotification({ ...entry, id: "dm-1", body: "sent at 400", expiresAt: 500 }));
    store.dispatch(addNotification({ ...entry, id: "dm-2", body: "sent at 100" }));
    prune(store, 499);
    expect(store.getState().notifications.notifications).toHaveLength(2);
    prune(store, 500);
    expect(store.getState().notifications.notifications.map((n) => n.id)).toEqual(["dm-2"]);
  });
});

describe("dmSlice — the list's preview after a message is deleted", () => {
  it("shows the newest one left as it reads now", () => {
    const store = storeWith(at(100, { editedContent: "first, edited" }), at(200));
    store.dispatch(deleteDMMessage({ partnerPubkey: PEER, wrapId: "w200" }));
    expect(row(store)?.lastMessagePreview).toBe("first, edited");
  });

  it("does not keep the text of the only message, deleted for everyone", () => {
    const store = storeWith(at(100));
    store.dispatch(remoteDeleteDMMessage({ partnerPubkey: PEER, rumorId: "r100", senderPubkey: PEER }));
    expect(row(store)?.lastMessagePreview).toBe("");
  });
});
