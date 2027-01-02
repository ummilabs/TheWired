// An edited message reads the same wherever its words turn up: the quote above
// a reply and the message search, not only its own row.
import { describe, it, expect, vi } from "vitest";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { useMessageSearch } from "@/features/search/useMessageSearch";
import { addEvent, indexChatMessage, indexEditedMessage } from "@/store/slices/eventsSlice";
import type { NostrEvent } from "@/types/nostr";
import type { SpaceChannel } from "@/types/space";
import { ChatMessage } from "../ChatMessage";

vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));

const id = (c: string) => c.repeat(64);
const message = (over: Partial<NostrEvent>): NostrEvent => ({
  id: id("1"), pubkey: id("a"), created_at: 100, kind: 9, tags: [["h", "s1"]], content: "doors at nine", sig: "", ...over,
});
const original = message({});
const edit = message({ id: id("2"), created_at: 200, content: "doors at ten", tags: [["h", "s1"], ["e", original.id, "", "edit"]] });

function edited() {
  const store = createTestStore();
  store.dispatch(addEvent(original));
  store.dispatch(indexChatMessage({ groupId: "s1:c1", eventId: original.id }));
  store.dispatch(addEvent(edit));
  store.dispatch(indexEditedMessage({ originalId: original.id, editEventId: edit.id }));
  return store;
}

const row = {
  isEdited: false, isOwnMessage: false, canModDelete: false, canEdit: false,
  onDeleteForMe: () => {}, onDeleteForEveryone: () => {}, onModDelete: () => {}, onEdit: () => {},
};

describe("an edited message, elsewhere", () => {
  it("is quoted above a reply as it reads now", () => {
    const reply = message({ id: id("3"), created_at: 150, content: "got it", tags: [["h", "s1"], ["q", original.id]] });
    renderWithProviders(<ChatMessage event={reply} displayContent="got it" {...row} />, { store: edited() });
    expect(screen.getByText("doors at ten")).toBeTruthy();
    expect(screen.queryByText("doors at nine")).toBeNull();
  });

  it("is found by its new words and no longer by the old ones", async () => {
    const store = edited();
    const channels = [{ id: "c1", spaceId: "s1", type: "chat", label: "chat", isDefault: true }] as unknown as SpaceChannel[];
    const { result } = renderHook(() => useMessageSearch({ mode: "space", spaceId: "s1", channels }), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    act(() => result.current.setQuery("doors"));
    await waitFor(() => expect(result.current.results.map((r) => [r.id, r.content])).toEqual([[original.id, "doors at ten"]]));
    act(() => result.current.setQuery("nine"));
    await waitFor(() => expect(result.current.results).toEqual([]));
  });
});
