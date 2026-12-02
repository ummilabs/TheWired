import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";
import { createTestStore } from "@/__tests__/helpers/createTestStore";

const h = vi.hoisted(() => ({
  mode: { canKeepRunningInBackground: true, applyKeepRunningInBackground: vi.fn() },
}));

vi.mock("../backgroundMode", () => h.mode);
vi.mock("../backgroundCopy", () => ({
  backgroundPlatform: "macos",
  backgroundSettingDescription: (platform: string) => `description for ${platform}`,
  backgroundUnavailableReason: (platform: string) => `unavailable on ${platform}`,
}));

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
  h.mode.applyKeepRunningInBackground.mockImplementation(async (enabled: boolean) => enabled);
});

const store = (value: boolean) =>
  localStorage.setItem("thewired_app_settings", JSON.stringify({ keepRunningInBackground: value }));

describe("Settings → App: keep running in the background", () => {
  it("turning it on stores the choice and tells the native side", async () => {
    store(false);
    renderTab();
    expect(toggle()).toHaveAttribute("aria-checked", "false");
    expect(h.mode.applyKeepRunningInBackground).not.toHaveBeenCalled();

    fireEvent.click(toggle());

    expect(toggle()).toHaveAttribute("aria-checked", "true");
    expect(h.mode.applyKeepRunningInBackground).toHaveBeenCalledWith(true);
    await waitFor(() => expect(loadSettings().keepRunningInBackground).toBe(true));
  });

  it("turning it off again is sent as well", async () => {
    store(true);
    renderTab();
    expect(toggle()).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle());

    expect(h.mode.applyKeepRunningInBackground).toHaveBeenLastCalledWith(false);
    await waitFor(() => expect(loadSettings().keepRunningInBackground).toBe(false));
  });

  it("explains it in this desktop's terms", () => {
    store(false);
    renderTab();
    expect(screen.getByText("description for macos")).toBeInTheDocument();
  });

  it("goes back off, and says why, when the native side cannot keep the app running", async () => {
    store(false);
    h.mode.applyKeepRunningInBackground.mockResolvedValue(false);
    renderTab();

    fireEvent.click(toggle());

    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "false"));
    expect(screen.getByText("unavailable on macos")).toBeInTheDocument();
    await waitFor(() => expect(loadSettings().keepRunningInBackground).toBe(false));
  });

  it("does not show a stored 'on' that the native side could not honour at startup", async () => {
    store(true);
    h.mode.applyKeepRunningInBackground.mockResolvedValue(false);
    renderTab();

    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "false"));
    expect(screen.getByText("unavailable on macos")).toBeInTheDocument();
  });

  it("is not shown where the app cannot stay in the background", () => {
    h.mode.canKeepRunningInBackground = false;
    store(true);
    renderTab();
    expect(screen.queryByText(LABEL)).not.toBeInTheDocument();
    expect(h.mode.applyKeepRunningInBackground).not.toHaveBeenCalled();
  });
});
