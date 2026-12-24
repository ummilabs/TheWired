/**
 * Settings → App → Updates, when the app's own install does not work on this
 * computer (Windows refuses to start the installer, the app's folder cannot be
 * written): it says the app is unchanged and where the installer is, both
 * right after a failed try and when the check reports an earlier one.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";
import { createTestStore } from "@/__tests__/helpers/createTestStore";

const h = vi.hoisted(() => {
  // The update section only exists in the desktop app, which the modules tell
  // apart when they load.
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  /** Stands in for the IPC channel the install reports its progress on. */
  class FakeChannel {
    onmessage: (message: unknown) => void = () => {};
  }
  return { invoke: vi.fn(), FakeChannel };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke, Channel: h.FakeChannel }));
vi.mock("../backgroundMode", () => ({
  canKeepRunningInBackground: false,
  applyKeepRunningInBackground: async (enabled: boolean) => enabled,
}));

import { AppSettingsTab } from "../AppSettingsTab";

const REFUSED = "Windows did not start the installer: Access is denied. (os error 5)";
const INSTALLERS = "https://github.com/ummilabs/TheWired/releases/latest";

/** What the two update commands answer; anything else answers nothing. */
function updates(check: unknown, install: () => Promise<unknown> = () => Promise.resolve("9.9.9")) {
  h.invoke.mockImplementation((command: string) => {
    if (command === "app_update_check") return Promise.resolve(check);
    if (command === "app_update_install") return install();
    return Promise.resolve(undefined);
  });
}

function renderTab() {
  return render(
    <Provider store={createTestStore()}>
      <MemoryRouter>
        <AppSettingsTab />
      </MemoryRouter>
    </Provider>,
  );
}

const installerLink = () => screen.queryByRole("link", { name: "download the installer" });

beforeEach(() => {
  localStorage.clear();
  h.invoke.mockReset();
});

describe("Settings → App: an update the app could not install", () => {
  it("says an earlier try failed on this computer, and still offers to install", async () => {
    updates({ version: "9.9.9", failedBefore: REFUSED, installUnasked: false });
    renderTab();

    fireEvent.click(screen.getByRole("button", { name: "Check for Updates" }));

    expect(await screen.findByText("v9.9.9 available")).toBeInTheDocument();
    expect(screen.getByText("An earlier try to install it on this computer did not work:")).toBeInTheDocument();
    expect(screen.getByText(REFUSED)).toBeInTheDocument();
    expect(installerLink()).toHaveAttribute("href", INSTALLERS);
    expect(screen.getByRole("button", { name: "Download & Install" })).toBeInTheDocument();
  });

  it("after a failed install says the app is unchanged and where the installer is", async () => {
    updates({ version: "9.9.9", failedBefore: null, installUnasked: true }, () =>
      Promise.reject({ stage: "install", message: REFUSED }),
    );
    renderTab();

    fireEvent.click(screen.getByRole("button", { name: "Check for Updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Download & Install" }));

    expect(await screen.findByText(REFUSED)).toBeInTheDocument();
    expect(screen.getByText("You are still on the version you had.")).toBeInTheDocument();
    expect(installerLink()).toHaveAttribute("href", INSTALLERS);
  });

  it("a download that failed shows its reason and nothing about installers", async () => {
    updates({ version: "9.9.9", failedBefore: null, installUnasked: true }, () =>
      Promise.reject({ stage: "fetch", message: "Download request failed with status: 503" }),
    );
    renderTab();

    fireEvent.click(screen.getByRole("button", { name: "Check for Updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Download & Install" }));

    expect(await screen.findByText("Download request failed with status: 503")).toBeInTheDocument();
    expect(installerLink()).toBeNull();
  });

  it("an update with nothing on record is offered with no warning", async () => {
    updates({ version: "9.9.9", failedBefore: null, installUnasked: true });
    renderTab();

    fireEvent.click(screen.getByRole("button", { name: "Check for Updates" }));

    expect(await screen.findByText("v9.9.9 available")).toBeInTheDocument();
    expect(installerLink()).toBeNull();
  });
});
