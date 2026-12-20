import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { KeyStorageNotice } from "../KeyStorageNotice";
import type { KeyBackupStatus } from "@/lib/nostr/tauriSigner";

function status(overrides: Partial<KeyBackupStatus>): KeyBackupStatus {
  return {
    backedUp: false,
    fallbackPresent: false,
    signedRelease: true,
    keychainTier: "biometric",
    fallbackReason: null,
    ...overrides,
  };
}

describe("KeyStorageNotice", () => {
  it("shows a Touch ID key calmly, with no file warning", () => {
    render(<KeyStorageNotice status={status({})} />);
    const box = screen.getByTestId("key-storage");
    expect(box).toHaveAttribute("data-tier", "biometric");
    expect(box).toHaveTextContent(/stored in macOS keychain, Touch ID/i);
    expect(box.className).not.toMatch(/amber/);
    expect(screen.queryByTestId("key-storage-file")).toBeNull();
  });

  it.each([
    ["data_protection", /without Touch ID/i],
    ["legacy", /login keychain, without Touch ID/i],
    ["file_only", /a file on this computer/i],
  ] as const)("warns when the key landed in the %s tier", (tier, text) => {
    render(<KeyStorageNotice status={status({ keychainTier: tier })} />);
    const box = screen.getByTestId("key-storage");
    expect(box).toHaveAttribute("data-tier", tier);
    expect(box).toHaveTextContent(text);
    expect(box.className).toMatch(/amber/);
  });

  it("says a downgraded key still needs OS authentication to be revealed", () => {
    render(<KeyStorageNotice status={status({ keychainTier: "data_protection" })} />);
    expect(screen.getByTestId("key-storage")).toHaveTextContent(/revealing it still needs Touch ID or your Mac password/i);
  });

  it("explains a plaintext copy left after the keychain refused the key", () => {
    render(
      <KeyStorageNotice
        status={status({ keychainTier: "file_only", fallbackPresent: true, fallbackReason: "keychain_write_failed" })}
      />,
    );
    const file = screen.getByTestId("key-storage-file");
    expect(file).toHaveAttribute("data-reason", "keychain_write_failed");
    expect(file).toHaveTextContent(/keychain refused your key/i);
    expect(file).toHaveTextContent(/other programs running as you/i);
  });

  it("explains a plaintext copy kept while the keychain copy is unverified", () => {
    render(
      <KeyStorageNotice
        status={status({ keychainTier: "biometric", fallbackPresent: true, fallbackReason: "keychain_unverified" })}
      />,
    );
    expect(screen.getByTestId("key-storage").className).toMatch(/amber/);
    expect(screen.getByTestId("key-storage-file")).toHaveTextContent(/couldn't be read back/i);
  });

  it("says the file is kept until a backup is confirmed, without raising an alarm", () => {
    render(
      <KeyStorageNotice
        status={status({ keychainTier: "biometric", fallbackPresent: true, fallbackReason: "backup_not_confirmed" })}
      />,
    );
    // The keychain copy is fine: this file is there on purpose.
    expect(screen.getByTestId("key-storage").className).not.toMatch(/amber/);
    const file = screen.getByTestId("key-storage-file");
    expect(file).toHaveAttribute("data-reason", "backup_not_confirmed");
    expect(file).toHaveTextContent(/haven't confirmed a backup/i);
    expect(file).toHaveTextContent(/other programs running as you can read it/i);
    expect(file).toHaveTextContent(/deleted once you confirm a backup/i);
  });

  it("notes the file kept on unsigned builds without raising an alarm", () => {
    render(
      <KeyStorageNotice
        status={status({
          signedRelease: false,
          keychainTier: "os_store",
          fallbackPresent: true,
          fallbackReason: "unsigned_build",
        })}
      />,
    );
    expect(screen.getByTestId("key-storage")).toHaveTextContent(/OS credential store/i);
    expect(screen.getByTestId("key-storage").className).not.toMatch(/amber/);
    expect(screen.getByTestId("key-storage-file")).toHaveTextContent(/not a signed release build/i);
  });

  it("renders nothing when the tier is unknown and there is no file", () => {
    const { container } = render(<KeyStorageNotice status={status({ keychainTier: null })} />);
    expect(container).toBeEmptyDOMElement();
  });
});
