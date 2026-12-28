/**
 * The text of an edit is in the message box only as long as the edit lasts.
 * However the edit ends, the box holds what the person was writing before,
 * so Enter never sends an old message's text as a new one.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore, type TestStore } from "@/__tests__/helpers/createTestStore";
import { VirtualViewport, virtualListSettled } from "@/__tests__/helpers/virtualList";
import { lunaVega, riverChen, zaraWilliams } from "@/__tests__/fixtures/testUsers";
import { forgetDrafts } from "@/features/drafts/messageDrafts";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";
import {
  addDMMessage,
  pruneExpiredDMs,
  remoteDeleteDMMessage,
  type DMMessage as DMMessageType,
} from "@/store/slices/dmSlice";

const ME = lunaVega.pubkey;
const PEER = riverChen.pubkey;
const OTHER = zaraWilliams.pubkey;

const service = vi.hoisted(() => ({
  sendDM: vi.fn(async () => {}),
  editDM: vi.fn(async (..._args: unknown[]) => {}),
  sendReceipt: vi.fn(async () => true),
  sendTyping: vi.fn(),
}));
vi.mock("../dmService", () => service);
vi.mock("../DMMessage", () => ({
  DMMessage: ({ message, onReply, onEdit }: { message: DMMessageType; onReply: (m: DMMessageType) => void; onEdit: (m: DMMessageType) => void }) => (
    <div>
      <button onClick={() => onReply(message)}>reply {message.wrapId}</button>
      <button onClick={() => onEdit(message)}>edit {message.wrapId}</button>
    </div>
  ),
}));
vi.mock("../../calling/useCall", () => ({ useCall: () => ({ startCall: vi.fn(), isInCall: false }) }));
vi.mock("../../wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));
vi.mock("../../profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("@/features/profile/UserPopoverContext", () => ({ useUserPopover: () => ({ openUserPopover: () => {} }) }));
vi.mock("../useFriends", () => ({ useFriends: () => [] }));
vi.mock("@/hooks/useFileUpload", () => ({
  useFileUpload: () => ({ attachments: [], fileInputRef: { current: null }, dropZoneRef: { current: null }, clearAttachments: () => {} }),
}));
vi.mock("@/features/search/SearchPanel", () => ({ SearchPanel: () => null }));

import { DMConversation } from "../DMConversation";

const view = (partner: string) => (
  <VirtualViewport height={600} rowHeight={60}>
    <DMConversation partnerPubkey={partner} onBack={() => {}} />
  </VirtualViewport>
);

const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const enter = () => fireEvent.keyDown(box(), { key: "Enter" });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

let store: TestStore;
let show: (partner: string) => void;

beforeEach(async () => {
  vi.clearAllMocks();
  forgetDrafts();
  resetRetainedStateForTests();
  store = createTestStore();
  const mine = (wrapId: string, content: string, createdAt: number, expiresAt?: number) =>
    store.dispatch(
      addDMMessage({
        partnerPubkey: PEER,
        myPubkey: ME,
        message: { id: wrapId, wrapId, rumorId: `r-${wrapId}`, senderPubkey: ME, content, createdAt, expiresAt },
      }),
    );
  mine("w1", "for an hour", 1000, 4600);
  mine("w2", "for good", 1001);
  const { rerender } = renderWithProviders(view(PEER), { store });
  await virtualListSettled();
  show = (partner) => rerender(view(partner));
});

const endings: [string, () => void][] = [
  ["its message disappears", () => void store.dispatch(pruneExpiredDMs({ now: 4600, myPubkey: ME }))],
  [
    "its message is deleted on another device",
    () => void store.dispatch(remoteDeleteDMMessage({ partnerPubkey: PEER, rumorId: "r-w1", senderPubkey: ME })),
  ],
  ["another conversation is opened", () => show(OTHER)],
  ["the person answers a message instead", () => press("reply w2")],
];

describe("the text of an edit", () => {
  it.each(endings)("leaves the box when %s, and Enter then sends nothing", (_how, end) => {
    press("edit w1");
    expect(box().value).toBe("for an hour");
    act(end);
    expect(box().value).toBe("");
    enter();
    expect(service.sendDM).not.toHaveBeenCalled();
    expect(service.editDM).not.toHaveBeenCalled();
  });

  it("gives way to what was being written before, also after a second edit", () => {
    type("half a thought");
    press("edit w1");
    press("edit w2");
    expect(box().value).toBe("for good");
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(box().value).toBe("half a thought");
  });

  it("is sent once, and what is typed while that takes its time stays", async () => {
    let signed!: () => void;
    service.editDM.mockImplementationOnce(() => new Promise<void>((r) => { signed = r; }));
    type("half a thought");
    press("edit w1");
    type("for a day");
    enter();
    expect(service.editDM).toHaveBeenCalledWith(PEER, "r-w1", "for a day", 1000);
    expect(box().value).toBe("half a thought");
    type("a whole thought");
    await act(async () => signed());
    expect(box().value).toBe("a whole thought");
    enter();
    expect(service.sendDM).toHaveBeenCalledWith(PEER, "a whole thought", undefined, undefined);
    expect(service.editDM).toHaveBeenCalledTimes(1);
  });
});
