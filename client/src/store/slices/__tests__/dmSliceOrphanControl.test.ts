import { describe, it, expect } from "vitest";
import { dmSlice, MAX_PENDING_DM_CONTROL_SENDERS, MAX_PENDING_DM_CONTROL_TARGETS, type DMMessage } from "../dmSlice";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { lunaVega, riverChen } from "@/__tests__/fixtures/testUsers";

// The gift-wrap backlog arrives in random order (wrap created_at is
// randomised), so an edit or delete can land before the message it points at.
// Like reactions, such control rumors are parked by anchor and replayed when
// the anchor arrives — and, unlike reactions, they survive a relaunch.
const { addDMMessage, editDMMessage, moveDMs, remoteDeleteDMMessage, restoreDMState } = dmSlice.actions;

const ME = lunaVega.pubkey;
const PEER = riverChen.pubkey;
const R1 = "1".repeat(64);

const fromPeer = (over: Partial<DMMessage> = {}): DMMessage => ({
  id: "w-peer", senderPubkey: PEER, content: "original", createdAt: 1000, wrapId: "w-peer", rumorId: R1, ...over,
});

describe("dmSlice — edits and deletes that arrive before their anchor", () => {
  it("an edit arriving first is applied when the message lands, and its wrap stays deduped", () => {
    const store = createTestStore();
    store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent: "fixed", editedAt: 2000, senderPubkey: PEER, wrapId: "w-edit" }));
    expect(store.getState().dm.messages[PEER]).toBeUndefined();
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: fromPeer() }));
    const msg = store.getState().dm.messages[PEER][0];
    expect(msg.editedContent).toBe("fixed");
    expect(msg.editedAt).toBe(2000);
    expect(store.getState().dm.processedWrapIdSet["w-edit"]).toBe(true);
    expect(store.getState().dm.pendingControl[R1]).toBeUndefined();
    // The same edit wrap redelivered later is a no-op.
    store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent: "again", editedAt: 3000, senderPubkey: PEER, wrapId: "w-edit" }));
    expect(store.getState().dm.messages[PEER][0].editedContent).toBe("fixed");
  });

  it("a message that moves takes what waits for it in the other conversation", () => {
    const store = createTestStore();
    const ROOM = "7".repeat(64);
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: fromPeer() }));
    store.dispatch(editDMMessage({ partnerPubkey: ROOM, rumorId: R1, newContent: "fixed", editedAt: 2000, senderPubkey: PEER, wrapId: "w-edit" }));
    store.dispatch(moveDMs({ from: PEER, to: ROOM, messages: store.getState().dm.messages[PEER] }));
    const { messages, contacts, pendingControl } = store.getState().dm;
    expect(messages).toEqual({ [ROOM]: [expect.objectContaining({ content: "original", editedContent: "fixed", editedAt: 2000 })] });
    expect(contacts.map((c) => c.lastMessagePreview)).toEqual(["fixed"]);
    expect(pendingControl).toEqual({});
  });

  it("a delete arriving first tombstones the message when it lands; the preview skips it", () => {
    const store = createTestStore();
    store.dispatch(remoteDeleteDMMessage({ partnerPubkey: PEER, rumorId: R1, senderPubkey: PEER, wrapId: "w-del" }));
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: fromPeer({ content: "secret" }) }));
    const msg = store.getState().dm.messages[PEER][0];
    expect(msg.isDeleted).toBe(true);
    expect(msg.content).toBe("");
    expect(store.getState().dm.contacts[0].lastMessagePreview).not.toBe("secret");
  });

  it("parked control from a non-author is dropped at replay (ownership gate still holds)", () => {
    const store = createTestStore();
    store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent: "tampered", editedAt: 2000, senderPubkey: ME, wrapId: "w-forge" }));
    store.dispatch(remoteDeleteDMMessage({ partnerPubkey: PEER, rumorId: R1, senderPubkey: ME, wrapId: "w-forge-del" }));
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: fromPeer() }));
    const msg = store.getState().dm.messages[PEER][0];
    expect(msg.editedContent).toBeUndefined();
    expect(msg.isDeleted).toBeUndefined();
    expect(msg.content).toBe("original");
  });

  it("edit then delete parked for one anchor replay in arrival order", () => {
    const store = createTestStore();
    store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent: "v2", editedAt: 2000, senderPubkey: PEER, wrapId: "w-e" }));
    store.dispatch(remoteDeleteDMMessage({ partnerPubkey: PEER, rumorId: R1, senderPubkey: PEER, wrapId: "w-d" }));
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: fromPeer() }));
    const msg = store.getState().dm.messages[PEER][0];
    expect(msg.isDeleted).toBe(true);
    expect(msg.editedContent).toBeUndefined();
  });

  it("a legacy edit anchored on the WRAP id (no rumorId on the sender's side) replays too", () => {
    const store = createTestStore();
    store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: "w-peer", newContent: "fixed", editedAt: 2000, senderPubkey: PEER, wrapId: "w-edit" }));
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: fromPeer() }));
    expect(store.getState().dm.messages[PEER][0].editedContent).toBe("fixed");
    expect(store.getState().dm.pendingControl["w-peer"]).toBeUndefined();
  });

  it("the parking lot is bounded: the oldest anchors are evicted past the cap", () => {
    const store = createTestStore();
    for (let i = 0; i <= MAX_PENDING_DM_CONTROL_TARGETS; i++) {
      const rumorId = i.toString(16).padStart(64, "0");
      store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId, newContent: "x", editedAt: 1, senderPubkey: PEER, wrapId: `w-${i}` }));
    }
    const parked = store.getState().dm.pendingControl;
    expect(Object.keys(parked)).toHaveLength(MAX_PENDING_DM_CONTROL_TARGETS);
    expect(parked["0".repeat(64)]).toBeUndefined();
  });

  it("parked control survives a persistence round-trip and still replays", () => {
    const a = createTestStore();
    a.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent: "fixed", editedAt: 2000, senderPubkey: PEER, wrapId: "w-edit" }));
    const snapshot = a.getState().dm;

    const b = createTestStore();
    b.dispatch(restoreDMState({ messages: {}, contacts: [], processedWrapIds: snapshot.processedWrapIds, pendingControl: snapshot.pendingControl }));
    b.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: fromPeer() }));
    expect(b.getState().dm.messages[PEER][0].editedContent).toBe("fixed");
  });

  it("only the newest of several edits is kept for a message, in whatever order they came", () => {
    const store = createTestStore();
    const edit = (newContent: string, editedAt: number) =>
      store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent, editedAt, senderPubkey: PEER, wrapId: `w-${editedAt}` }));
    edit("v2", 2000);
    edit("v4", 4000);
    edit("v3", 3000);
    expect(store.getState().dm.pendingControl[R1]).toEqual([{ type: "edit", content: "v4", editedAt: 4000, sender: PEER }]);
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: fromPeer() }));
    const msg = store.getState().dm.messages[PEER][0];
    expect(msg.editedContent).toBe("v4");
    expect(msg.editedAt).toBe(4000);
  });

  it("a parked delete replaces the edits, and an edit that comes after it leaves no text behind", () => {
    const store = createTestStore();
    store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent: "v2", editedAt: 2000, senderPubkey: PEER, wrapId: "w-e" }));
    store.dispatch(remoteDeleteDMMessage({ partnerPubkey: PEER, rumorId: R1, senderPubkey: PEER, wrapId: "w-d" }));
    store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent: "v3", editedAt: 3000, senderPubkey: PEER, wrapId: "w-e2" }));
    expect(store.getState().dm.pendingControl[R1]).toEqual([{ type: "delete", sender: PEER }]);
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: fromPeer() }));
    const msg = store.getState().dm.messages[PEER][0];
    expect(msg.isDeleted).toBe(true);
    expect(msg.editedContent).toBeUndefined();
  });

  it("someone else's edit does not take the place of the author's", () => {
    const store = createTestStore();
    store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent: "fixed", editedAt: 2000, senderPubkey: PEER, wrapId: "w-e" }));
    store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent: "tampered", editedAt: 9000, senderPubkey: ME, wrapId: "w-forge" }));
    store.dispatch(remoteDeleteDMMessage({ partnerPubkey: PEER, rumorId: R1, senderPubkey: ME, wrapId: "w-forge-del" }));
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: fromPeer() }));
    const msg = store.getState().dm.messages[PEER][0];
    expect(msg.editedContent).toBe("fixed");
    expect(msg.isDeleted).toBeUndefined();
  });

  it("one message keeps parked entries of a bounded number of people", () => {
    const store = createTestStore();
    for (let i = 0; i < 50; i++) {
      const sender = i.toString(16).padStart(64, "0");
      store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent: "x", editedAt: i, senderPubkey: sender, wrapId: `w-${i}` }));
    }
    expect(store.getState().dm.pendingControl[R1]).toHaveLength(MAX_PENDING_DM_CONTROL_SENDERS);
  });

  it("a long list saved by an earlier version is brought down to what matters", () => {
    const store = createTestStore();
    store.dispatch(editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent: "v3", editedAt: 3000, senderPubkey: PEER, wrapId: "w-e3" }));
    store.dispatch(restoreDMState({
      messages: {},
      contacts: [],
      pendingControl: {
        [R1]: [
          { type: "edit", content: "v4", editedAt: 4000, sender: PEER },
          { type: "edit", content: "v2", editedAt: 2000, sender: PEER },
          { type: "edit", content: "forged", editedAt: 9000, sender: ME },
        ],
      },
    }));
    expect(store.getState().dm.pendingControl[R1]).toEqual([
      { type: "edit", content: "v4", editedAt: 4000, sender: PEER },
      { type: "edit", content: "forged", editedAt: 9000, sender: ME },
    ]);
  });

  it("a restored message whose body is only an npub or a hex id is kept (no base64 scrub)", () => {
    const store = createTestStore();
    const npub = "npub1" + "q".repeat(58);
    const hex = "deadbeef".repeat(8);
    store.dispatch(restoreDMState({
      messages: { [PEER]: [fromPeer({ wrapId: "w1", content: npub }), fromPeer({ wrapId: "w2", content: hex, createdAt: 1001 })] },
      contacts: [{ pubkey: PEER, lastMessageAt: 1001, lastMessagePreview: hex, unreadCount: 0 }],
    }));
    expect(store.getState().dm.messages[PEER].map((m) => m.content)).toEqual([npub, hex]);
    expect(store.getState().dm.contacts).toHaveLength(1);
  });
});

