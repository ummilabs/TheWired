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

  it("still answers with the pubkey when the key was stored", async () => {
    h.invoke.mockResolvedValue("b".repeat(64));
    await expect(TauriSigner.generateKey()).resolves.toBe("b".repeat(64));
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith("keystore_generate_key");
  });
});
