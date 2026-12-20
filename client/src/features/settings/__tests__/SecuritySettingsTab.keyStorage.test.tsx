import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Provider } from "react-redux";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { login } from "@/store/slices/identitySlice";

// SecuritySettingsTab decides "is this the desktop app" once, at import.
const h = vi.hoisted(() => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  return { backupStatus: vi.fn(), markBackedUp: vi.fn(), getSecretKey: vi.fn() };
});

vi.mock("@/lib/nostr/tauriSigner", () => ({
  TauriSigner: class {
    static backupStatus = h.backupStatus;
    static markBackedUp = h.markBackedUp;
    getSecretKey = h.getSecretKey;
  },
}));
vi.mock("@/lib/nostr/loginFlow", () => ({ addAccountFromSecret: vi.fn(), removeAccount: vi.fn() }));
vi.mock("@/features/calling/accountChangeMedia", () => ({
  selectActiveMediaSession: () => null,
  endMediaSessionsForAccountChange: vi.fn(),
}));
vi.mock("@/features/calling/EndCallConfirmDialog", () => ({
  CallDropNotice: () => null,
  useEndCallConfirm: () => ({ confirmIfInCall: vi.fn(), dialog: null }),
}));

import { SecuritySettingsTab } from "../SecuritySettingsTab";

const PK = "a".repeat(64);

function renderTab() {
  const store = createTestStore();
  store.dispatch(login({ pubkey: PK, signerType: "tauri_keystore" }));
  return render(
    <Provider store={store}>
      <SecuritySettingsTab />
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
  });

  it("says that logging out keeps the key on this computer", async () => {
    h.backupStatus.mockResolvedValue(stored(false));
    renderTab();
    expect(await screen.findByText(/its key stays on this computer/i)).toBeInTheDocument();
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
