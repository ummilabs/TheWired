/** A question that a detail page asks is about what the page shows. */
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { makeFolder } from "@ishtarservices/core";
import { expect, it, vi } from "vitest";
import { makeAlbum } from "@/__tests__/fixtures/music";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { login } from "@/store/slices/identitySlice";
import { addAlbum, addSavedAlbum, folderCreated, setActiveDetailId, setMusicView } from "@/store/slices/musicSlice";
import { relayManager } from "@/lib/nostr/relayManager";
import type { MusicView } from "@/types/music";
import { MusicRouter } from "../MusicRouter";

vi.spyOn(relayManager, "subscribe").mockReturnValue("sub");

const FRIEND = "b".repeat(64);
const [one, two] = [makeAlbum(FRIEND, "one"), makeAlbum(FRIEND, "two")];

function open(view: MusicView, id: string) {
  const store = createTestStore();
  store.dispatch(login({ pubkey: "a".repeat(64), signerType: "nip07" }));
  for (const name of ["one", "two"]) store.dispatch(folderCreated(makeFolder(name, name, [], 1)));
  for (const album of [one, two]) store.dispatch(addAlbum(album));
  for (const album of [one, two]) store.dispatch(addSavedAlbum(album.addressableId));
  store.dispatch(setActiveDetailId({ view, id }));
  renderWithProviders(<MusicRouter />, { store });
  return store;
}

it.each<[string, MusicView, string, string, string, string]>([
  ["delete a folder", "folder-detail", "one", "two", "Delete folder", "The music stays in your library."],
  ["remove a project", "album-detail", one.addressableId, two.addressableId, "In your library", "Remove from library?"],
])("asking to %s is over when another one is opened", (_, view, first, second, button, question) => {
  const store = open(view, first);
  fireEvent.click(screen.getByRole("button", { name: button }));
  expect(screen.getByText(question)).toBeInTheDocument();

  act(() => void store.dispatch(setActiveDetailId({ view, id: second })));
  expect(screen.getByRole("heading", { name: "two" })).toBeInTheDocument();
  expect(screen.queryByText(question)).toBeNull();
  expect(screen.getByRole("button", { name: button })).toBeInTheDocument();
});

it("a section keeps its state while another one is open", () => {
  const store = open("folders", "");
  const list = screen.getByRole("heading", { name: "Folders" });
  act(() => void store.dispatch(setActiveDetailId({ view: "folder-detail", id: "one" })));
  act(() => void store.dispatch(setMusicView("folders")));
  expect(screen.getByRole("heading", { name: "Folders" })).toBe(list);
});
