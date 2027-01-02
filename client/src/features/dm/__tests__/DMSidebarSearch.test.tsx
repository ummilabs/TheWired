/** The search of all conversations, in the sidebar. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { renderHook } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import type { DMContact, DMMessage } from "@/store/slices/dmSlice";
import type { Kind0Profile } from "@/types/profile";

const ME = "0e".repeat(32);
const ALICE = "a1".repeat(32);
const BOB = "b2".repeat(32);
const ROOM = "c3".repeat(32);

const people = vi.hoisted(() => ({ profiles: {} as Record<string, unknown> }));
vi.mock("@/features/profile/useProfile", () => ({
  useProfile: (pubkey: string | null) => ({ profile: (pubkey && people.profiles[pubkey]) || null }),
}));
vi.mock("@/lib/nostr/profileCache", () => ({
  profileCache: {
    getCached: (pubkey: string) => people.profiles[pubkey] ?? null,
    searchCached: (q: string) =>
      Object.entries(people.profiles as Record<string, Kind0Profile>)
        .filter(([, p]) => p.name?.toLowerCase().includes(q.toLowerCase()))
        .map(([pubkey, profile]) => ({ pubkey, profile })),
  },
}));
vi.mock("../useFriends", () => ({ useFriends: () => [] }));
vi.mock("../NewDMModal", () => ({ NewDMModal: () => null }));
vi.mock("../DMConversationContextMenu", () => ({ DMConversationContextMenu: () => null }));
vi.mock("@/lib/nostr/friendRequest", () => ({ acceptFriendRequestAction: vi.fn(), declineFriendRequestAction: vi.fn() }));
vi.mock("@/lib/nostr/dmPlacement", () => ({ notePerson: vi.fn() }));

import { DMSidebar } from "../DMSidebar";
import { useRequestedJump } from "../messageJump";

const says = (id: string, senderPubkey: string, content: string, more: Partial<DMMessage> = {}): DMMessage => ({
  id, senderPubkey, content, createdAt: 1_780_000_000, wrapId: `w-${id}`, ...more,
});
const contact = (pubkey: string, more: Partial<DMContact> = {}): DMContact => ({
  pubkey, lastMessageAt: 1, lastMessagePreview: "…", unreadCount: 0, ...more,
});

function open() {
  const base = createTestStore().getState();
  const store = createTestStore({
    ...base,
    identity: { ...base.identity, pubkey: ME },
    dm: {
      ...base.dm,
      contacts: [contact(ALICE), contact(BOB), contact(ROOM, { isRoom: true, subject: "Ski trip", participants: [ALICE, BOB] })],
      messages: {
        [ALICE]: [
          says("1", ALICE, "dinner on friday?"),
          says("2", ME, "dinner sounds good"),
          says("3", ALICE, "", { kind: 15, attachment: { url: "https://x.test/aa", fileType: "image/png" } as DMMessage["attachment"] }),
        ],
        [BOB]: [says("4", BOB, "lunch then"), says("6", BOB, `${"so much to say ".repeat(8)}about skating ${"and more ".repeat(8)}`)],
        [ROOM]: [says("5", BOB, "dinner at the hut")],
      },
    },
  });
  const onSelectContact = vi.fn();
  renderWithProviders(<DMSidebar activePartner={null} onSelectContact={onSelectContact} />, { store });
  fireEvent.click(screen.getByTitle("Search all messages"));
  return { onSelectContact };
}
const type = (value: string) => fireEvent.change(screen.getByPlaceholderText("Search people and messages…"), { target: { value } });
const body = () => within(screen.getByTestId("search-body"));

beforeEach(() => {
  localStorage.clear();
  people.profiles = { [ALICE]: { name: "Alice" }, [BOB]: { name: "Bob" } };
});

describe("DMSidebar search", () => {
  it("fills the column: no width of its own, nothing that hangs out of it", () => {
    open();
    const el = screen.getByTestId("search-body");
    expect(el.style.width).toBe("");
    expect(el.className).not.toMatch(/absolute|w-\[/);
  });

  it("its button closes it again", () => {
    open();
    const button = screen.getByTitle("Search all messages");
    fireEvent.mouseDown(button);
    fireEvent.click(button);
    expect(screen.queryByTestId("search-body")).toBeNull();
  });

  it("stays open while a conversation is used, closes with Escape and with a tab", () => {
    open();
    fireEvent.mouseDown(document.body);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.getByTestId("search-body")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByPlaceholderText("Search people and messages…"), { key: "Escape" });
    expect(screen.queryByTestId("search-body")).toBeNull();
    fireEvent.click(screen.getByTitle("Search all messages"));
    fireEvent.click(screen.getByRole("button", { name: "Friends" }));
    expect(screen.queryByTestId("search-body")).toBeNull();
  });

  it("says in which conversation a hit is, and who wrote it", async () => {
    open();
    type("dinner");
    expect(await body().findByText("3 messages")).toBeInTheDocument();
    const rows = body().getAllByRole("button").map((b) => b.textContent);
    expect(rows.some((t) => t?.includes("Alice") && t.includes("dinner on friday?") && !t.includes("You"))).toBe(true);
    expect(rows.some((t) => t?.includes("Alice") && t.includes("You: dinner sounds good"))).toBe(true);
    expect(rows.some((t) => t?.includes("Ski trip") && t.includes("Bob: dinner at the hut"))).toBe(true);
  });

  it("asks for the message of the hit, and keeps the list of hits", async () => {
    const { onSelectContact } = open();
    const jump = renderHook(() => useRequestedJump(BOB));
    type("lunch");
    const hit = await body().findByText("lunch");
    act(() => fireEvent.click(hit));
    expect(onSelectContact).toHaveBeenCalledWith(BOB);
    expect(jump.result.current).toEqual({ conversation: BOB, wrapId: "w-4" });
    expect(screen.getByTestId("search-body")).toBeInTheDocument();
  });

  it("starts the line of a long message near the match", async () => {
    open();
    type("skating");
    const line = (await body().findByText("skating")).closest("p")!;
    expect(line.textContent!.indexOf("skating")).toBeLessThan(20);
  });

  it("finds people and rooms by name", async () => {
    const { onSelectContact } = open();
    type("bob");
    expect(await body().findByText("Conversations")).toBeInTheDocument();
    fireEvent.click(body().getByText("Bob"));
    expect(onSelectContact).toHaveBeenCalledWith(BOB);
    type("ski");
    fireEvent.click(await body().findByText("Ski trip"));
    expect(onSelectContact).toHaveBeenLastCalledWith(ROOM);
  });

  it("finds encrypted pictures", async () => {
    open();
    type("has:image");
    expect(await body().findByText("1 message")).toBeInTheDocument();
    expect(body().getByText("Photo")).toBeInTheDocument();
  });

  it("says what a filter waits for, and that nobody has that name", async () => {
    open();
    fireEvent.click(body().getByText("From a specific user"));
    expect(body().getByText(/Type a name/)).toBeInTheDocument();
    expect(body().queryByText("Nothing found")).toBeNull();
    type("dinner from:zoe");
    expect(await body().findByText("Nobody called “zoe” is known here")).toBeInTheDocument();
  });
});
