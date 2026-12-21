import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({ markBackedUp: vi.fn(), getSecretKey: vi.fn() }));

vi.mock("@/lib/nostr/tauriSigner", () => ({
  TauriSigner: class {
    static markBackedUp = h.markBackedUp;
    getSecretKey = h.getSecretKey;
  },
}));

import { WelcomeStep } from "../ProfileWizard";

const NPUB = "npub1testtesttesttesttesttesttesttesttesttesttesttesttesttest";
const SECRET_HEX = "11".repeat(32);

function renderStep(canBackupNsec = true) {
  const onNext = vi.fn();
  render(<WelcomeStep npub={NPUB} copied={false} canBackupNsec={canBackupNsec} onCopy={vi.fn()} onNext={onNext} />);
  return { onNext };
}

const tick = () => userEvent.click(screen.getByRole("checkbox"));
const reveal = () => userEvent.click(screen.getByRole("button", { name: /reveal secret key/i }));
const next = () => screen.getByRole("button", { name: /set up your profile/i });

/**
 * The keystore acts on a confirmed backup: on a signed build it lets the
 * plaintext copy of the key go. This step cannot be passed without the tick,
 * so a tick alone is not a backup. It counts only for a key that was shown.
 */
describe("onboarding: confirming a backup of a new key", () => {
  beforeEach(() => {
    h.markBackedUp.mockReset().mockResolvedValue(undefined);
    h.getSecretKey.mockReset().mockResolvedValue(SECRET_HEX);
  });

  it("does not record a backup for a key that was never revealed, and still lets the person go on", async () => {
    const { onNext } = renderStep();
    expect(next()).toBeDisabled();

    await tick();

    expect(next()).toBeEnabled();
    expect(screen.getByTestId("backup-not-shown")).toHaveTextContent(/ask again in settings/i);
    await userEvent.click(next());
    expect(onNext).toHaveBeenCalledOnce();
    expect(h.markBackedUp).not.toHaveBeenCalled();
    expect(h.getSecretKey).not.toHaveBeenCalled();
  });

  it("records the backup once the key was revealed and the box ticked", async () => {
    renderStep();
    await reveal();
    await screen.findByRole("button", { name: /copy nsec/i });
    expect(h.markBackedUp).not.toHaveBeenCalled();

    await tick();

    await waitFor(() => expect(h.markBackedUp).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("backup-not-shown")).toBeNull();
  });

  it("records it when the key is revealed after the tick", async () => {
    renderStep();
    await tick();
    expect(h.markBackedUp).not.toHaveBeenCalled();

    await reveal();

    await waitFor(() => expect(h.markBackedUp).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("backup-not-shown")).toBeNull();
  });

  it("records nothing when the reveal was refused", async () => {
    h.getSecretKey.mockRejectedValue(new Error("Authentication cancelled"));
    renderStep();

    await reveal();
    expect(await screen.findByText("Authentication cancelled")).toBeInTheDocument();
    await tick();

    expect(next()).toBeEnabled();
    expect(h.markBackedUp).not.toHaveBeenCalled();
  });

  it("asks nothing of an account whose key this app did not create", () => {
    renderStep(false);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(next()).toBeEnabled();
    expect(h.markBackedUp).not.toHaveBeenCalled();
  });
});
