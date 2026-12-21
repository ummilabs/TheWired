import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));

import { TauriSigner } from "../tauriSigner";

/**
 * A keystore command that fails rejects with a plain string. Every caller
 * shows `error.message` and falls back to a generic line otherwise, so the
 * keystore's own reason was never seen: a key that could not be saved read
 * "Key generation failed".
 */
describe("TauriSigner: a keystore refusal reaches the caller as an Error", () => {
  const NOT_SAVED = "Couldn't save the key on this computer";

  beforeEach(() => {
    h.invoke.mockReset();
  });

  it.each([
    ["generateKey", () => TauriSigner.generateKey()],
    ["importKey", () => TauriSigner.importKey("1".repeat(64))],
    ["switchAccount", () => TauriSigner.switchAccount("a".repeat(64))],
  ])("%s", async (_name, run) => {
    h.invoke.mockRejectedValue(NOT_SAVED);
    const failure = await run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(NOT_SAVED);
  });

  it("passes a real Error through as it is", async () => {
    const boom = new Error("ipc down");
    h.invoke.mockRejectedValue(boom);
    await expect(TauriSigner.generateKey()).rejects.toBe(boom);
  });

  it("logs one account out of the keystore by name, and all of them without one", async () => {
    h.invoke.mockResolvedValue(undefined);
    await TauriSigner.logOut("c".repeat(64));
    expect(h.invoke).toHaveBeenLastCalledWith("keystore_clear_active", { pubkey: "c".repeat(64) });
    await TauriSigner.clearActive();
    expect(h.invoke).toHaveBeenLastCalledWith("keystore_clear_active");
  });

  // The question at logout is about the account being logged out, which is
  // not always the keystore's active one.
  it("reads the backup state of a named account, or of the active one", async () => {
    h.invoke.mockResolvedValue({ backedUp: true });
    await TauriSigner.backupStatus("c".repeat(64));
    expect(h.invoke).toHaveBeenLastCalledWith("keystore_backup_status", { pubkey: "c".repeat(64) });
    await TauriSigner.backupStatus();
    expect(h.invoke).toHaveBeenLastCalledWith("keystore_backup_status", { pubkey: undefined });
  });

  it("still answers with the pubkey when the key was stored", async () => {
    h.invoke.mockResolvedValue("b".repeat(64));
    await expect(TauriSigner.generateKey()).resolves.toBe("b".repeat(64));
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith("keystore_generate_key");
  });
});
