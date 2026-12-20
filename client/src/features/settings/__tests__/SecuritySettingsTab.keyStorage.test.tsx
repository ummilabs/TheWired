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
});
