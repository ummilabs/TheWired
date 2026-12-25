/**
 * When a message that arrives in an open conversation counts as read: only
 * while it can be seen, which is the window in front and the list at its end.
 * The unread count, the read cursor other devices get, the bell and the read
 * receipt all follow that one rule.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore, type TestStore } from "@/__tests__/helpers/createTestStore";
import { VirtualViewport, userScrollTo, virtualListSettled } from "@/__tests__/helpers/virtualList";
import { lunaVega, riverChen } from "@/__tests__/fixtures/testUsers";
import { addDMMessage, setActiveConversation, type DMMessage as DMMessageType } from "@/store/slices/dmSlice";
import { addNotification } from "@/store/slices/notificationSlice";

const ME = lunaVega.pubkey;
const PEER = riverChen.pubkey;

const sendReceipt = vi.hoisted(() => vi.fn((_conv: string, _status: string, _ids: string[]) => Promise.resolve(true)));
vi.mock("../dmService", () => ({ sendReceipt, sendTyping: vi.fn() }));
vi.mock("../DMMessage", () => ({ DMMessage: ({ message }: { message: DMMessageType }) => <div>{message.content}</div> }));
vi.mock("../DMInput", () => ({ DMInput: () => null }));
vi.mock("../../calling/useCall", () => ({ useCall: () => ({ startCall: vi.fn(), isInCall: false }) }));
vi.mock("../../wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));
vi.mock("../../profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("@/features/profile/UserPopoverContext", () => ({ useUserPopover: () => ({ openUserPopover: () => {} }) }));
vi.mock("../useFriends", () => ({ useFriends: () => [] }));
vi.mock("@/hooks/useFileUpload", () => ({ useFileUpload: () => ({ attachments: [], fileInputRef: { current: null }, dropZoneRef: { current: null } }) }));
vi.mock("@/features/search/SearchPanel", () => ({ SearchPanel: () => null }));

import { DMConversation } from "../DMConversation";

const NOW = Math.floor(Date.now() / 1000);

function message(n: number, createdAt: number, sender = PEER): DMMessageType {
  return { id: `id-${n}`, senderPubkey: sender, content: `dm ${n}`, createdAt, wrapId: `w-${n}`, rumorId: `r-${n}` };
}

let focused = true;
/** The person switches to another app, or back. */
function setFocus(next: boolean) {
  focused = next;
  act(() => {
    window.dispatchEvent(new Event(next ? "focus" : "blur"));
  });
}

/** Open a conversation of `count` earlier messages, the last `unread` of them unread. */
async function open(count: number, unread = 0) {
  const base = createTestStore().getState();
  const messages = Array.from({ length: count }, (_, i) => message(i, NOW - 10_000 + i));
  const store = createTestStore({
    ...base,
    identity: { ...base.identity, pubkey: ME },
    dm: {
      ...base.dm,
      messages: { [PEER]: messages },
      contacts: [{ pubkey: PEER, lastMessageAt: messages[count - 1].createdAt, lastMessagePreview: "", unreadCount: unread }],
    },
  });
  store.dispatch(setActiveConversation(PEER));
  const view = renderWithProviders(
    <VirtualViewport height={600} rowHeight={60}>
      <DMConversation partnerPubkey={PEER} onBack={() => {}} />
    </VirtualViewport>,
    { store },
  );
  await virtualListSettled();
  sendReceipt.mockClear();
  return { store, scroller: view.container.querySelector('[data-virtuoso-scroller="true"]') as HTMLElement };
}

/** A message arrives, with the notification the pipeline raises when it is not being looked at. */
function arrive(store: TestStore, n: number, createdAt: number) {
  act(() => {
    store.dispatch(addDMMessage({ partnerPubkey: PEER, myPubkey: ME, message: message(n, createdAt) }));
    store.dispatch(addNotification({ id: `n-${n}`, type: "dm", title: "", body: "", contextId: PEER, timestamp: Date.now() }));
  });
}

function readState(store: TestStore) {
  const { dm, notifications } = store.getState();
  return {
    unread: dm.contacts[0].unreadCount,
    cursor: dm.lastReadTimestamps[PEER],
    bell: notifications.notifications.filter((n) => !n.read).length,
    receipts: sendReceipt.mock.calls.flatMap((c) => c[2]),
  };
}

beforeEach(() => {
  focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  sendReceipt.mockClear();
});
afterEach(() => vi.restoreAllMocks());

describe("reading an open conversation", () => {
  it("a message that arrives while it is looked at is read, and the cursor moves to it", async () => {
    const { store } = await open(3);
    arrive(store, 9, NOW + 5);
    expect(readState(store)).toEqual({ unread: 0, cursor: NOW + 5, bell: 0, receipts: ["r-9"] });
  });

  it("one that arrives while another app is in front is unread until the person is back", async () => {
    const { store } = await open(3);
    const { cursor } = readState(store);
    setFocus(false);
    arrive(store, 9, NOW + 5);
    expect(readState(store)).toEqual({ unread: 1, cursor, bell: 1, receipts: [] });

    setFocus(true);
    expect(readState(store)).toEqual({ unread: 0, cursor: NOW + 5, bell: 0, receipts: ["r-9"] });
  });

  it("one that arrives below while the reader is up in the history is unread until they reach it", async () => {
    const { store, scroller } = await open(200);
    act(() => userScrollTo(scroller, { scrollTop: 9400, scrollHeight: 10_000, clientHeight: 600 }));
    act(() => userScrollTo(scroller, { scrollTop: 5000, scrollHeight: 10_000, clientHeight: 600 }));
    const { cursor } = readState(store);
    arrive(store, 999, NOW + 5);
    expect(readState(store)).toEqual({ unread: 1, cursor, bell: 1, receipts: [] });

    act(() => userScrollTo(scroller, { scrollTop: 9460, scrollHeight: 10_060, clientHeight: 600 }));
    expect(readState(store)).toEqual({ unread: 0, cursor: NOW + 5, bell: 0, receipts: ["r-999"] });
  });

  it("a conversation that opened on its unread divider and fits the window is at its end too", async () => {
    const { store } = await open(4, 2);
    expect(store.getState().dm.unreadDividers[PEER]).toBe(2);
    arrive(store, 9, NOW + 5);
    expect(readState(store)).toMatchObject({ unread: 0, cursor: NOW + 5 });
  });
});
