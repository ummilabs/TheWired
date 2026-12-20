import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { KeyBackupNotice } from "../KeyBackupNotice";

describe("KeyBackupNotice", () => {
  it("asks for a backup and keeps the confirm disabled until the key was revealed", () => {
    const onConfirm = vi.fn();
    render(
      <KeyBackupNotice
        status={{ backedUp: false, fallbackPresent: true, signedRelease: true, keychainTier: "biometric", fallbackReason: "keychain_unverified" }}
        canConfirm={false}
        onConfirm={onConfirm}
      />,
    );
    expect(screen.getByTestId("key-backup-notice")).toBeInTheDocument();
    const btn = screen.getByRole("button", { name: /i've saved my key/i });
    expect(btn).toBeDisabled();
    expect(screen.getByText(/reveal the key first/i)).toBeInTheDocument();
    fireEvent.click(btn);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("lets the user confirm once the key has been revealed", () => {
    const onConfirm = vi.fn();
    render(
      <KeyBackupNotice
        status={{ backedUp: false, fallbackPresent: true, signedRelease: true, keychainTier: "biometric", fallbackReason: "keychain_unverified" }}
        canConfirm
        onConfirm={onConfirm}
      />,
    );
    const btn = screen.getByRole("button", { name: /i've saved my key/i });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("confirms the backup and leaves storage to the key storage notice", () => {
    render(
      <KeyBackupNotice
        status={{ backedUp: true, fallbackPresent: false, signedRelease: true, keychainTier: "biometric", fallbackReason: null }}
        canConfirm
        onConfirm={() => {}}
      />,
    );
    expect(screen.getByTestId("key-backup-ok")).toHaveTextContent(/backup confirmed/i);
    expect(screen.getByTestId("key-backup-ok")).not.toHaveTextContent(/keychain|file/i);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("no longer says the file copy lasts until the backup is confirmed", () => {
    render(
      <KeyBackupNotice
        status={{ backedUp: false, fallbackPresent: false, signedRelease: true, keychainTier: "biometric", fallbackReason: null }}
        canConfirm
        onConfirm={() => {}}
      />,
    );
    const notice = screen.getByTestId("key-backup-notice");
    expect(notice).toHaveTextContent(/exists only on this computer/i);
    expect(notice).not.toHaveTextContent(/safety net/i);
  });
});
