import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";
import { createTestStore } from "@/__tests__/helpers/createTestStore";

const h = vi.hoisted(() => ({
  mode: { canKeepRunningInBackground: true, applyKeepRunningInBackground: vi.fn() },
}));

vi.mock("../backgroundMode", () => h.mode);

import { AppSettingsTab } from "../AppSettingsTab";
import { loadSettings } from "../appSettingsStore";

const LABEL = "Keep running in the background";

function renderTab() {
  return render(
    <Provider store={createTestStore()}>
      <MemoryRouter>
        <AppSettingsTab />
      </MemoryRouter>
    </Provider>,
  );
}

function toggle(): HTMLElement {
  const row = screen.getByText(LABEL).closest("div.flex");
  const button = row?.querySelector('[role="switch"]');
  if (!(button instanceof HTMLElement)) throw new Error("switch not found");
  return button;
}

beforeEach(() => {
  localStorage.clear();
  h.mode.canKeepRunningInBackground = true;
  h.mode.applyKeepRunningInBackground.mockReset();
});

describe("Settings → App: keep running in the background", () => {
  it("starts off, and turning it on stores the choice and tells the native side", async () => {
    renderTab();
    expect(toggle()).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle());

    expect(toggle()).toHaveAttribute("aria-checked", "true");
    expect(h.mode.applyKeepRunningInBackground).toHaveBeenCalledWith(true);
    await waitFor(() => expect(loadSettings().keepRunningInBackground).toBe(true));
  });

  it("turning it off again is sent as well", () => {
    localStorage.setItem("thewired_app_settings", JSON.stringify({ keepRunningInBackground: true }));
    renderTab();
    expect(toggle()).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle());

    expect(h.mode.applyKeepRunningInBackground).toHaveBeenCalledWith(false);
  });

  it("says how to quit", () => {
    renderTab();
    expect(screen.getByText(/Quit with ⌘Q/)).toBeInTheDocument();
  });

  it("is not shown where the app cannot stay in the background", () => {
    h.mode.canKeepRunningInBackground = false;
    renderTab();
    expect(screen.queryByText(LABEL)).not.toBeInTheDocument();
  });
});
