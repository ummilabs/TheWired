import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { login } from "@/store/slices/identitySlice";

// SecuritySettingsTab decides "is this the desktop app" once, at import.
const h = vi.hoisted(() => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  return {
    backupStatus: vi.fn(),
    markBackedUp: vi.fn(),
    getSecretKey: vi.fn(),
    invoke: vi.fn(),
    removeAccount: vi.fn(),
  };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));

vi.mock("@/lib/nostr/tauriSigner", () => ({
  TauriSigner: class {
    static backupStatus = h.backupStatus;
    static markBackedUp = h.markBackedUp;
    getSecretKey = h.getSecretKey;
  },
}));
vi.mock("@/lib/nostr/loginFlow", () => ({ addAccountFromSecret: vi.fn(), removeAccount: h.removeAccount }));
vi.mock("@/features/calling/accountChangeMedia", () => ({
  selectActiveMediaSession: () => null,
  endMediaSessionsForAccountChange: vi.fn(),
}));
// The logout question names the account; no profile is fetched here.
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: { name: "Main" } }) }));
vi.mock("@/features/calling/EndCallConfirmDialog", () => ({
  CallDropNotice: () => null,
  // Not in a call: the action runs at once.
  useEndCallConfirm: () => ({ confirmIfInCall: (_kind: string, run: () => void) => run(), dialog: null }),
}));

import { SecuritySettingsTab } from "../SecuritySettingsTab";

const PK = "a".repeat(64);

function renderTab(signerType: "tauri_keystore" | "nip46" = "tauri_keystore") {
  const store = createTestStore();
  store.dispatch(login({ pubkey: PK, signerType }));
  return render(
    <Provider store={store}>
      <MemoryRouter>
        <SecuritySettingsTab />
      </MemoryRouter>
    </Provider>,
  );
}

