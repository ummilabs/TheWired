/** A picture or a video posted as one opens with its picture or video and its title. */
import { describe, it, expect, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { addEvent } from "@/store/slices/eventsSlice";
import type { NostrEvent } from "@/types/nostr";

vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));
vi.mock("@/lib/nostr/subscriptionManager", () => ({
  subscriptionManager: { subscribe: vi.fn(() => "sub"), close: vi.fn(), subscribeOnce: vi.fn().mockResolvedValue({}) },
}));

import { NoteThreadPage } from "../NoteThreadPage";

const FILE = "https://files.example/morning";
let n = 0;
function open(kind: number, tags: string[][], content = "") {
  const event: NostrEvent = {
    id: (++n).toString(16).padStart(64, "0"), pubkey: "ab".repeat(32), created_at: 1_700_000_000, kind, tags, content, sig: "s",
  };
  const store = createTestStore();
  store.dispatch(addEvent(event));
  return renderWithProviders(<NoteThreadPage noteId={event.id} />, { store }).container;
}
const picture = [["title", "Harbour at dawn"], ["imeta", `url ${FILE}.jpg`, "m image/jpeg", "dim 1200x800"]];
const video = (d: string[][] = []) => [...d, ["title", "Harbour at dawn"], ["imeta", `url ${FILE}.mp4`, "m video/mp4", "dim 1200x800"]];
const srcOf = (root: Element, element: string) => [...root.querySelectorAll(element)].map((e) => e.getAttribute("src"));

describe("an opened post", () => {
  it("shows a picture that is only in its tags, with its title and its text", () => {
    const page = open(20, picture, "Seen from the pier");
    expect(srcOf(page, "img")).toContain(`${FILE}.jpg`);
    expect(screen.getByRole("heading", { name: "Harbour at dawn" })).toBeInTheDocument();
    expect(screen.getByText("Seen from the pier")).toBeInTheDocument();
  });

  it.each([
    [21, []],
    [22, []],
    [34235, [["d", "dawn"]]],
    [34236, [["d", "dawn"]]],
  ])("shows a video that is only in its tags (kind %i)", (kind, d) => {
    const page = open(kind, video(d));
    expect(page.innerHTML).toContain(`${FILE}.mp4`);
    expect(page.querySelector("video")).not.toBeNull();
    expect(screen.getByRole("heading", { name: "Harbour at dawn" })).toBeInTheDocument();
  });

  it("covers both behind the content warning of the post", () => {
    const page = open(20, [["content-warning", "glare"], ...picture]);
    expect(page.innerHTML).not.toContain(FILE);
    expect(page.innerHTML).not.toContain("Harbour");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(srcOf(page, "img")).toContain(`${FILE}.jpg`);
    expect(screen.getByRole("heading", { name: "Harbour at dawn" })).toBeInTheDocument();
  });

  it("shows what the text links to when the tags name no file", () => {
    expect(open(22, [["title", "Harbour at dawn"]], `Look ${FILE}.mp4`).innerHTML).toContain(`${FILE}.mp4`);
  });

  it("is as before for a note: the media of its text, and no title", () => {
    const page = open(1, picture, `Hello ${FILE}-2.jpg`);
    expect(srcOf(page, "img")).toContain(`${FILE}-2.jpg`);
    expect(srcOf(page, "img")).not.toContain(`${FILE}.jpg`);
    expect(screen.queryByText("Harbour at dawn")).toBeNull();
  });
});
