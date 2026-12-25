/** The composer's content warning: a toggle, an optional reason, one post only. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { login } from "@/store/slices/identitySlice";
import type { UnsignedEvent } from "@/types/nostr";

const publish = vi.hoisted(() => vi.fn());
vi.mock("@/lib/nostr/publish", () => ({ signAndPublish: publish, signAndSaveLocally: vi.fn(), publishExisting: vi.fn() }));

import { NoteComposer } from "../NoteComposer";

function openComposer() {
  const store = createTestStore();
  store.dispatch(login({ pubkey: "a".repeat(64), signerType: "nip07" }));
  renderWithProviders(<NoteComposer prompt="Say something" />, { store });
  fireEvent.click(screen.getByText("Say something"));
}

const write = (text: string) =>
  fireEvent.change(screen.getByPlaceholderText("Say something"), { target: { value: text } });
const post = () => fireEvent.click(screen.getByRole("button", { name: /^Post$/ }));
const sentTags = (call: number) =>
  (publish.mock.calls[call][0] as UnsignedEvent).tags.filter((t) => t[0] === "content-warning");

beforeEach(() => publish.mockReset().mockResolvedValue({ id: "x" }));

describe("NoteComposer content warning", () => {
  it("sends the reason, and the next post starts without a warning", async () => {
    openComposer();
    write("the butler did it");
    fireEvent.click(screen.getByTitle("Content warning"));
    fireEvent.change(screen.getByLabelText("Content warning reason"), { target: { value: "spoilers" } });
    post();
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(sentTags(0)).toEqual([["content-warning", "spoilers"]]);

    fireEvent.click(await screen.findByText("Say something"));
    expect(screen.queryByLabelText("Content warning reason")).toBeNull();
    write("nice weather");
    post();
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    expect(sentTags(1)).toEqual([]);
  });

  it("sends a bare warning when no reason is given, and none once switched off again", async () => {
    openComposer();
    write("one");
    fireEvent.click(screen.getByTitle("Content warning"));
    post();
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(sentTags(0)).toEqual([["content-warning"]]);

    fireEvent.click(await screen.findByText("Say something"));
    write("two");
    fireEvent.click(screen.getByTitle("Content warning"));
    fireEvent.click(screen.getByTitle("Content warning"));
    post();
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    expect(sentTags(1)).toEqual([]);
  });
});
