import { invoke } from "@tauri-apps/api/core";
import type { NostrEvent, UnsignedEvent } from "../../types/nostr";
import type { NostrSigner } from "./signer";
import { serializeEvent } from "./serialization";

interface SignedEventResult {
  id: string;
  sig: string;
}

/**
 * Where the identity key landed (see keystore.rs `KeychainTier`):
 * - `biometric`: macOS Data Protection keychain behind Touch ID / the login password
 * - `data_protection`: macOS Data Protection keychain without that check
 * - `legacy`: the older macOS login keychain
 * - `os_store`: Windows Credential Manager / Linux Secret Service
 * - `file_only`: no keychain took it; only the plaintext file holds it
 */
export type KeychainTier = "biometric" | "data_protection" | "legacy" | "os_store" | "file_only";

/**
 * Why a plaintext copy of the key exists (see keystore.rs `FallbackReason`).
 * `backup_not_confirmed`: the keychain copy is fine, and the file stays as the
 * second copy until the user confirms a backup.
 */
export type KeyFallbackReason =
  | "unsigned_build"
  | "keychain_write_failed"
  | "keychain_unverified"
  | "backup_not_confirmed";

/**
 * A keystore command that fails rejects with a plain string. Callers show
 * `error.message`, so without this the keystore's own reason ("the key could
 * not be saved", "No key found for account…") never reached the screen.
 */
function asError(reason: unknown): never {
  throw reason instanceof Error ? reason : new Error(String(reason));
}

/** Backup and storage state of the active keystore account (see keystore.rs `BackupStatus`). */
export interface KeyBackupStatus {
  /** The user confirmed they hold a backup of this key (or imported it). */
  backedUp: boolean;
  /** A plaintext copy of the key currently exists on disk. */
  fallbackPresent: boolean;
  /** Signed CI build — the only kind that can go without the plaintext file, once a backup is confirmed. */
  signedRelease: boolean;
  /** Where the key is stored; null when it was never recorded and the keychain can't say. */
  keychainTier: KeychainTier | null;
  /** Why the plaintext copy exists; null when there is none. */
  fallbackReason: KeyFallbackReason | null;
}

export class TauriSigner implements NostrSigner {
  async getPublicKey(): Promise<string> {
    return invoke<string>("keystore_get_public_key");
  }

  async signEvent(unsigned: UnsignedEvent): Promise<NostrEvent> {
    const serialized = serializeEvent(unsigned);
    const result = await invoke<SignedEventResult>("keystore_sign_event", {
      serializedEvent: serialized,
    });

    return {
      ...unsigned,
      id: result.id,
      sig: result.sig,
    };
  }

  async getSecretKey(): Promise<string> {
    return invoke<string>("keystore_get_secret_key");
  }

  async nip44Encrypt(recipientPubkey: string, plaintext: string): Promise<string> {
    return invoke<string>("keystore_nip44_encrypt", { recipientPubkey, plaintext });
  }

  async nip44Decrypt(senderPubkey: string, ciphertext: string): Promise<string> {
    return invoke<string>("keystore_nip44_decrypt", { senderPubkey, ciphertext });
  }

  /**
   * Pubkeys of every key the keystore holds for this app, signed in or not.
   * Logging out keeps the key unless the person removes it too, so this is
   * how a logged-out account is found again.
   */
  static async listAccounts(): Promise<string[]> {
    return invoke<string[]>("keystore_list_accounts");
  }

  /** Switch the active keystore account. Rejects when the keystore has no key for it. */
  static async switchAccount(pubkey: string): Promise<void> {
    await invoke("keystore_switch_account", { pubkey }).catch(asError);
  }

  /**
   * Generate a brand-new keypair (always creates new, never reuses). Returns pubkey.
   * Rejects, creating no account, when the key could not be stored on this computer.
   */
  static async generateKey(): Promise<string> {
    return invoke<string>("keystore_generate_key").catch(asError);
  }

  /**
   * Full logout: the keystore has no active account and holds no key in
   * memory. The keys stay stored.
   */
  static async clearActive(): Promise<void> {
    await invoke("keystore_clear_active");
  }

  /**
   * Log one account out of the keystore: its in-memory key is dropped, and the
   * active account if it is this one. The key stays stored, so signing in
   * again has to read the keystore, which asks for Touch ID where the key has it.
   */
  static async logOut(pubkey: string): Promise<void> {
    await invoke("keystore_clear_active", { pubkey });
  }

  /**
   * Import an nsec (bech32) or hex secret key into the Tauri keystore.
   * Returns the resulting hex pubkey. Rejects when the key could not be stored.
   */
  static async importKey(nsecOrHex: string): Promise<string> {
    const secretHex = await parseSecretKey(nsecOrHex);
    return invoke<string>("keystore_import_key", { secretHex }).catch(asError);
  }

  /**
   * The pubkey an nsec / hex secret belongs to, computed locally WITHOUT
   * touching the keystore. `importKey` makes the imported key the active
   * signer, so anything that must still be signed by the current account
   * (ending a call) has to know the target first. Throws on invalid input.
   */
  static async pubkeyForSecret(nsecOrHex: string): Promise<string> {
    const secretHex = await parseSecretKey(nsecOrHex);
    const [{ getPublicKey }, { hexToBytes }] = await Promise.all([
      import("nostr-tools/pure"),
      import("@noble/hashes/utils"),
    ]);
    return getPublicKey(hexToBytes(secretHex));
  }

  /** Store an arbitrary secret (NIP-46 bunker connection, NWC URI) in the OS keychain. */
  static async setSecret(key: string, value: string): Promise<void> {
    await invoke("keystore_set_secret", { key, value });
  }

  /** Read a secret stored via setSecret. Returns null if absent. */
  static async getSecret(key: string): Promise<string | null> {
    return invoke<string | null>("keystore_get_secret", { key });
  }

  /** Delete a secret stored via setSecret. */
  static async deleteSecret(key: string): Promise<void> {
    await invoke("keystore_delete_secret", { key });
  }

  /** Backup state of `pubkey`'s key, or of the active account's. */
  static async backupStatus(pubkey?: string): Promise<KeyBackupStatus> {
    return invoke<KeyBackupStatus>("keystore_backup_status", { pubkey });
  }

  /**
   * Record that the user confirmed a backup of the active key. Settings stops
   * asking for one, and a signed build then removes the plaintext copy once
   * the keychain copy reads back (this can ask for Touch ID). Returns the
   * resulting status.
   */
  static async markBackedUp(): Promise<KeyBackupStatus> {
    return invoke<KeyBackupStatus>("keystore_mark_backed_up");
  }
}

/** Validate an nsec (bech32) or 64-hex secret and return it as lowercase hex. */
async function parseSecretKey(nsecOrHex: string): Promise<string> {
  if (nsecOrHex.startsWith("nsec1")) {
    const { decode } = await import("nostr-tools/nip19");
    const decoded = decode(nsecOrHex);
    if (decoded.type !== "nsec") {
      throw new Error("Invalid nsec string");
    }
    // decoded.data is Uint8Array for nsec
    return Array.from(decoded.data as Uint8Array)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  // Validate hex format: 64 hex chars = 32 bytes
  if (!/^[0-9a-fA-F]{64}$/.test(nsecOrHex)) {
    throw new Error("Invalid secret key: must be 64 hex characters or an nsec");
  }
  return nsecOrHex.toLowerCase();
}
