import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import type { NostrEvent } from "@/types/nostr";
import type { Space } from "@/types/space";

/**
 * Where "Ask AI" is offered: on the pages and menus below, with the feature on,
 * and never for an encrypted space. What it hands over is read from the store.
 */
vi.hoisted(() => {
  globalThis.WebSocket = class {
    readyState = 0;
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  } as unknown as typeof WebSocket;
});
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));
vi.mock("@/features/spaces/useSpace", () => ({ useSpace: () => ({ deleteSpace: () => {} }) }));
vi.mock("@/features/spaces/usePermissions", () => ({ usePermissions: () => ({ can: () => false }) }));
vi.mock("@/features/spaces/InviteGenerateModal", () => ({ InviteGenerateModal: () => null }));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { store, resetAll } from "@/store";
import { FEATURE_AI, setFeatureEnabled } from "@/store/slices/featuresSlice";
import { login } from "@/store/slices/identitySlice";
import { addSpace, setActiveSpace, setChannels } from "@/store/slices/spacesSlice";
import { addEvent, indexChatMessage, indexReply } from "@/store/slices/eventsSlice";
import { ChatMessage } from "@/features/chat/ChatMessage";
import { ChannelContextMenu } from "@/features/spaces/ChannelContextMenu";
import { SpaceContextMenu } from "@/features/spaces/SpaceContextMenu";
import { NoteThreadPage } from "@/features/profile/NoteThreadPage";

const ME = "a".repeat(64);
const PLAIN = "plainspace";
const SEALED = "e2e1-" + "0123456789abcdef".repeat(2);

const space = (id: string): Space => ({
  id,
  hostRelay: "wss://r",
  name: id,
  isPrivate: false,
  adminPubkeys: [ME],
  memberPubkeys: [ME],
  feedPubkeys: [],
  mode: "read-write",
  creatorPubkey: ME,
  createdAt: 1,
});

let n = 0;
const event = (kind: number, content: string, tags: string[][] = []): NostrEvent => ({
  id: (++n).toString(16).padStart(64, "0"),
  pubkey: "b".repeat(64),
  created_at: 1_700_000_000 + n,
  kind,
  tags,
  content,
  sig: "0".repeat(128),
});

const show = (ui: ReactElement) => renderWithProviders(ui, { store: store as never });
const nothing = () => {};
const at = { x: 0, y: 0 };

/** Each menu that offers it, for a space holding one chat message. */
const MENUS: [string, string, (spaceId: string, message: NostrEvent) => ReactElement][] = [
  [
    "a chat message",
    "Ask AI",
    (_spaceId, message) => (
      <ChatMessage
        event={message}
        displayContent={message.content}
        isEdited={false}
        isOwnMessage={false}
        canModDelete={false}
        canEdit={false}
        onDeleteForMe={nothing}
        onDeleteForEveryone={nothing}
        onModDelete={nothing}
        onEdit={nothing}
      />
    ),
  ],
  [
    "a space",
    "Catch me up",
    (spaceId) => <SpaceContextMenu open onClose={nothing} spaceId={spaceId} position={at} />,
  ],
  [
    "a channel",
    "Summarize channel",
    () => <ChannelContextMenu open onClose={nothing} channelId="chat" position={at} />,
  ],
];

function enter(spaceId: string): NostrEvent {
  const message = event(9, `the plan of ${spaceId}`, [["h", spaceId], ["channel", "chat"]]);
  store.dispatch(addSpace(space(spaceId)));
  store.dispatch(setChannels({ spaceId, channels: [{ id: "chat", spaceId, type: "chat", label: "chat" }] } as never));
  store.dispatch(setActiveSpace(spaceId));
  store.dispatch(addEvent(message));
  store.dispatch(indexChatMessage({ groupId: spaceId, eventId: message.id }));
  return message;
}

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(setFeatureEnabled({ feature: FEATURE_AI, enabled: true }));
});

/** The menu of a chat message takes a right click; the others are shown open. */
async function open(ui: ReactElement): Promise<void> {
  show(ui);
  const message = screen.queryByText(/^the plan of/);
  if (!message) return;
  fireEvent.contextMenu(message);
  // By role: the closed menu is in the page too, hidden.
  await screen.findByRole("menuitem", { name: "Copy text" });
}

describe.each(MENUS)("the menu of %s", (_what, name, menu) => {
  it("hands its messages to a new chat", async () => {
    await open(menu(PLAIN, enter(PLAIN)));
    fireEvent.click(screen.getByText(name));
    expect(store.getState().ai.pendingContext?.text).toContain("the plan of plainspace");
    expect(store.getState().ui.sidebarMode).toBe("ai");
  });

  it("offers nothing in an encrypted space", async () => {
    await open(menu(SEALED, enter(SEALED)));
    expect(screen.queryByText(name)).toBeNull();
  });

  it("offers nothing while the feature is off", async () => {
    store.dispatch(setFeatureEnabled({ feature: FEATURE_AI, enabled: false }));
    await open(menu(PLAIN, enter(PLAIN)));
    expect(screen.queryByText(name)).toBeNull();
  });
});

describe("the page of a note", () => {
  const ASK = "Ask AI about this thread";

  function thread(rootTags: string[][] = []): NostrEvent {
    const root = event(1, "shall we meet?", rootTags);
    const reply = event(1, "yes, at noon", [["e", root.id, "", "root"]]);
    store.dispatch(addEvent(root));
    store.dispatch(addEvent(reply));
    store.dispatch(indexReply({ parentEventId: root.id, eventId: reply.id }));
    return root;
  }

  it("hands the note and its replies to a new chat", () => {
    show(<NoteThreadPage noteId={thread().id} />);
    fireEvent.click(screen.getByTitle(ASK));
    const context = store.getState().ai.pendingContext;
    expect(context?.kind).toBe("thread");
    expect(context?.text).toMatch(/shall we meet\?[\s\S]*yes, at noon/);
  });

  it("offers nothing while the feature is off, or for content of an encrypted space", () => {
    const sealed = show(<NoteThreadPage noteId={thread([["h", SEALED]]).id} />);
    expect(screen.queryByTitle(ASK)).toBeNull();
    sealed.unmount();

    store.dispatch(setFeatureEnabled({ feature: FEATURE_AI, enabled: false }));
    show(<NoteThreadPage noteId={thread().id} />);
    expect(screen.queryByTitle(ASK)).toBeNull();
  });
});
