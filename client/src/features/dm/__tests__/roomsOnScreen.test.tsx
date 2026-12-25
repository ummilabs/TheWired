/**
 * A room and a person on screen (docs/DM_WIRE_CONTRACT.md §4). A room is called
 * by its title and its people, never by its id, which is nobody's key. A person
 * who is picked gets a chat, even when a room goes by their key.
 */
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";

const h = vi.hoisted(() => ({
  /** Whose profiles were asked for. */
  asked: [] as (string | null)[],
  found: [] as { pubkey: string; profile: { name: string } }[],
  query: "",
  sendDM: vi.fn<(to: string, text: string) => Promise<string | undefined>>(async () => undefined),
  sendDMFile: vi.fn<(to: string, file: { url: string }) => Promise<{ conversationId: string; wrapId: string; rumorId: string }>>(),
  /** What the message box does when a message is sent. */
  onSend: null as null | ((text: string, emoji: undefined, files: { dmFile: { url: string } }[]) => Promise<void>),
}));
const NAMES: Record<string, string> = {};

vi.mock("@/features/profile/useProfile", () => ({
  useProfile: (key: string | null) => {
    h.asked.push(key);
    return { profile: key && NAMES[key] ? { name: NAMES[key] } : null };
  },
}));
vi.mock("@/features/search/useUserSearch", () => ({
  useUserSearch: () => ({ query: h.query, setQuery: () => {}, results: h.found, isSearching: false }),
}));
vi.mock("@/features/calling/useCall", () => ({ useCall: () => ({ startCall: vi.fn(), isInCall: false }) }));
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));
vi.mock("@/features/profile/useFollowData", () => ({ useFollowData: () => ({ following: [] }) }));
vi.mock("@/features/profile/useMutualFollow", () => ({ useMutualFollow: () => ({}) }));
vi.mock("@/features/profile/UserPopoverCard", () => ({
  UserPopoverCard: ({ pubkey, onMessage }: { pubkey: string; onMessage: (key: string) => void }) => (
    <button onClick={() => onMessage(pubkey)}>Message</button>
  ),
}));
vi.mock("@/lib/api/invites", () => ({ createInvite: async () => ({ data: { code: "Ab3dEf9h" } }) }));
vi.mock("../dmService", () => ({ sendDM: h.sendDM, sendDMFile: h.sendDMFile, sendReceipt: async () => false, createRoom: vi.fn() }));
vi.mock("../DMInput", () => ({
  DMInput: ({ onSend }: { onSend: typeof h.onSend }) => {
    h.onSend = onSend;
    return null;
  },
}));
vi.mock("../DMMessage", () => ({
  DMMessage: ({ message, isGrouped }: { message: DMMessage; isGrouped: boolean }) => (
    <p>{isGrouped ? message.content : `${NAMES[message.senderPubkey]}: ${message.content}`}</p>
  ),
}));
vi.mock("@/features/music/SearchInput", () => ({ SearchInput: () => null }));
vi.mock("@/features/search/UserSearchInput", () => ({ UserSearchInput: () => null }));
vi.mock("@/features/notifications/NotificationBell", () => ({ NotificationBell: () => null }));
vi.mock("@/components/layout/ThemeQuickPicker", () => ({ ThemeQuickPicker: () => null }));

import { store, resetAll } from "@/store";
import { login, setFollowList } from "@/store/slices/identitySlice";
import { addFriendRequest } from "@/store/slices/friendRequestSlice";
import { addDMMessage, addRoom, setActiveConversation, type DMMessage } from "@/store/slices/dmSlice";
import { VirtualViewport, virtualListSettled } from "@/__tests__/helpers/virtualList";
import { resetPlacement } from "@/lib/nostr/dmPlacement";
import { TopBar } from "@/components/layout/TopBar";
import { RecipientPickerModal } from "@/components/sharing/RecipientPickerModal";
import { ProfileSidePanel } from "@/features/profile/ProfileSidePanel";
import { UserPopoverProvider, useUserPopover } from "@/features/profile/UserPopoverContext";
import { InviteGenerateModal } from "@/features/spaces/InviteGenerateModal";
import { DMContactPanel } from "../DMContactPanel";
import { DMConversation } from "../DMConversation";
import { DMSidebar } from "../DMSidebar";
import { NewDMModal } from "../NewDMModal";

const ME = "a".repeat(64);
const LUNA = "b".repeat(64);
const MARCUS = "c".repeat(64);
const ZARA = "d".repeat(64);
const ROOM = "7".repeat(64);
Object.assign(NAMES, { [ME]: "me", [LUNA]: "luna", [MARCUS]: "marcus", [ZARA]: "zara" });

