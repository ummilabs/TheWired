/** Every place with a Report button opens the dialog for the right thing, and
 *  nobody is asked to report themselves. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { login } from "@/store/slices/identitySlice";
import type { NostrEvent } from "@/types/nostr";

const report = vi.hoisted(() => vi.fn());
vi.mock("../ReportProvider", () => ({ useReport: () => report }));
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));
// The card and the page ask relays about the account. Nothing here may.
const looked = vi.hoisted(() => ({ up: { profile: { name: "Mallory" } }, spaces: [] }));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => looked.up }));
vi.mock("@/features/profile/useMutualFollow", () => ({ useMutualFollow: () => ({ iFollow: false }) }));
vi.mock("@/features/profile/useMutualSpaces", () => ({ useMutualSpaces: () => looked.spaces }));
vi.mock("@/features/profile/useProfileNotes", () => ({ useProfileFeed: () => ({ allItems: [], rootNotes: [] }) }));
vi.mock("@/features/profile/useProfileSettings", () => ({ useProfileSettings: () => ({ settings: { visibleTabs: ["notes"] } }) }));
vi.mock("@/features/profile/PinnedNotesSection", () => ({ PinnedNotesSection: () => null }));

import { NoteShareMenu } from "@/components/sharing/NoteShareMenu";
import { ChatMessageContextMenu } from "@/features/chat/ChatMessageContextMenu";
import { ProfilePage } from "@/features/profile/ProfilePage";
import { UserPopoverCard } from "@/features/profile/UserPopoverCard";

const ME = "a".repeat(64);
const THEM = "b".repeat(64);
const event = (over: Partial<NostrEvent> = {}): NostrEvent => ({
  id: "c".repeat(64),
  pubkey: THEM,
  created_at: 1,
  kind: 1,
  tags: [],
  content: "hi",
  sig: "d".repeat(128),
  ...over,
});
const signedIn = () => {
  const store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  return { store };
};
const anchor = document.createElement("button");
const onClose = vi.fn();
const nothing = () => {};

beforeEach(() => {
  report.mockClear();
  onClose.mockClear();
});

describe("a note's menu", () => {
  it("reports the note", () => {
    const note = event();
    renderWithProviders(<NoteShareMenu event={note} anchorEl={anchor} onClose={onClose} />, signedIn());
    fireEvent.click(screen.getByText("Report"));
    expect(report).toHaveBeenCalledExactlyOnceWith(note);
    expect(onClose).toHaveBeenCalled();
  });

  it("has no report item on one's own note", () => {
    renderWithProviders(<NoteShareMenu event={event({ pubkey: ME })} anchorEl={anchor} onClose={onClose} />, signedIn());
    expect(screen.getByText("Copy link")).toBeInTheDocument();
    expect(screen.queryByText("Report")).toBeNull();
  });
});

describe("a chat message's menu", () => {
  const message = event({ kind: 9, tags: [["h", "x7k2m9qp"]] });
  const menu = (isOwnMessage: boolean) => (
    <ChatMessageContextMenu
      open
      onClose={onClose}
      position={{ x: 0, y: 0 }}
      event={message}
      content={message.content}
      isOwnMessage={isOwnMessage}
      canModDelete={false}
      canEdit={false}
      onDeleteForMe={nothing}
      onDeleteForEveryone={nothing}
      onModDelete={nothing}
      onEdit={nothing}
    />
  );

  it("reports the message", () => {
    renderWithProviders(menu(false), signedIn());
    fireEvent.click(screen.getByText("Report message"));
    expect(report).toHaveBeenCalledExactlyOnceWith(message);
    expect(onClose).toHaveBeenCalled();
  });

  it("has no report item on one's own message", () => {
    renderWithProviders(menu(true), signedIn());
    expect(screen.getByText("Delete for everyone")).toBeInTheDocument();
    expect(screen.queryByText("Report message")).toBeNull();
  });
});

describe("the card behind an avatar", () => {
  it("reports the account and makes room for the dialog", () => {
    renderWithProviders(<UserPopoverCard pubkey={THEM} anchorEl={anchor} onClose={onClose} />, signedIn());
    // The menu button has no name of its own; it is the first on the card.
    fireEvent.click(screen.getAllByRole("button")[0]);
    fireEvent.click(screen.getByText("Report User"));
    expect(report).toHaveBeenCalledExactlyOnceWith({ pubkey: THEM });
    expect(onClose).toHaveBeenCalled();
  });
});

describe("a profile page", () => {
  it("reports the account", () => {
    const { container } = renderWithProviders(<ProfilePage pubkey={THEM} />, signedIn());
    // The menu button has no name of its own either.
    fireEvent.click(container.querySelector(".lucide-ellipsis")!.closest("button")!);
    fireEvent.click(screen.getByText("Report User"));
    expect(report).toHaveBeenCalledExactlyOnceWith({ pubkey: THEM });
  });
});
