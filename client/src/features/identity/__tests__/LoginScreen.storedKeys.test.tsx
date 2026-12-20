import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Provider } from "react-redux";
import { createTestStore } from "@/__tests__/helpers/createTestStore";

const h = vi.hoisted(() => ({
  listAccounts: vi.fn(),
  switchAccount: vi.fn(),
  generateKey: vi.fn(),
  performLogin: vi.fn(),
}));

vi.mock("@/lib/nostr/tauriSigner", () => ({
  TauriSigner: class {
    static listAccounts = h.listAccounts;
    static switchAccount = h.switchAccount;
    static generateKey = h.generateKey;
  },
}));
vi.mock("@/lib/nostr/loginFlow", () => ({
  performLogin: h.performLogin,
  performLogout: vi.fn(),
  switchAccount: vi.fn(),
  removeAccount: vi.fn(),
}));

import { LoginScreen } from "../LoginScreen";

const PK = "c".repeat(64);
const win = window as unknown as Record<string, unknown>;

function renderLogin() {
  const store = createTestStore();
  render(
    <Provider store={store}>
      <LoginScreen />
    </Provider>,
  );
  return store;
}

/**
 * Logging out keeps the key in the keystore, and so does a lost session. The
 * login screen has to offer it, or the only ways in are pasting the nsec and
 * generating a new identity.
 */
describe("LoginScreen: a key already on this computer", () => {
  beforeEach(() => {
    for (const fn of Object.values(h)) fn.mockReset();
    win.__TAURI_INTERNALS__ = {};
  });
  afterEach(() => {
    delete win.__TAURI_INTERNALS__;
  });

  it("signs in with the stored key: the keystore switches to it, then the login runs", async () => {
    h.listAccounts.mockResolvedValue([PK]);
    h.switchAccount.mockResolvedValue(undefined);
    h.performLogin.mockResolvedValue(undefined);
    const store = renderLogin();

    await userEvent.click(await screen.findByRole("button", { name: /npub1.*log in/i }));

    expect(h.switchAccount).toHaveBeenCalledExactlyOnceWith(PK);
    expect(h.performLogin).toHaveBeenCalledExactlyOnceWith("tauri", PK);
    expect(h.switchAccount.mock.invocationCallOrder[0]).toBeLessThan(h.performLogin.mock.invocationCallOrder[0]);
    // An existing key, not a new identity: no key is generated, and onboarding
    // treats it like an import.
    expect(h.generateKey).not.toHaveBeenCalled();
    expect(store.getState().onboarding.loginMethod).toBe("import");
  });

  it("shows the keystore's reason when the key can't be opened, and logs nothing in", async () => {
    h.listAccounts.mockResolvedValue([PK]);
    h.switchAccount.mockRejectedValue(new Error("No key found for account cccccccccccc"));
    renderLogin();

    await userEvent.click(await screen.findByRole("button", { name: /npub1.*log in/i }));

    expect(await screen.findByText("No key found for account cccccccccccc")).toBeInTheDocument();
    expect(h.performLogin).not.toHaveBeenCalled();
    // Still offered, to try again.
    expect(screen.getByRole("button", { name: /npub1.*log in/i })).toBeEnabled();
  });

  it("shows only import and generate when the keystore holds nothing", async () => {
    h.listAccounts.mockResolvedValue([]);
    renderLogin();

    expect(await screen.findByRole("button", { name: /generate new identity/i })).toBeInTheDocument();
    await vi.waitFor(() => expect(h.listAccounts).toHaveBeenCalled());
    expect(screen.queryByTestId("stored-keys")).toBeNull();
  });
});