const show = (ui: ReactNode, route = "/dm") =>
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[route]}>{ui}</MemoryRouter>
    </Provider>,
  );
const room = (conversationId: string, subject?: string) =>
  store.dispatch(addRoom({ conversationId, participants: [MARCUS, ZARA], subject }));
const noop = () => {};

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  resetPlacement();
  Object.assign(h, { asked: [], found: [], query: "" });
  h.sendDM.mockClear();
});

describe("a room", () => {
  const places: [string, () => ReactNode][] = [
    ["the sidebar", () => <DMSidebar activePartner={ROOM} onSelectContact={noop} />],
    ["its header", () => <DMConversation partnerPubkey={ROOM} onBack={noop} />],
    ["the side panel", () => <DMContactPanel />],
    ["the top bar", () => <TopBar sidebarExpanded onToggleSidebar={noop} />],
    ["the list to share to", () => <RecipientPickerModal open onClose={noop} onSelect={noop} />],
  ];

  it.each(places)("is called by its title in %s, or by how many are in it", (_where, place) => {
    room(ROOM);
    store.dispatch(setActiveConversation(ROOM));
    const { unmount } = show(place());
    expect(screen.getByText("Room · 3 people")).toBeTruthy(); // marcus, zara and me
    unmount();
    room(ROOM, "Trip");
    show(place());
    expect(screen.getByText("Trip")).toBeTruthy();
    expect(h.asked).not.toContain(ROOM);
  });

  it("lists everybody in it, me too", () => {
    room(ROOM);
    store.dispatch(setActiveConversation(ROOM));
    show(<DMContactPanel />);
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["me", "marcus", "zara"]);
  });
});

describe("several files that are sent at once", () => {
  const GROUP = [ME, MARCUS, ZARA].join(",");
  /** Where each of them goes, when they turn out to be in `place`. */
  const send = async (place: string) => {
    room(ROOM);
    show(<DMConversation partnerPubkey={ROOM} onBack={noop} />);
    const went: [string, string][] = [];
    h.sendDM.mockImplementation(async (to, text) => {
      went.push([to, text]);
      return place;
    });
    h.sendDMFile.mockImplementation(async (to, { url }) => {
      went.push([to, url]);
      return { conversationId: place, wrapId: "w", rumorId: "r" };
    });
    await act(() => h.onSend!("look", undefined, ["1", "2", "3"].map((url) => ({ dmFile: { url } }))));
    return went;
  };

  it("go to the room, the text with the first", async () => {
    expect(await send(ROOM)).toEqual([[ROOM, "1"], [ROOM, "look"], [ROOM, "2"], [ROOM, "3"]]);
  });

  it("go along when the room gets another id meanwhile", async () => {
    expect(await send(GROUP)).toEqual([[ROOM, "1"], [GROUP, "look"], [GROUP, "2"], [GROUP, "3"]]);
  });
});

describe("somebody who joins a room later", () => {
  const KAI = "e".repeat(64);
  NAMES[KAI] = "kai";
  let n = 0;
  const says = (senderPubkey: string, content: string, names: string[]) => {
    const id = `w${++n}`;
    store.dispatch(
      addDMMessage({ partnerPubkey: ROOM, myPubkey: ME, message: { id, wrapId: id, senderPubkey, content, createdAt: 1000 + n }, room: { names } }),
    );
  };
  const thread = async () => {
    const { container } = show(
      <VirtualViewport height={600} rowHeight={40}>
        <DMConversation partnerPubkey={ROOM} onBack={noop} />
      </VirtualViewport>,
    );
    await virtualListSettled();
    return [...container.querySelectorAll("[data-wrap-id] p")].map((line) => line.textContent);
  };

  it("is announced where a member brings them in", async () => {
    says(MARCUS, "hi all", [MARCUS, ZARA]);
    says(ZARA, "hi", [MARCUS, ZARA]);
    says(ZARA, "this is kai and luna", [MARCUS, ZARA, KAI, LUNA]);
    says(KAI, "hello", [MARCUS, ZARA, KAI, LUNA]);
    expect(await thread()).toEqual(["marcus: hi all", "zara: hi", "zara added kai and luna", "zara: this is kai and luna", "kai: hello"]);
  });

  it("also below the last message, when the one that names them is dated before the others", async () => {
    says(MARCUS, "hi all", [MARCUS, ZARA]);
    store.dispatch(
      addDMMessage({
        partnerPubkey: ROOM,
        myPubkey: ME,
        message: { id: "old", wrapId: "old", senderPubkey: ZARA, content: "this is kai", createdAt: 500 },
        room: { names: [ZARA, MARCUS, KAI] },
      }),
    );
    expect(await thread()).toEqual(["zara: this is kai", "marcus: hi all", "zara added kai"]);
  });

  it("also when it was me", async () => {
    says(MARCUS, "hi all", [MARCUS, ZARA]);
    says(ME, "meet kai", [MARCUS, ZARA, KAI]);
    expect(await thread()).toEqual(["marcus: hi all", "You added kai", "me: meet kai"]);
  });

  it("is not announced for the people who were there from the start", async () => {
    says(MARCUS, "hi all", [MARCUS, ZARA]);
    says(ZARA, "hi", [MARCUS]);
    expect(await thread()).toEqual(["marcus: hi all", "zara: hi"]);
  });
});

