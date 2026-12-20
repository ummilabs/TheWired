import { describe, it, expect } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { NotificationBell } from "../NotificationBell";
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

  it("says so when there is nothing to list", async () => {
    renderBell([]);
    fireEvent.click(screen.getByTitle("Notifications"));
    expect(await screen.findByText("All clear")).toBeInTheDocument();
  });
});
