/**
 * The composer's "Replying to" and "Editing" banners quote a message. When it
 * disappears or is deleted meanwhile, the quote goes with it; anything else
 * that happens to it leaves what the person is doing alone.
 */
import { describe, it, expect, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { VirtualViewport, virtualListSettled } from "@/__tests__/helpers/virtualList";
import { lunaVega, riverChen } from "@/__tests__/fixtures/testUsers";
import {
  addDMMessage,
  deleteDMMessage,
  pruneExpiredDMs,
  reactDMMessage,
  remoteDeleteDMMessage,
  type DMMessage as DMMessageType,
} from "@/store/slices/dmSlice";

const ME = lunaVega.pubkey;
const PEER = riverChen.pubkey;

vi.mock("../dmService", () => ({ sendReceipt: vi.fn(async () => true), sendTyping: vi.fn() }));
vi.mock("../DMMessage", () => ({
  DMMessage: ({ message, onReply, onEdit }: { message: DMMessageType; onReply: (m: DMMessageType) => void; onEdit: (m: DMMessageType) => void }) => (
    <div>
      <button onClick={() => onReply(message)}>reply</button>
      <button onClick={() => onEdit(message)}>edit</button>
    </div>
  ),
}));
vi.mock("../DMInput", () => ({ DMInput: () => null }));
vi.mock("../../calling/useCall", () => ({ useCall: () => ({ startCall: vi.fn(), isInCall: false }) }));
vi.mock("../../wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));
vi.mock("../../profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("@/features/profile/UserPopoverContext", () => ({ useUserPopover: () => ({ openUserPopover: () => {} }) }));
vi.mock("../useFriends", () => ({ useFriends: () => [] }));
vi.mock("@/hooks/useFileUpload", () => ({ useFileUpload: () => ({ attachments: [], fileInputRef: { current: null }, dropZoneRef: { current: null } }) }));
vi.mock("@/features/search/SearchPanel", () => ({ SearchPanel: () => null }));

import { DMConversation } from "../DMConversation";

const anchor = { partnerPubkey: PEER, rumorId: "r1" };

async function open() {
  const store = createTestStore();
  store.dispatch(
    addDMMessage({
      partnerPubkey: PEER,
      myPubkey: ME,
      message: { id: "w1", wrapId: "w1", rumorId: "r1", senderPubkey: ME, content: "for an hour", createdAt: 1000, expiresAt: 4600 },
    }),
  );
  renderWithProviders(
    <VirtualViewport height={600} rowHeight={60}>
      <DMConversation partnerPubkey={PEER} onBack={() => {}} />
    </VirtualViewport>,
    { store },
  );
  await virtualListSettled();
  return store;
}

describe.each(["reply", "edit"])("the %s banner", (action) => {
  it.each([
    ["disappears", pruneExpiredDMs({ now: 4600, myPubkey: ME })],
    ["is deleted for everyone", remoteDeleteDMMessage({ ...anchor, senderPubkey: ME })],
    ["is deleted here", deleteDMMessage({ partnerPubkey: PEER, wrapId: "w1" })],
  ])("goes when its message %s", async (_what, gone) => {
    const store = await open();
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(screen.getByText("for an hour")).toBeInTheDocument();
    act(() => void store.dispatch(gone));
    expect(screen.queryByText("for an hour")).toBeNull();
  });

  it("stays when somebody reacts to the message", async () => {
    const store = await open();
    fireEvent.click(screen.getByRole("button", { name: action }));
    act(() => void store.dispatch(reactDMMessage({ ...anchor, emoji: "🔥", reactorPubkey: PEER })));
    expect(screen.getByText("for an hour")).toBeInTheDocument();
  });
});
