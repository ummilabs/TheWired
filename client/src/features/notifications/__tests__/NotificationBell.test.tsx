import { describe, it, expect } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { NotificationBell } from "../NotificationBell";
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
    expect(await screen.findByText("hello from the list")).toBeInTheDocument();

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
    expect(listed()).toEqual(["from nobody", "from both", "from bob"]);
    expect(screen.getByTitle("Notifications")).toHaveTextContent("3");
    act(() => void store.dispatch(setMuteList({ mutes: [], createdAt: 2 })));
    expect(listed()).toHaveLength(4);
  });

  it("says so when there is nothing to list", async () => {
    renderBell([]);
    fireEvent.click(screen.getByTitle("Notifications"));
    expect(await screen.findByText("All clear")).toBeInTheDocument();
  });
});
