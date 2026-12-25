/** What a person saved is on their own profile, and on nobody else's. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { login } from "@/store/slices/identitySlice";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";

const rendered = vi.hoisted(() => vi.fn());
const ME = "11".repeat(32);
const OTHER = "22".repeat(32);

vi.mock("../useProfile", () => ({ useProfile: () => ({ profile: { name: "somebody" } }) }));
vi.mock("../useMutualFollow", () => ({ useMutualFollow: () => ({ iFollow: false, isMutual: false }) }));
vi.mock("../useProfileNotes", () => ({
  useProfileFeed: () => ({ allItems: [], rootNotes: [], articles: [], eoseReceived: true, articlesEose: true }),
}));
vi.mock("../useProfileSettings", async () => {
  const { DEFAULT_PROFILE_SETTINGS } = await import("../profileSettings");
  return { useProfileSettings: () => ({ settings: DEFAULT_PROFILE_SETTINGS }) };
});
vi.mock("../PinnedNotesSection", () => ({ PinnedNotesSection: () => null }));
vi.mock("../NoteComposer", () => ({ NoteComposer: () => null }));
vi.mock("../ProfileMusicTab", () => ({ ProfileMusicTab: () => null }));
vi.mock("../ProfileShowcaseTab", () => ({ ProfileShowcaseTab: () => null }));
vi.mock("../../notifications/SubscribeButton", () => ({ SubscribeButton: () => null }));
vi.mock("../../wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));
vi.mock("../../saved/SavedTab", () => ({
  SavedTab: () => {
    rendered();
    return <p>everything I saved</p>;
  },
}));

import { ProfilePage } from "../ProfilePage";
import { writeProfileView } from "../profileFeedViewState";

const store = createTestStore();
const savedTab = () => screen.queryByRole("button", { name: "Saved" });

beforeEach(() => {
  store.dispatch({ type: "store/RESET_ALL" });
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  for (const pubkey of [ME, OTHER]) writeProfileView(pubkey, { activeTab: "notes" });
});

describe("the Saved tab of a profile", () => {
  it("is on the person's own profile, and still open after coming back", async () => {
    const { unmount } = renderWithProviders(<ProfilePage pubkey={ME} />, { store });
    expect(screen.queryByText("everything I saved")).toBeNull();
    fireEvent.click(savedTab()!);
    expect(await screen.findByText("everything I saved")).toBeTruthy();
    unmount();
    renderWithProviders(<ProfilePage pubkey={ME} />, { store });
    expect(await screen.findByText("everything I saved")).toBeTruthy();
  });

  it("is on nobody else's, whatever was open there before", async () => {
    writeProfileView(OTHER, { activeTab: "saved" });
    renderWithProviders(<ProfilePage pubkey={OTHER} />, { store });
    expect(savedTab()).toBeNull();
    expect(screen.queryByText("everything I saved")).toBeNull();
    // It falls back to a tab that is there.
    await waitFor(() => expect(screen.getByText("No notes yet")).toBeTruthy());
  });

  it("closes when the person changes to another account", async () => {
    renderWithProviders(<ProfilePage pubkey={ME} />, { store });
    fireEvent.click(savedTab()!);
    await screen.findByText("everything I saved");
    rendered.mockClear();
    act(() => {
      store.dispatch(login({ pubkey: OTHER, signerType: "nip07" }));
    });
    // Not for one moment either: the tab reads and decrypts the list of
    // whoever is signed in as soon as it is there.
    expect(rendered).not.toHaveBeenCalled();
    expect(screen.queryByText("everything I saved")).toBeNull();
    expect(savedTab()).toBeNull();
  });

  it("cannot be opened by a link", () => {
    renderWithProviders(<ProfilePage pubkey={ME} />, { store, route: `/profile/${ME}?section=saved` });
    expect(screen.queryByText("everything I saved")).toBeNull();
  });
});