describe("a person whose key a room goes by", () => {
  /** Luna is a friend, and a room has luna's key for its id. */
  beforeEach(() => {
    room(LUNA);
    store.dispatch(addFriendRequest({ id: "fr", pubkey: LUNA, message: "", createdAt: 1, status: "accepted", direction: "incoming" }));
    store.dispatch(setFollowList({ follows: [LUNA], createdAt: 1 }));
  });
  const rooms = () => store.getState().dm.contacts.filter((c) => c.isRoom).map((c) => c.pubkey);

  const onSelect = vi.fn(() => expect(rooms()).not.toContain(LUNA));
  function OpenPopover() {
    const { openUserPopover } = useUserPopover();
    return <button onClick={(e) => openUserPopover(LUNA, e.currentTarget)}>luna</button>;
  }
  const picks: [string, () => void | Promise<void>][] = [
    ["in the friends list", () => {
      show(<DMSidebar activePartner={null} onSelectContact={onSelect} />);
      fireEvent.click(screen.getByText("Friends"));
      fireEvent.click(screen.getByText("luna"));
      expect(onSelect).toHaveBeenCalledWith(LUNA);
    }],
    ["for a new message", () => {
      show(<NewDMModal open onClose={noop} onSelect={onSelect} />);
      fireEvent.click(screen.getByText("luna"));
      expect(onSelect).toHaveBeenCalledWith(LUNA);
    }],
    ["to share something with", () => {
      show(<RecipientPickerModal open onClose={noop} onSelect={onSelect} />);
      // The room is on the list too.
      expect(screen.getByText("Room · 3 people")).toBeTruthy();
      fireEvent.click(screen.getByText("luna"));
      expect(onSelect).toHaveBeenCalledWith(LUNA);
    }],
    ["on a card", () => {
      show(<UserPopoverProvider><OpenPopover /></UserPopoverProvider>);
      fireEvent.click(screen.getByText("luna"));
      fireEvent.click(screen.getByText("Message"));
    }],
    ["on their profile", () => {
      show(<ProfileSidePanel />, `/profile/${LUNA}`);
      fireEvent.click(screen.getByText("Message"));
    }],
    ["for an invite", async () => {
      Object.assign(h, { query: "luna", found: [{ pubkey: LUNA, profile: { name: "luna" } }] });
      show(<InviteGenerateModal open onClose={noop} spaceId="a1b2c3d4e5f6" spaceName="Night Shift" />);
      fireEvent.click(screen.getByRole("button", { name: "Generate" }));
      fireEvent.focus(await screen.findByPlaceholderText(/Search by name/));
      fireEvent.click(screen.getByText("luna"));
      h.sendDM.mockImplementationOnce(async (to) => {
        expect(rooms()).not.toContain(LUNA);
        return to;
      });
      const buttons = screen.getAllByRole("button");
      fireEvent.click(buttons[buttons.findIndex((b) => b.textContent === "Done") - 1]);
      expect(h.sendDM).toHaveBeenCalledWith(LUNA, expect.stringContaining("/invite/"));
    }],
  ];

  it.each(picks)("gets a chat of their own when I pick them %s", async (_where, pick) => {
    onSelect.mockClear();
    await pick();
    // The room goes on under the key of its people.
    expect(rooms()).toEqual([[ME, MARCUS, ZARA].join(",")]);
  });

  it("does not when I pick the room", () => {
    const select = vi.fn();
    show(<RecipientPickerModal open onClose={noop} onSelect={select} />);
    fireEvent.click(screen.getByText("Room · 3 people"));
    expect(select).toHaveBeenCalledWith(LUNA);
    expect(rooms()).toEqual([LUNA]);
  });
});
