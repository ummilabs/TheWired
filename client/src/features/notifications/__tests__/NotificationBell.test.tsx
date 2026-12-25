import { describe, it, expect } from "vitest";
import { act, fireEvent, renderHook, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { NotificationBell } from "../NotificationBell";
import { useInAppNotifications } from "../useNotifications";
import { setMuteList } from "@/store/slices/identitySlice";
import { notificationSlice, type InAppNotification } from "@/store/slices/notificationSlice";

const entry: InAppNotification = {
  id: "n1",
  type: "dm",
  title: "New DM",
  body: "hello from the list",
  timestamp: Date.now(),
  toastShown: true,
};

function renderBell(notifications: InAppNotification[]) {
  return renderWithProviders(<NotificationBell />, {
    preloadedState: { notifications: { ...notificationSlice.getInitialState(), notifications } },
  });
}

describe("NotificationBell", () => {
  it("shows the count of what is waiting without loading the list", () => {
    renderBell([entry]);
    expect(screen.getByTitle("Notifications")).toHaveTextContent("1");
    expect(screen.queryByText("hello from the list")).toBeNull();
  });

  it("opens the list, which is loaded on demand, and closes it again", async () => {
    renderBell([entry]);
    fireEvent.click(screen.getByTitle("Notifications"));
    // The first load of the chunk takes more than the usual second on a busy machine.
    expect(await screen.findByText("hello from the list", {}, { timeout: 10_000 })).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("Notifications"));
    expect(screen.queryByText("hello from the list")).toBeNull();
  });

  it("an account muted later takes its entries along, and an unmute brings them back", async () => {
    const from = (id: string, actorPubkey: string | undefined, over = {}) => ({ ...entry, id, body: `from ${id}`, actorPubkey, ...over });
    const { store } = renderBell([
      from("ada", "ada"),
      from("bob", "bob"),
      from("both", "ada", { actors: ["ada", "bob"] }),
      from("nobody", undefined, { actors: [] }),
    ]);
    const listed = () => screen.queryAllByText(/^from /).map((el) => el.textContent);
    fireEvent.click(screen.getByTitle("Notifications"));
    await screen.findByText("from ada");
    act(() => void store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: "ada" }], createdAt: 1 })));
    // One is in an entry of several: that stays, without the words.
    expect(listed()).toEqual(["from nobody", "from bob"]);
    expect(screen.getByTitle("Notifications")).toHaveTextContent("3");
    act(() => void store.dispatch(setMuteList({ mutes: [], createdAt: 2 })));
    expect(listed()).toHaveLength(4);
  });

  it("an entry of several is told without the account that was muted", () => {
    const replies: InAppNotification = {
      ...entry,
      type: "reply",
      body: "buy my coin",
      actorPubkey: "ada",
      actors: ["ada", "bob", "cy"],
      count: 5,
      noteId: "reply of ada",
      groupKey: "reply:my note",
    };
    const chat = { ...replies, id: "n2", type: "chat" as const, noteId: undefined, groupKey: "chat:s1:general", detail: "#general" };
    const { store } = renderBell([replies, chat]);
    const { result } = renderHook(useInAppNotifications, { wrapper: ({ children }) => <Provider store={store}>{children}</Provider> });
    const told = (...muted: string[]) => {
      act(() => void store.dispatch(setMuteList({ mutes: muted.map((value) => ({ type: "pubkey", value })), createdAt: 1 })));
      return result.current;
    };

    // None of the words are by whoever is not the last one in it.
    expect(told("bob")).toEqual([replies, chat]);
    const without = { actorPubkey: "bob", actors: ["bob", "cy"], body: "" };
    expect(told("ada")).toEqual([{ ...replies, ...without, noteId: "my note" }, { ...chat, ...without }]);
    expect(told("ada", "bob", "cy")).toEqual([]);
  });

  it("says so when there is nothing to list", async () => {
    renderBell([]);
    fireEvent.click(screen.getByTitle("Notifications"));
    expect(await screen.findByText("All clear")).toBeInTheDocument();
  });
});