describe("Settings → Security: key storage", () => {
  beforeEach(() => {
    h.backupStatus.mockReset();
    h.markBackedUp.mockReset();
    h.getSecretKey.mockReset();
  });

  it("shows which keychain tier holds the key and warns about a downgrade", async () => {
    h.backupStatus.mockResolvedValue({
      backedUp: true,
      fallbackPresent: false,
      signedRelease: true,
      keychainTier: "legacy",
      fallbackReason: null,
    });
    renderTab();
    const storage = await screen.findByTestId("key-storage");
    expect(storage).toHaveAttribute("data-tier", "legacy");
    expect(storage).toHaveTextContent(/login keychain, without Touch ID/i);
    expect(screen.getByTestId("key-backup-ok")).toBeInTheDocument();
  });

  it("warns when the key had to go to a plaintext file on a signed build", async () => {
    h.backupStatus.mockResolvedValue({
      backedUp: false,
      fallbackPresent: true,
      signedRelease: true,
      keychainTier: "file_only",
      fallbackReason: "keychain_write_failed",
    });
    renderTab();
    expect(await screen.findByTestId("key-storage-file")).toHaveAttribute("data-reason", "keychain_write_failed");
    // The backup reminder no longer claims the file is a temporary safety net.
    expect(screen.getByTestId("key-backup-notice")).not.toHaveTextContent(/safety net/i);
  });

  it("shows the refusal when OS authentication is cancelled, and no key", async () => {
    h.backupStatus.mockResolvedValue({
      backedUp: false,
      fallbackPresent: false,
      signedRelease: true,
      keychainTier: "biometric",
      fallbackReason: null,
    });
    h.getSecretKey.mockRejectedValue(new Error("Secret key reveal cancelled"));
    renderTab();
    await screen.findByTestId("key-storage");

    await userEvent.click(screen.getByRole("button", { name: /reveal secret key/i }));

    expect(await screen.findByText("Secret key reveal cancelled")).toBeInTheDocument();
    expect(screen.queryByText(/secret key \(nsec\)/i)).toBeNull();
    expect(screen.getByRole("button", { name: /i've saved my key/i })).toBeDisabled();
  });

  it("explains the plaintext copy kept until a backup is confirmed", async () => {
    h.backupStatus.mockResolvedValue({
      backedUp: false,
      fallbackPresent: true,
      signedRelease: true,
      keychainTier: "biometric",
      fallbackReason: "backup_not_confirmed",
    });
    renderTab();
    expect(await screen.findByTestId("key-storage-file")).toHaveAttribute("data-reason", "backup_not_confirmed");
    expect(screen.getByTestId("key-backup-notice")).toBeInTheDocument();
  });
});

describe("Settings → Security: danger zone", () => {
  const stored = (backedUp: boolean) => ({
    backedUp,
    fallbackPresent: !backedUp,
    signedRelease: true,
    keychainTier: "biometric",
    fallbackReason: backedUp ? null : "backup_not_confirmed",
  });

  beforeEach(() => {
    h.backupStatus.mockReset();
    h.invoke.mockReset();
    h.removeAccount.mockReset();
  });

  it("deletes the key, then logs out", async () => {
    h.backupStatus.mockResolvedValue(stored(true));
    h.invoke.mockResolvedValue(undefined);
    renderTab();
    await screen.findByTestId("key-backup-ok");

    await userEvent.click(screen.getByRole("button", { name: /^delete key$/i }));
    await userEvent.click(await screen.findByRole("button", { name: /confirm delete/i }));

    await vi.waitFor(() => expect(h.removeAccount).toHaveBeenCalledExactlyOnceWith(PK));
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith("keystore_delete_key", { pubkey: PK });
    expect(screen.queryByTestId("delete-key-error")).toBeNull();
  });

  // Logging out anyway would look like the key was deleted. Log Out keeps
  // keys now, so nothing else would delete it either.
  it("stays logged in and says so when the key could not be deleted", async () => {
    h.backupStatus.mockResolvedValue(stored(true));
    h.invoke.mockRejectedValue("keychain is locked");
    renderTab();
    await screen.findByTestId("key-backup-ok");

    await userEvent.click(screen.getByRole("button", { name: /^delete key$/i }));
    await userEvent.click(await screen.findByRole("button", { name: /confirm delete/i }));

    const error = await screen.findByTestId("delete-key-error");
    expect(error).toHaveTextContent(/was not deleted/i);
    expect(error).toHaveTextContent(/keychain is locked/);
    expect(error).toHaveTextContent(/still logged in/i);
    expect(h.removeAccount).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^delete key$/i })).toBeEnabled();
  });

  it("says that logging out asks what happens to the key", async () => {
    h.backupStatus.mockResolvedValue(stored(false));
    renderTab();
    expect(await screen.findByText(/asked whether its key stays on this computer/i)).toBeInTheDocument();
  });

  it("Log Out asks about the key first, and keeping it deletes nothing", async () => {
    h.backupStatus.mockResolvedValue(stored(true));
    renderTab();
    await screen.findByTestId("key-backup-ok");

    await userEvent.click(screen.getByRole("button", { name: /^log out$/i }));

    expect(await screen.findByTestId("logout-key-dialog")).toBeInTheDocument();
    expect(h.removeAccount).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: /^log out, keep key$/i }));
    await vi.waitFor(() => expect(h.removeAccount).toHaveBeenCalledExactlyOnceWith(PK));
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("Log Out can remove the key too: it goes first, then the logout", async () => {
    h.backupStatus.mockResolvedValue(stored(true));
    h.invoke.mockResolvedValue(undefined);
    renderTab();
    await screen.findByTestId("key-backup-ok");

    await userEvent.click(screen.getByRole("button", { name: /^log out$/i }));
    await userEvent.click(await screen.findByRole("button", { name: /also remove the key/i }));
    const remove = screen.getByRole("button", { name: /^remove key & log out$/i });
    await vi.waitFor(() => expect(remove).toBeEnabled());
    await userEvent.click(remove);

    await vi.waitFor(() => expect(h.removeAccount).toHaveBeenCalledExactlyOnceWith(PK));
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith("keystore_delete_key", { pubkey: PK });
    expect(h.invoke.mock.invocationCallOrder[0]).toBeLessThan(h.removeAccount.mock.invocationCallOrder[0]);
  });

  it("warns that deleting a key with no confirmed backup ends the account", async () => {
    h.backupStatus.mockResolvedValue(stored(false));
    renderTab();
    await screen.findByTestId("key-storage");

    await userEvent.click(screen.getByRole("button", { name: /^delete key$/i }));

    const warning = await screen.findByTestId("delete-key-warning");
    expect(warning).toHaveAttribute("data-backed-up", "no");
    expect(warning).toHaveTextContent(/haven't confirmed a backup/i);
    expect(warning).toHaveTextContent(/no one can recover it/i);
    expect(screen.getByRole("button", { name: /confirm delete/i })).toBeInTheDocument();
  });

  it("assumes there is no backup when the keystore can't say", async () => {
    h.backupStatus.mockRejectedValue(new Error("No active account"));
    renderTab();

    await userEvent.click(await screen.findByRole("button", { name: /^delete key$/i }));

    expect(await screen.findByTestId("delete-key-warning")).toHaveAttribute("data-backed-up", "no");
  });

  it("gives the plain irreversible warning once a backup is confirmed", async () => {
    h.backupStatus.mockResolvedValue(stored(true));
    renderTab();
    await screen.findByTestId("key-backup-ok");

    await userEvent.click(screen.getByRole("button", { name: /^delete key$/i }));

    const warning = await screen.findByTestId("delete-key-warning");
    await vi.waitFor(() => expect(warning).toHaveAttribute("data-backed-up", "yes"));
    expect(warning).toHaveTextContent(/irreversible/i);
    expect(warning).not.toHaveTextContent(/haven't confirmed/i);
  });
});

describe("Settings → Security: an account on a remote signer", () => {
  // The keystore may still hold the key of an account that was logged out
  // of. Revealing here would show that one under this account's name.
  it("offers no reveal, and says where the key is", () => {
    h.backupStatus.mockReset();
    renderTab("nip46");

    expect(screen.getByTestId("secret-key-remote")).toHaveTextContent(/held by your remote signer/i);
    expect(screen.queryByRole("button", { name: /reveal/i })).toBeNull();
    expect(h.backupStatus).not.toHaveBeenCalled();
  });

  // It has no key here, so there is nothing to ask about, and whatever key
  // the keystore does hold belongs to another account.
  it("logs out with no question about a key", async () => {
    h.backupStatus.mockReset();
    h.invoke.mockReset();
    h.removeAccount.mockReset();
    renderTab("nip46");

    await userEvent.click(screen.getByRole("button", { name: /^log out$/i }));

    expect(h.removeAccount).toHaveBeenCalledExactlyOnceWith(PK);
    expect(screen.queryByTestId("logout-key-dialog")).toBeNull();
    expect(h.backupStatus).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
  });
});