// The same rule once the message is here: relays hand wraps over in no
// particular order, and a device that was away gets them all at once.
describe("dmSlice — edits of a message that is here", () => {
  const withMessage = () => {
    const store = createTestStore();
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: fromPeer() }));
    return store;
  };
  const edit = (newContent: string, editedAt: number) =>
    editDMMessage({ partnerPubkey: PEER, rumorId: R1, newContent, editedAt, senderPubkey: PEER, wrapId: `w-${newContent}` });

  it("an older edit that arrives after a newer one changes nothing", () => {
    const store = withMessage();
    store.dispatch(edit("v3", 3000));
    const { mutationCounter } = store.getState().dm;
    store.dispatch(edit("v2", 2000));
    const { dm } = store.getState();
    expect(dm.messages[PEER][0].editedContent).toBe("v3");
    expect(dm.messages[PEER][0].editedAt).toBe(3000);
    expect(dm.contacts[0].lastMessagePreview).toBe("v3");
    expect(dm.mutationCounter).toBe(mutationCounter);
    expect(dm.processedWrapIdSet["w-v2"]).toBe(true);
  });

  it("a newer edit applies, and so does one of the same second", () => {
    const store = withMessage();
    store.dispatch(edit("v2", 2000));
    store.dispatch(edit("v3", 3000));
    store.dispatch(edit("v3b", 3000));
    expect(store.getState().dm.messages[PEER][0].editedContent).toBe("v3b");
  });

  it("an edit that arrives after the delete brings no text back", () => {
    const store = withMessage();
    store.dispatch(remoteDeleteDMMessage({ partnerPubkey: PEER, rumorId: R1, senderPubkey: PEER, wrapId: "w-del" }));
    store.dispatch(edit("still here", 3000));
    const msg = store.getState().dm.messages[PEER][0];
    expect(msg.isDeleted).toBe(true);
    expect(msg.content).toBe("");
    expect(msg.editedContent).toBeUndefined();
  });
});
