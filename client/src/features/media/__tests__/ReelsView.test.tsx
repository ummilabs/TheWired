import { describe, it, expect } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { addEvent, indexReel } from "@/store/slices/eventsSlice";
import type { NostrEvent } from "@/types/nostr";
import { ReelsView } from "../ReelsView";

const layer = (el: Element) => Number(/(?:^|\s)z-(\d+)/.exec(el.getAttribute("class") ?? "")?.[1] ?? 0);

describe("ReelsView", () => {
  it("keeps the close button above the message of a reel that cannot be played", () => {
    const store = createTestStore();
    const reel: NostrEvent = {
      id: "1".padStart(64, "0"),
      pubkey: "ab".repeat(32),
      created_at: 1_700_000_000,
      kind: 22,
      tags: [["title", "a reel"], ["imeta", "url https://cdn.example/dead.mp4", "m video/mp4"]],
      content: "",
      sig: "",
    };
    store.dispatch(addEvent(reel));
    store.dispatch(indexReel({ contextId: "global", eventId: reel.id }));
    const { container } = renderWithProviders(<ReelsView />, { store });
    fireEvent.click(screen.getByText("a reel"));
    const close = container.querySelector("button")!;
    fireEvent.error(container.querySelector("video")!);
    // Same stacking context, and the message comes later in the page.
    expect(layer(close)).toBeGreaterThan(layer(screen.getByRole("alert")));
    fireEvent.click(close);
    expect(container.querySelector("video")).toBeNull();
  });
});
