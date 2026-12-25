/** Cmd or Ctrl with Enter posts the note, unless a list of names or emojis is showing. */
import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { login } from "@/store/slices/identitySlice";
import { setUserEmojis } from "@/store/slices/emojiSlice";
import type { UnsignedEvent } from "@/types/nostr";

const publish = vi.hoisted(() => vi.fn());
vi.mock("@/lib/nostr/publish", () => ({ signAndPublish: publish, signAndSaveLocally: vi.fn(), publishExisting: vi.fn() }));

import { NoteComposer } from "../NoteComposer";

beforeEach(() => {
  publish.mockReset().mockResolvedValue({ id: "x" });
  const store = createTestStore();
  store.dispatch(login({ pubkey: "a".repeat(64), signerType: "nip07" }));
  store.dispatch(setUserEmojis([{ shortcode: "parrot", url: "https://emoji.test/parrot.gif" }]));
  renderWithProviders(<NoteComposer prompt="Say something" />, { store });
  fireEvent.click(screen.getByText("Say something"));
});

const box = () => screen.getByPlaceholderText<HTMLTextAreaElement>("Say something");
const post = async (text: string) => {
  fireEvent.change(box(), { target: { value: text } });
  await act(async () => { fireEvent.keyDown(box(), { key: "Enter", metaKey: true }); });
};

it.each(["plain", "meet me @noon", "so :what"])("posts %s", async (text) => {
  await post(text);
  await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
  expect((publish.mock.calls[0][0] as UnsignedEvent).content).toBe(text);
});

it("picks from the list while it shows one, until Escape", async () => {
  await post("so :par");
  expect(box()).toHaveValue("so :parrot: ");
  expect(publish).not.toHaveBeenCalled();

  act(() => box().focus());
  fireEvent.change(box(), { target: { value: "so :pa" } });
  expect(screen.getByText(":parrot:")).toBeInTheDocument();
  fireEvent.keyUp(box(), { key: "a" });
  fireEvent.keyDown(box(), { key: "Escape" });
  fireEvent.keyUp(box(), { key: "Escape" });
  expect(screen.queryByText(":parrot:")).toBeNull();
  await act(async () => { fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true }); });
  expect((publish.mock.calls[0][0] as UnsignedEvent).content).toBe("so :pa");
});
