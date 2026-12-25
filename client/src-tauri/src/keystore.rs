use hex;
use rand::TryRng;
use secp256k1::{Keypair, SecretKey};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use zeroize::Zeroizing;

const SERVICE_NAME: &str = "app.thewired.desktop";

/// Set by the release workflow (`WIRED_SIGNED_RELEASE=1`) for CI-built, signed
/// bundles. Only such builds may go without the plaintext identity-key file,
/// and only for a key whose backup is confirmed (see `fallback_policy`).
/// On macOS, Data Protection keychain items are bound to the app's code
/// signature, so an ad-hoc/dev build without the file would lose the key on the
/// next rebuild. Windows Credential Manager and Linux Secret Service are not
/// signature-bound, but one rule for every platform keeps this predictable.
const SIGNED_RELEASE_BUILD: bool = option_env!("WIRED_SIGNED_RELEASE").is_some();

/// Where an identity key landed when it was stored. Recorded per account (see
/// `key_tier_path_in`) and shown in Settings → Security, so a key that lost
/// Touch ID or the keychain altogether is never a silent downgrade.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum KeychainTier {
    /// macOS Data Protection keychain, behind Touch ID or the login password on every read.
    Biometric,
    /// macOS Data Protection keychain without an access-control check.
    DataProtection,
    /// The older file-based macOS login keychain.
    Legacy,
    /// Windows Credential Manager or the Linux Secret Service.
    OsStore,
    /// No keychain took the key: only the plaintext file holds it.
    FileOnly,
}

impl KeychainTier {
    fn as_str(self) -> &'static str {
        match self {
            KeychainTier::Biometric => "biometric",
            KeychainTier::DataProtection => "data_protection",
            KeychainTier::Legacy => "legacy",
            KeychainTier::OsStore => "os_store",
            KeychainTier::FileOnly => "file_only",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        Some(match s.trim() {
            "biometric" => KeychainTier::Biometric,
            "data_protection" => KeychainTier::DataProtection,
            "legacy" => KeychainTier::Legacy,
            "os_store" => KeychainTier::OsStore,
            "file_only" => KeychainTier::FileOnly,
            _ => return None,
        })
    }
}

/// Why an identity key's plaintext file exists. Reported to Settings → Security.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FallbackReason {
    /// Unsigned or dev build: the keychain item may not survive the next rebuild.
    UnsignedBuild,
    /// No keychain accepted the key.
    KeychainWriteFailed,
    /// The keychain took the key but it didn't read back identical (or the read was cancelled).
    KeychainUnverified,
    /// Nobody has confirmed a backup of this key, so the file stays as the
    /// second copy, however good the keychain copy is.
    BackupNotConfirmed,
}

/// What a keychain write plus read-back proved about an identity key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeychainCheck {
    /// Read back from the keychain and identical.
    Verified,
    /// The keychain refused the write.
    WriteFailed,
    /// Written, but not read back identical. Where the read-back could change
    /// nothing (an unsigned build, a key with no confirmed backup) it is
    /// skipped, since it can prompt, and the key lands here too.
    Unverified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FallbackPolicy {
    /// (Re)write the plaintext file: the keychain alone can't be trusted with this key.
    Keep(FallbackReason),
    /// Delete the plaintext file: a signed build, a keychain copy that read
    /// back, and a confirmed backup.
    Drop,
}

/// Decide whether an identity key's plaintext file must exist. The file is the
/// second copy of a key that exists nowhere else, so the app removes it only
/// when ALL of these hold, and keeps (or rewrites) it otherwise:
/// - a signed release build: an unsigned/dev build's keychain item is bound to
///   a code signature that changes with every rebuild;
/// - the keychain copy read back identical;
/// - the person confirmed they hold a backup (or imported the key, which shows
///   they have it). Without one the keychain would be the only copy, and a
///   keychain reset, a new computer or a changed signature would end the account.
fn fallback_policy(check: KeychainCheck, backed_up: bool, signed_release: bool) -> FallbackPolicy {
    if !signed_release {
        return FallbackPolicy::Keep(FallbackReason::UnsignedBuild);
    }
    match check {
        KeychainCheck::WriteFailed => FallbackPolicy::Keep(FallbackReason::KeychainWriteFailed),
        _ if !backed_up => FallbackPolicy::Keep(FallbackReason::BackupNotConfirmed),
        KeychainCheck::Verified => FallbackPolicy::Drop,
        KeychainCheck::Unverified => FallbackPolicy::Keep(FallbackReason::KeychainUnverified),
    }
}

/// Which keychain tier took a write: tries each candidate in order and returns
/// the first that succeeded, or every error if none did. macOS walks Touch ID →
/// Data Protection → legacy keychain through this.
fn store_in_first_tier<'a, E>(
    tiers: impl IntoIterator<Item = (KeychainTier, Box<dyn FnOnce() -> Result<(), E> + 'a>)>,
) -> Result<KeychainTier, Vec<E>> {
    let mut errors = Vec::new();
    for (tier, store) in tiers {
        match store() {
            Ok(()) => return Ok(tier),
            Err(e) => errors.push(e),
        }
    }
    Err(errors)
}

/// Instance suffix for dev builds with multiple instances (namespaces keychain
/// accounts AND the embedded-relay data dir so concurrent dev instances don't
/// collide).
pub(crate) fn instance_suffix() -> String {
    match std::env::var("WIRED_INSTANCE") {
        Ok(id) if !id.is_empty() && id != "0" => format!("_{}", id),
        _ => String::new(),
    }
}

/// Numeric instance index (0 when unset) — used to give each dev instance a
/// distinct, stable embedded-relay port.
pub(crate) fn instance_index() -> u16 {
    std::env::var("WIRED_INSTANCE")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0)
}

/// Legacy key account name (single-key era)
fn get_legacy_key_account() -> String {
    format!("nostr_private_key{}", instance_suffix())
}

/// Legacy marker account name (single-key era)
fn get_legacy_marker_account() -> String {
    format!("nostr_key_marker{}", instance_suffix())
}

/// Per-account key account name
fn get_key_account_for(pubkey: &str) -> String {
    format!("nostr_pk_{}{}", pubkey, instance_suffix())
}

/// Per-account marker account name
fn get_marker_account_for(pubkey: &str) -> String {
    format!("nostr_mk_{}{}", pubkey, instance_suffix())
}

/// Account list keychain account name
fn get_account_list_account() -> String {
    format!("nostr_account_list{}", instance_suffix())
}

/// Generic secret keychain account name (NIP-46 bunker connection, NWC URI).
/// `key` is a caller-namespaced id like `nip46_<pubkey>` or `nwc_<pubkey>`,
/// already checked by [`validate_secret_key`] at the IPC boundary.
fn get_secret_account_for(key: &str) -> String {
    format!("nostr_secret_{}{}", key, instance_suffix())
}

/// Validate a transport-secret `key` at the IPC boundary. The key becomes part
/// of a keychain account name and of a fallback FILENAME under the app data dir,
/// so it must be a single safe path component: starts with an ASCII letter or
/// digit, then `[A-Za-z0-9_.-]`, no `..`, at most 192 bytes. That covers every
/// id the app generates (`nip46_<hex>`, `nwc_wallets_<hex>`,
/// `llm_apikey_<hex>_<nanoid>`, `music.projectKey.<hex>.<hex>`,
/// `embedded_relay_*`) and nothing a compromised webview could steer into `../`,
/// a hidden file, or a control-character payload.
fn validate_secret_key(key: &str) -> Result<String, String> {
    const MAX: usize = 192;
    let bytes = key.as_bytes();
    let first_ok = bytes.first().is_some_and(|b| b.is_ascii_alphanumeric());
    let rest_ok = bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
    if !first_ok || !rest_ok || bytes.len() > MAX || key.contains("..") {
        return Err("invalid secret key".to_string());
    }
    Ok(key.to_string())
}

/// Validate a `pubkey` argument at the IPC boundary: 64 lowercase hex
/// characters, the only form the app uses. It becomes part of keychain account
/// names and of file names under the app data dir, so nothing else gets that far.
fn validate_pubkey(pubkey: &str) -> Result<(), String> {
    let ok = pubkey.len() == 64 && pubkey.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if ok {
        Ok(())
    } else {
        Err("invalid public key".to_string())
    }
}

/// Fallback file for a (validated) secret key inside `dir` — a pure helper so
/// the path shape is unit-testable without an app handle.
fn secret_fallback_path_in(dir: &Path, key: &str) -> PathBuf {
    dir.join(format!("{}.secret", get_secret_account_for(key)))
}

/// Multi-key in-memory cache: pubkey → SecretKey
static CACHED_SECRETS: Mutex<Option<HashMap<String, SecretKey>>> = Mutex::new(None);

/// Currently active pubkey for signing operations
static ACTIVE_PUBKEY: Mutex<Option<String>> = Mutex::new(None);

fn get_cache() -> std::sync::MutexGuard<'static, Option<HashMap<String, SecretKey>>> {
    CACHED_SECRETS.lock().unwrap_or_else(|e| e.into_inner())
}

fn get_active() -> std::sync::MutexGuard<'static, Option<String>> {
    ACTIVE_PUBKEY.lock().unwrap_or_else(|e| e.into_inner())
}

// ─── macOS: Touch ID via security-framework ──────────────────────────────
//
// Uses the modern Data Protection keychain (kSecUseDataProtectionKeychain)
// with USER_PRESENCE access control, which triggers Touch ID with a
// device passcode fallback. A separate "marker" item stored WITHOUT
// biometric protection allows `has_key()` to check for key existence
// without triggering any auth prompt.
//
// Migration: on first run, if an old keyring-stored item exists in the
// legacy keychain, it is read (one final macOS password dialog), then
// re-stored in the Data Protection keychain with biometric protection,
// and the legacy item is deleted. Subsequent launches use Touch ID only.
// ─────────────────────────────────────────────────────────────────────────

#[cfg(target_os = "macos")]
mod platform {
    use super::{store_in_first_tier, KeychainTier, StoreUnread};
    use security_framework::passwords::{
        delete_generic_password_options, generic_password, set_generic_password_options,
        AccessControlOptions, PasswordOptions,
    };

    /// errSecItemNotFound
    const ITEM_NOT_FOUND: i32 = -25300;

    fn is_not_found(e: &security_framework::base::Error) -> bool {
        e.code() == ITEM_NOT_FOUND
    }

    /// errSecMissingEntitlement: this build cannot use the Data Protection keychain.
    const MISSING_ENTITLEMENT: i32 = -34018;

    /// Check if the key marker exists in the Data Protection keychain.
    /// The marker has no biometric access control — no auth prompt is triggered.
    /// Returns false (not an error) if the DP keychain is unavailable.
    pub fn marker_exists(service: &str, account: &str) -> Result<bool, String> {
        let mut opts = PasswordOptions::new_generic_password(service, account);
        opts.use_protected_keychain();
        match generic_password(opts) {
            Ok(_) => Ok(true),
            Err(e) if is_not_found(&e) => Ok(false),
            Err(e) => {
                // DP keychain may not be available (unsigned dev build, missing entitlement, etc.)
                // Treat as "marker not found" so we fall through to legacy check.
                log::warn!("Data Protection keychain marker check failed ({}): {e}", e.code());
                Ok(false)
            }
        }
    }

    /// Read the private key from the Data Protection keychain.
    /// Triggers Touch ID / passcode because the item has USER_PRESENCE access control.
    /// Returns None (not an error) if the DP keychain is unavailable,
    /// so callers can fall through to legacy storage.
    pub fn read_key(service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
        let mut opts = PasswordOptions::new_generic_password(service, account);
        opts.use_protected_keychain();
        match generic_password(opts) {
            Ok(data) => Ok(Some(data)),
            Err(e) if is_not_found(&e) => Ok(None),
            Err(e) => {
                let code = e.code();
                match code {
                    // User explicitly cancelled — propagate so we don't re-prompt
                    -128 => Err("Authentication cancelled".to_string()),
                    // All other errors (missing entitlement, DP keychain unavailable, etc.)
                    // → treat as "not found" so we fall through to legacy storage
                    _ => {
                        log::warn!("Data Protection keychain read failed ({}): {e}", code);
                        Ok(None)
                    }
                }
            }
        }
    }

    /// Store private key with Touch ID + passcode access control, plus an unprotected marker.
    /// Falls back to the non-biometric DP keychain, then the legacy keychain, and
    /// returns the tier that took it so the caller can record and surface a downgrade.
    pub fn store_key(
        service: &str,
        key_account: &str,
        marker_account: &str,
        key_data: &[u8],
    ) -> Result<KeychainTier, String> {
        // Delete any existing items to avoid errSecDuplicateItem
        let _ = delete_items(service, key_account, marker_account);
        let _ = delete_legacy_key(service, key_account);

        // Marker next to the key in the same keychain, with no access control so
        // `marker_exists` can check for a Data Protection key without an auth
        // prompt. `delete_items` clears it from either keychain.
        let write_marker = |protected: bool| {
            let mut marker_opts = PasswordOptions::new_generic_password(service, marker_account);
            if protected {
                marker_opts.use_protected_keychain();
            }
            let _ = set_generic_password_options(b"1", marker_opts);
        };

        let stored = store_in_first_tier::<security_framework::base::Error>([
            // Try 1: Data Protection keychain WITH biometric (ideal)
            (
                KeychainTier::Biometric,
                Box::new(|| {
                    let mut key_opts = PasswordOptions::new_generic_password(service, key_account);
                    key_opts.set_access_control_options(AccessControlOptions::USER_PRESENCE);
                    key_opts.use_protected_keychain();
                    set_generic_password_options(key_data, key_opts)
                }) as Box<dyn FnOnce() -> _>,
            ),
            // Try 2: Data Protection keychain WITHOUT biometric
            (
                KeychainTier::DataProtection,
                Box::new(|| {
                    let mut key_opts = PasswordOptions::new_generic_password(service, key_account);
                    key_opts.use_protected_keychain();
                    set_generic_password_options(key_data, key_opts)
                }),
            ),
            // Try 3: Legacy keychain (no DP flag, no biometric)
            (
                KeychainTier::Legacy,
                Box::new(|| {
                    let key_opts = PasswordOptions::new_generic_password(service, key_account);
                    set_generic_password_options(key_data, key_opts)
                }),
            ),
        ]);
        match stored {
            Ok(tier) => {
                write_marker(tier != KeychainTier::Legacy);
                Ok(tier)
            }
            Err(errors) => {
                let errors: Vec<String> = errors.iter().map(|e| format!("{} ({e})", e.code())).collect();
                Err(format!("Failed to store key in any keychain: {}", errors.join("; ")))
            }
        }
    }

    /// Move a key that was just read from the legacy keychain up to the Data
    /// Protection keychain, without a moment in which no keychain holds it.
    /// `store_key` clears both keychains before it writes, which is fine while
    /// the caller still has another copy; here the legacy item may be the only
    /// one. So it is deleted only after a Data Protection item took the key,
    /// and left exactly as it is when neither Data Protection tier is available
    /// (every launch of an unsigned build, for one).
    pub fn promote_legacy_key(
        service: &str,
        key_account: &str,
        marker_account: &str,
        key_data: &[u8],
    ) -> Result<KeychainTier, String> {
        // Data Protection leftovers only (a stale item, or one with other access
        // control, which an update cannot change). The legacy keychain is not touched.
        for account in [key_account, marker_account] {
            let mut opts = PasswordOptions::new_generic_password(service, account);
            opts.use_protected_keychain();
            let _ = delete_generic_password_options(opts);
        }

        // Touch ID first, then the Data Protection keychain without it, as `store_key` does.
        let add = |touch_id: bool| {
            let mut key_opts = PasswordOptions::new_generic_password(service, key_account);
            if touch_id {
                key_opts.set_access_control_options(AccessControlOptions::USER_PRESENCE);
            }
            key_opts.use_protected_keychain();
            set_generic_password_options(key_data, key_opts)
        };
        let promoted = store_in_first_tier::<security_framework::base::Error>([
            (KeychainTier::Biometric, Box::new(|| add(true)) as Box<dyn FnOnce() -> _>),
            (KeychainTier::DataProtection, Box::new(|| add(false))),
        ]);
        match promoted {
            Ok(tier) => {
                let mut marker_opts = PasswordOptions::new_generic_password(service, marker_account);
                marker_opts.use_protected_keychain();
                let _ = set_generic_password_options(b"1", marker_opts);
                // The new copy exists: the legacy key and its marker can go.
                for account in [key_account, marker_account] {
                    let _ = delete_generic_password_options(PasswordOptions::new_generic_password(service, account));
                }
                Ok(tier)
            }
            Err(_) => {
                // No Data Protection keychain here. The key stays where it was read from.
                let marker_opts = PasswordOptions::new_generic_password(service, marker_account);
                let _ = set_generic_password_options(b"1", marker_opts);
                Ok(KeychainTier::Legacy)
            }
        }
    }

    /// Which tier holds an identity key stored before tiers were recorded,
    /// worked out without an auth prompt: attribute and skip-authenticated
    /// queries never ask for Touch ID or the keychain password.
    pub fn probe_key_tier(service: &str, key_account: &str, marker_account: &str) -> Option<KeychainTier> {
        use security_framework::item::{ItemClass, ItemSearchOptions};

        let dp_marker = marker_exists(service, marker_account).unwrap_or(false);
        if dp_marker {
            // Readable without authentication → the item has no access control.
            // An item behind USER_PRESENCE is skipped instead of prompting.
            let mut q = ItemSearchOptions::new();
            q.class(ItemClass::generic_password())
                .service(service)
                .account(key_account)
                .ignore_legacy_keychains()
                .skip_authenticated_items(true)
                .load_data(true);
            return Some(match q.search() {
                Ok(found) if !found.is_empty() => {
                    for item in found {
                        if let security_framework::item::SearchResult::Data(mut bytes) = item {
                            zeroize::Zeroize::zeroize(&mut bytes);
                        }
                    }
                    KeychainTier::DataProtection
                }
                _ => KeychainTier::Biometric,
            });
        }
        // Legacy keychain: an attributes-only search reads no secret, so no prompt.
        let mut q = ItemSearchOptions::new();
        q.class(ItemClass::generic_password())
            .service(service)
            .account(key_account)
            .load_attributes(true);
        match q.search() {
            Ok(found) if !found.is_empty() => Some(KeychainTier::Legacy),
            _ => None,
        }
    }

    /// Read what `store_secret` stored. Unlike `read_key` this tells "nothing there" from
    /// "could not look": see `stored_secret`.
    pub fn read_secret(service: &str, account: &str) -> Result<Option<Vec<u8>>, StoreUnread> {
        let mut opts = PasswordOptions::new_generic_password(service, account);
        opts.use_protected_keychain();
        match generic_password(opts) {
            Ok(data) => Ok(Some(data)),
            // A build that cannot use this keychain has never put anything in it.
            Err(e) if is_not_found(&e) || e.code() == MISSING_ENTITLEMENT => Ok(None),
            Err(e) => Err(StoreUnread {
                why: format!("the keychain could not be read ({})", e.code()),
                no_store: false,
            }),
        }
    }

    /// Store an arbitrary secret WITHOUT biometric protection, so it can be read on every
    /// launch (NIP-46 reconnect) and every use (zap) with no Touch ID prompt. For low-value
    /// transport secrets only — never the identity key.
    pub fn store_secret(
        service: &str,
        account: &str,
        marker_account: &str,
        data: &[u8],
    ) -> Result<(), String> {
        // Avoid errSecDuplicateItem
        let _ = delete_items(service, account, marker_account);

        // Try 1: Data Protection keychain WITHOUT biometric
        {
            let mut opts = PasswordOptions::new_generic_password(service, account);
            opts.use_protected_keychain();
            if let Ok(()) = set_generic_password_options(data, opts) {
                let mut marker_opts =
                    PasswordOptions::new_generic_password(service, marker_account);
                marker_opts.use_protected_keychain();
                let _ = set_generic_password_options(b"1", marker_opts);
                return Ok(());
            }
        }

        // Try 2: Legacy keychain
        let opts = PasswordOptions::new_generic_password(service, account);
        set_generic_password_options(data, opts)
            .map_err(|e| format!("Failed to store secret in any keychain: {e}"))?;
        let marker_opts = PasswordOptions::new_generic_password(service, marker_account);
        let _ = set_generic_password_options(b"1", marker_opts);
        Ok(())
    }

    /// Delete key and marker from both the Data Protection and the legacy
    /// keychain: `store_key` and `store_secret` fall back to the legacy one and
    /// put the marker there too, so clearing only one keychain leaves items behind.
    pub fn delete_items(
        service: &str,
        key_account: &str,
        marker_account: &str,
    ) -> Result<(), String> {
        for account in [key_account, marker_account] {
            for data_protection in [true, false] {
                let mut opts = PasswordOptions::new_generic_password(service, account);
                if data_protection {
                    opts.use_protected_keychain();
                }
                let _ = delete_generic_password_options(opts);
            }
        }
        Ok(())
    }

    /// Whether either keychain still has an item for `account`, asked after a
    /// delete so that "removed" is only said when it is true. Attribute-only
    /// searches: no secret is read, so nothing prompts.
    pub fn key_item_exists(service: &str, account: &str) -> Result<bool, String> {
        use security_framework::item::{ItemClass, ItemSearchOptions, Limit};

        for data_protection in [true, false] {
            let mut q = ItemSearchOptions::new();
            q.class(ItemClass::generic_password())
                .service(service)
                .account(account)
                .load_attributes(true)
                .limit(Limit::All);
            if data_protection {
                q.ignore_legacy_keychains();
            }
            match q.search() {
                Ok(found) if !found.is_empty() => return Ok(true),
                Ok(_) => {}
                Err(e) if is_not_found(&e) => {}
                // A Data Protection keychain this build cannot use never took
                // the key either.
                Err(e) if data_protection && e.code() == MISSING_ENTITLEMENT => {}
                Err(e) => return Err(format!("keychain search failed ({})", e.code())),
            }
        }
        Ok(false)
    }

    /// Read key from the legacy keychain (old keyring crate storage).
    /// Does NOT set use_protected_keychain so it searches the legacy keychain.
    /// On unsigned dev builds this may trigger one macOS password dialog.
    /// Returns None (not an error) on any failure so the caller can proceed.
    pub fn read_legacy_key(service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
        let opts = PasswordOptions::new_generic_password(service, account);
        match generic_password(opts) {
            Ok(data) => Ok(Some(data)),
            Err(e) if is_not_found(&e) => Ok(None),
            Err(e) => {
                // User denied, legacy keychain unavailable, etc. — don't block startup.
                log::warn!("Legacy keychain read failed ({}): {e}", e.code());
                Ok(None)
            }
        }
    }

    /// Delete key from the legacy keychain.
    pub fn delete_legacy_key(service: &str, account: &str) -> Result<(), String> {
        let opts = PasswordOptions::new_generic_password(service, account);
        let _ = delete_generic_password_options(opts);
        Ok(())
    }
}

// ─── Non-macOS: keyring fallback ─────────────────────────────────────────

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::{KeychainTier, StoreUnread};
    use keyring::Entry;

    pub fn marker_exists(service: &str, account: &str) -> Result<bool, String> {
        let entry = Entry::new(service, account).map_err(|e| e.to_string())?;
        match entry.get_password() {
            Ok(_) => Ok(true),
            Err(keyring::Error::NoEntry) => Ok(false),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn read_key(service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
        let entry = Entry::new(service, account).map_err(|e| e.to_string())?;
        match entry.get_password() {
            Ok(pw) => Ok(Some(pw.into_bytes())),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    /// Windows Credential Manager / Linux Secret Service: one tier.
    pub fn store_key(
        service: &str,
        key_account: &str,
        marker_account: &str,
        key_data: &[u8],
    ) -> Result<KeychainTier, String> {
        let pw = zeroize::Zeroizing::new(String::from_utf8(key_data.to_vec()).map_err(|e| e.to_string())?);
        let entry = Entry::new(service, key_account).map_err(|e| e.to_string())?;
        entry.set_password(&pw).map_err(|e| e.to_string())?;

        let marker = Entry::new(service, marker_account).map_err(|e| e.to_string())?;
        marker.set_password("1").map_err(|e| e.to_string())?;

        Ok(KeychainTier::OsStore)
    }

    /// There is no legacy keychain here (`read_legacy_key` finds nothing), so
    /// this is never reached; it stores like `store_key` if it ever is.
    pub fn promote_legacy_key(
        service: &str,
        key_account: &str,
        marker_account: &str,
        key_data: &[u8],
    ) -> Result<KeychainTier, String> {
        store_key(service, key_account, marker_account, key_data)
    }

    /// A key stored before tiers were recorded: the marker says it's in the OS store.
    pub fn probe_key_tier(service: &str, _key_account: &str, marker_account: &str) -> Option<KeychainTier> {
        matches!(marker_exists(service, marker_account), Ok(true)).then_some(KeychainTier::OsStore)
    }

    /// Read what `store_secret` stored: `None` when nothing is there, an error when the
    /// store could not say. See `stored_secret`.
    pub fn read_secret(service: &str, account: &str) -> Result<Option<Vec<u8>>, StoreUnread> {
        match secret_entry(service, account).and_then(|entry| entry.get_password()) {
            Ok(pw) => Ok(Some(pw.into_bytes())),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(StoreUnread {
                // A Linux computer without a Secret Service. (A locked one is another error.)
                no_store: cfg!(target_os = "linux") && matches!(e, keyring::Error::PlatformFailure(_)),
                why: e.to_string(),
            }),
        }
    }

    #[cfg(not(target_os = "linux"))]
    fn secret_entry(service: &str, account: &str) -> keyring::Result<Entry> {
        Entry::new(service, account)
    }

    /// Looked for in every keyring. What `Entry::new` makes goes on to the default one when it
    /// finds nothing, and says "no access" on a computer that has no default keyring yet.
    #[cfg(target_os = "linux")]
    fn secret_entry(service: &str, account: &str) -> keyring::Result<Entry> {
        let credential = keyring::secret_service::SsCredential::new_with_no_target(service, account)?;
        Ok(Entry::new_with_credential(Box::new(credential)))
    }

    pub fn store_secret(
        service: &str,
        account: &str,
        marker_account: &str,
        data: &[u8],
    ) -> Result<(), String> {
        // keyring storage is already non-biometric
        store_key(service, account, marker_account, data).map(|_| ())
    }

    pub fn delete_items(
        service: &str,
        key_account: &str,
        marker_account: &str,
    ) -> Result<(), String> {
        if let Ok(entry) = Entry::new(service, key_account) {
            let _ = entry.delete_credential();
        }
        if let Ok(marker) = Entry::new(service, marker_account) {
            let _ = marker.delete_credential();
        }
        Ok(())
    }

    /// Whether the store still has an item for `account`, asked after a
    /// delete. An error means the store could not be reached, so it cannot say.
    pub fn key_item_exists(service: &str, account: &str) -> Result<bool, String> {
        let entry = Entry::new(service, account).map_err(|e| e.to_string())?;
        match entry.get_password() {
            Ok(pw) => {
                drop(zeroize::Zeroizing::new(pw));
                Ok(true)
            }
            Err(keyring::Error::NoEntry) => Ok(false),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn read_legacy_key(_service: &str, _account: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(None) // No migration needed on non-macOS
    }

    pub fn delete_legacy_key(_service: &str, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

// ─── Account list persistence ───────────────────────────────────────────

/// `<platform app-data root>/app.thewired.desktop` — home of the account list,
/// fallback key files, transport-secret fallbacks, backup-ack markers and tier
/// records.
fn app_data_dir() -> Option<PathBuf> {
    resolve_app_data_dir(std::env::consts::OS, |name| {
        std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from)
    })
}

/// `app_data_dir` for a given platform and environment.
///
/// `HOME` decides wherever it is set, as it always has. A Windows app started
/// from the Start menu has no `HOME`, and used to get no data dir at all: no
/// key file, no backup marker, no tier record, and nowhere for a key the
/// credential store refused. There it is the per-user local app data folder
/// (not the roaming one: a roaming profile would copy a key file to a server).
fn resolve_app_data_dir(os: &str, env: impl Fn(&str) -> Option<PathBuf>) -> Option<PathBuf> {
    let root = match (env("HOME"), os) {
        (Some(home), "macos") => home.join("Library/Application Support"),
        (Some(home), "linux") => home.join(".local/share"),
        (Some(home), "windows") => home.join("AppData/Roaming"),
        (Some(home), _) => home,
        (None, "windows") => match env("LOCALAPPDATA") {
            Some(local) => local,
            None => env("USERPROFILE")?.join("AppData").join("Local"),
        },
        (None, _) => return None,
    };
    Some(root.join(SERVICE_NAME))
}

fn account_list_path_in(dir: &Path) -> PathBuf {
    dir.join(format!("account_list{}.json", instance_suffix()))
}

/// The account list as the file under `dir` has it; `None` when there is no
/// readable list file.
fn read_account_list_file_in(dir: &Path) -> Option<Vec<String>> {
    let json = std::fs::read_to_string(account_list_path_in(dir)).ok()?;
    serde_json::from_str::<Vec<String>>(&json).ok()
}

fn write_account_list_file_in(dir: &Path, list: &[String]) -> std::io::Result<()> {
    let json = serde_json::to_string(list).unwrap_or_else(|_| "[]".to_string());
    write_private(&account_list_path_in(dir), json.as_bytes())
}

fn load_account_list() -> Vec<String> {
    // Try keychain first
    let acct = get_account_list_account();
    if let Ok(Some(data)) = platform::read_key(SERVICE_NAME, &acct) {
        if let Ok(json) = String::from_utf8(data) {
            if let Ok(list) = serde_json::from_str::<Vec<String>>(&json) {
                return list;
            }
        }
    }
    // Fallback file
    app_data_dir().and_then(|dir| read_account_list_file_in(&dir)).unwrap_or_default()
}

fn save_account_list(list: &[String]) {
    let json = serde_json::to_string(list).unwrap_or_else(|_| "[]".to_string());

    // Save to keychain (best-effort, no biometric)
    let acct = get_account_list_account();
    let marker = format!("{}_marker", acct);
    let _ = platform::store_key(SERVICE_NAME, &acct, &marker, json.as_bytes());

    // Always save fallback file
    if let Some(dir) = app_data_dir() {
        if let Err(e) = write_account_list_file_in(&dir, list) {
            log::warn!("Failed to write the account list file: {e}");
        }
    }
}

/// The account list for a screen that only shows it (the login screen's "keys
/// on this computer"): from the file where there is one, since the keychain
/// copy can sit behind an auth prompt on macOS.
fn load_account_list_quietly() -> Vec<String> {
    app_data_dir()
        .and_then(|dir| read_account_list_file_in(&dir))
        .unwrap_or_else(load_account_list)
}

/// Pubkeys with a key file in `dir`, for the instance `suffix` names.
fn pubkeys_with_key_files_in(dir: &Path, suffix: &str) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let tail = format!("{suffix}.key");
    let mut found: Vec<String> = entries
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter_map(|name| {
            let pubkey = name.strip_prefix("nostr_pk_")?.strip_suffix(&tail)?;
            let is_pubkey = pubkey.len() == 64 && pubkey.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
            is_pubkey.then(|| pubkey.to_string())
        })
        .collect();
    found.sort();
    found
}

/// Every account the keystore can offer: the saved list, then any key file
/// the list does not name. The list is one small file and one keychain item;
/// losing it must not hide a key that is still on the disk.
fn known_accounts(listed: Vec<String>, on_disk: Vec<String>) -> Vec<String> {
    let mut all = listed;
    for pubkey in on_disk {
        if !all.contains(&pubkey) {
            all.push(pubkey);
        }
    }
    all
}

/// What the login screen and Add Account are offered, from `dir`: the list
/// file (the keychain's copy, `keychain_list`, only when there is no file),
/// then any key file the list does not name.
fn accounts_offered_in(dir: &Path, keychain_list: impl FnOnce() -> Vec<String>) -> Vec<String> {
    let listed = read_account_list_file_in(dir).unwrap_or_else(keychain_list);
    known_accounts(listed, pubkeys_with_key_files_in(dir, &instance_suffix()))
}

fn add_to_account_list(pubkey: &str) {
    let mut list = load_account_list();
    if !list.contains(&pubkey.to_string()) {
        list.push(pubkey.to_string());
        save_account_list(&list);
    }
}

fn remove_from_account_list(pubkey: &str) {
    let mut list = load_account_list();
    list.retain(|p| p != pubkey);
    save_account_list(&list);
}

// ─── Core logic ──────────────────────────────────────────────────────────

fn parse_hex_secret_key(hex_str: &str) -> Result<SecretKey, String> {
    let bytes = Zeroizing::new(hex::decode(hex_str.trim()).map_err(|e| format!("Invalid hex: {e}"))?);
    secret_key_from_bytes(&bytes)
}

fn secret_key_from_bytes(bytes: &[u8]) -> Result<SecretKey, String> {
    let bytes = Zeroizing::new(
        <[u8; 32]>::try_from(bytes).map_err(|_| "Invalid secret key: expected 32 bytes".to_string())?,
    );
    SecretKey::from_secret_bytes(*bytes).map_err(|e| format!("Invalid secret key: {e}"))
}

/// Verify the serialized NIP-01 event's pubkey (array index 1) matches `expected`.
fn assert_event_pubkey(serialized_event: &str, expected: &str) -> Result<(), String> {
    let v: serde_json::Value = serde_json::from_str(serialized_event)
        .map_err(|_| "malformed serialized event".to_string())?;
    let pk = v
        .get(1)
        .and_then(|p| p.as_str())
        .ok_or_else(|| "malformed serialized event".to_string())?;
    if pk.eq_ignore_ascii_case(expected) {
        Ok(())
    } else {
        Err(format!(
            "event pubkey {}… does not match the active signing key {}… (account switched mid-sign — retry)",
            &pk[..8.min(pk.len())],
            &expected[..8.min(expected.len())],
        ))
    }
}

fn compute_pubkey(sk: &SecretKey) -> String {
    let (xonly, _) = sk.x_only_public_key();
    hex::encode(xonly.to_byte_array())
}

fn invalidate_cache() {
    let mut cache = get_cache();
    if let Some(map) = cache.as_mut() {
        for (_, sk) in map.iter_mut() {
            sk.non_secure_erase();
        }
    }
    *cache = None;
}

/// File-based fallback path for a specific account's secret key.
fn fallback_key_path_in(dir: &Path, pubkey: &str) -> PathBuf {
    dir.join(format!("{}.key", get_key_account_for(pubkey)))
}

fn fallback_key_path_for(pubkey: &str) -> Option<PathBuf> {
    Some(fallback_key_path_in(&app_data_dir()?, pubkey))
}

/// Marker file recording that the user confirmed they hold a backup of this
/// key (onboarding checkbox, Settings "I've saved my key", or an import — which
/// proves possession). Drives the Settings backup reminder, and is one of the
/// three conditions for removing the plaintext file (see `fallback_policy`).
fn backup_ack_path_in(dir: &Path, pubkey: &str) -> PathBuf {
    dir.join(format!("nostr_backup_ack_{}{}", pubkey, instance_suffix()))
}

fn backup_ack_path_for(pubkey: &str) -> Option<PathBuf> {
    Some(backup_ack_path_in(&app_data_dir()?, pubkey))
}

fn is_backed_up(pubkey: &str) -> bool {
    backup_ack_path_for(pubkey).map(|p| p.exists()).unwrap_or(false)
}

fn write_backup_ack(pubkey: &str) {
    if let Some(path) = backup_ack_path_for(pubkey) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Err(e) = std::fs::write(&path, b"") {
            log::warn!("Failed to write backup-ack marker: {e}");
        }
    }
}

fn delete_backup_ack(pubkey: &str) {
    if let Some(path) = backup_ack_path_for(pubkey) {
        let _ = std::fs::remove_file(path);
    }
}

/// Legacy fallback path (single-key era)
fn legacy_fallback_key_path_in(dir: &Path) -> PathBuf {
    dir.join(format!("{}.key", get_legacy_key_account()))
}

fn legacy_fallback_key_path() -> Option<PathBuf> {
    Some(legacy_fallback_key_path_in(&app_data_dir()?))
}

fn read_fallback_key_for(pubkey: &str) -> Option<SecretKey> {
    let path = fallback_key_path_for(pubkey)?;
    let hex_str = std::fs::read_to_string(&path).ok()?;
    let hex_str = hex_str.trim();
    if hex_str.len() != 64 {
        return None;
    }
    parse_hex_secret_key(hex_str).ok()
}

fn read_legacy_fallback_key() -> Option<SecretKey> {
    let path = legacy_fallback_key_path()?;
    let hex_str = std::fs::read_to_string(&path).ok()?;
    let hex_str = hex_str.trim();
    if hex_str.len() != 64 {
        return None;
    }
    parse_hex_secret_key(hex_str).ok()
}

/// Restrict a plaintext key or secret file (and its parent dir) to owner-only
/// on Unix. Unsigned/dev builds always keep the identity-key file; signed builds
/// keep it until a backup is confirmed and the keychain copy reads back (see
/// `fallback_policy`), and transport secrets get one only when the keychain
/// can't round-trip them (`keystore_set_secret`). When such a file must exist
/// it should at least not be group/other-readable. Owner-only does not stop
/// other programs running as the same user, nor backups. No-op on Windows
/// (ACLs differ).
fn harden_perms(path: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Some(parent) = path.parent() {
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

/// The temp file a private write goes through, next to its target.
fn private_tmp_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(".tmp");
    path.with_file_name(name)
}

/// Remove a private file and the temp file a failed write may have left
/// beside it: a deleted key must not survive in a `.tmp`.
fn remove_private_file(path: &Path) {
    let _ = std::fs::remove_file(path);
    let _ = std::fs::remove_file(private_tmp_path(path));
}

/// One private write at a time: each target has a single temp file.
static PRIVATE_WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Write a secret file that is owner-only from the moment it exists, without
/// ever leaving its target half-written. The target may be the only copy of an
/// identity key, so the new content goes to a temp file beside it (created
/// with mode 0600 on Unix, no umask window), is flushed to disk, and is then
/// renamed over the target: a full disk or a crash leaves the old file whole.
/// A target that already holds exactly `contents` is not written at all.
fn write_private(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let _one_at_a_time = PRIVATE_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if std::fs::read(path).map(Zeroizing::new).is_ok_and(|existing| existing.as_slice() == contents) {
        harden_perms(path);
        return Ok(());
    }

    let tmp = private_tmp_path(path);
    let write_tmp = || -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(contents)?;
        f.sync_all()
    };
    if let Err(e) = write_tmp().and_then(|()| std::fs::rename(&tmp, path)) {
        // Whatever is at the temp path is ours to clear, unless something else
        // put a directory there (then it stays, and so does the error).
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    // Make the rename itself durable (Unix: the directory entry is data too).
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        if let Ok(dir) = std::fs::File::open(parent) {
            let _ = dir.sync_all();
        }
    }
    harden_perms(path);
    Ok(())
}

/// One-time-per-launch sweep: tighten every `*.key` / `*.secret` file in the
/// app data dir (and the dir itself) to owner-only. Files written before
/// `harden_perms` existed were left at the umask default (0644). Permissions
/// only — never touches contents, never deletes.
pub(crate) fn harden_existing_files(dir: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        for entry in entries.flatten() {
            let path = entry.path();
            let is_secret = matches!(
                path.extension().and_then(|e| e.to_str()),
                Some("key") | Some("secret")
            );
            if is_secret && path.is_file() {
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
}

pub(crate) fn harden_on_startup() {
    if let Some(dir) = app_data_dir() {
        harden_existing_files(&dir);
    }
}

/// Per-account record of the keychain tier the identity key landed in. Not a
/// secret (it holds a word like `biometric`), so it is a plain file next to the
/// account list rather than a keychain item that could prompt to be read.
fn key_tier_path_in(dir: &Path, pubkey: &str) -> PathBuf {
    dir.join(format!("nostr_key_tier_{}{}", pubkey, instance_suffix()))
}

fn record_key_tier_in(dir: &Path, pubkey: &str, tier: KeychainTier) {
    let path = key_tier_path_in(dir, pubkey);
    let _ = std::fs::create_dir_all(dir);
    if let Err(e) = std::fs::write(&path, tier.as_str()) {
        log::warn!("Failed to record keychain tier: {e}");
    }
}

fn read_key_tier_in(dir: &Path, pubkey: &str) -> Option<KeychainTier> {
    KeychainTier::parse(&std::fs::read_to_string(key_tier_path_in(dir, pubkey)).ok()?)
}

/// A key the keychain just gave back is not "file only". A record that says
/// so is from a launch where the store could not be written (it was locked or
/// not running), and Settings would go on saying the key is only in a file.
/// Where the platform has one tier it is recorded; on macOS a read does not
/// say which tier answered, so the record is removed rather than guessed.
fn correct_stale_tier_in(dir: &Path, pubkey: &str, only_tier: Option<KeychainTier>) {
    if read_key_tier_in(dir, pubkey) != Some(KeychainTier::FileOnly) {
        return;
    }
    match only_tier {
        Some(tier) => record_key_tier_in(dir, pubkey, tier),
        None => {
            let _ = std::fs::remove_file(key_tier_path_in(dir, pubkey));
        }
    }
}

fn delete_key_tier(pubkey: &str) {
    if let Some(dir) = app_data_dir() {
        let _ = std::fs::remove_file(key_tier_path_in(&dir, pubkey));
    }
}

/// The recorded tier, or, for a key stored before tiers were recorded, the
/// tier the keychain reports without an auth prompt (then recorded).
fn key_tier_for(pubkey: &str) -> Option<KeychainTier> {
    let dir = app_data_dir()?;
    if let Some(tier) = read_key_tier_in(&dir, pubkey) {
        return Some(tier);
    }
    let tier = platform::probe_key_tier(SERVICE_NAME, &get_key_account_for(pubkey), &get_marker_account_for(pubkey))?;
    record_key_tier_in(&dir, pubkey, tier);
    Some(tier)
}

/// Make `policy` true on disk under `dir`: write the owner-only plaintext file,
/// or remove it. Returns whether the file now holds this key, which is read
/// from the file rather than taken from a write that reported success.
fn apply_fallback_policy_in(dir: &Path, pubkey: &str, hex_str: &str, policy: FallbackPolicy) -> bool {
    let path = fallback_key_path_in(dir, pubkey);
    match policy {
        FallbackPolicy::Keep(reason) => {
            if matches!(reason, FallbackReason::KeychainWriteFailed | FallbackReason::KeychainUnverified) {
                log::warn!(
                    "keeping a plaintext copy of identity key {} ({:?})",
                    &pubkey[..12.min(pubkey.len())],
                    reason
                );
            }
            if let Err(e) = write_private(&path, hex_str.as_bytes()) {
                log::error!("Failed to write fallback key file: {e}");
            }
            std::fs::read(&path)
                .map(Zeroizing::new)
                .is_ok_and(|read| read.as_slice() == hex_str.as_bytes())
        }
        FallbackPolicy::Drop => {
            if path.exists() {
                log::info!(
                    "keychain copy verified and backup confirmed: removing plaintext key file for {}",
                    &pubkey[..12.min(pubkey.len())]
                );
            }
            remove_private_file(&path);
            false
        }
    }
}

/// What persisting an identity key did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PersistOutcome {
    tier: KeychainTier,
    policy: FallbackPolicy,
    /// Some store provably holds the key: the file holds it, or the keychain
    /// copy read back identical. False means the key exists in memory only.
    durable: bool,
}

/// Store an identity key in the keychain, record the tier it landed in, and
/// settle its plaintext file under `dir`. `store` writes the keychain item and
/// returns its tier; `read_back` reads it again and is called at most once.
///
/// The read-back can prompt (Touch ID on macOS), so it runs only where its
/// answer matters: on a signed build for a key with a confirmed backup, where
/// a match lets the file go, and for a key whose file could not be written,
/// where the keychain copy is the only one and has to be known good.
fn persist_identity_key_in(
    dir: &Path,
    pubkey: &str,
    hex_str: &str,
    signed_release: bool,
    backed_up: bool,
    store: impl FnOnce() -> Result<KeychainTier, String>,
    read_back: impl FnOnce() -> Option<Zeroizing<Vec<u8>>>,
) -> PersistOutcome {
    let mut read_back = Some(read_back);
    let mut keychain_reads_back = || {
        read_back
            .take()
            .is_some_and(|read| read().is_some_and(|got| got.as_slice() == hex_str.as_bytes()))
    };
    let (tier, check) = match store() {
        Err(e) => {
            log::error!("Failed to persist identity key to the keychain: {e}");
            (KeychainTier::FileOnly, KeychainCheck::WriteFailed)
        }
        Ok(tier) => {
            if tier != KeychainTier::Biometric && tier != KeychainTier::OsStore {
                log::warn!("identity key stored without Touch ID (tier: {})", tier.as_str());
            }
            let check = if signed_release && backed_up && keychain_reads_back() {
                KeychainCheck::Verified
            } else {
                KeychainCheck::Unverified
            };
            (tier, check)
        }
    };
    // A write that failed says nothing about an item an earlier launch stored
    // (the store may be locked today, or not running). The record of that one
    // stays: "file only" is what lets a key be removed without the store
    // confirming it (`remove_account_key_in`), so it must not be written over
    // a record that the store took the key.
    let stored_before = check == KeychainCheck::WriteFailed
        && read_key_tier_in(dir, pubkey).is_some_and(|known| known != KeychainTier::FileOnly);
    if !stored_before {
        record_key_tier_in(dir, pubkey, tier);
    }
    let policy = fallback_policy(check, backed_up, signed_release);
    let in_file = apply_fallback_policy_in(dir, pubkey, hex_str, policy);
    let durable = in_file
        || match check {
            KeychainCheck::Verified => true,
            KeychainCheck::WriteFailed => false,
            // No file to vouch for it. If the keychain was already asked, it
            // said no (and is not asked twice); otherwise ask it now.
            KeychainCheck::Unverified => keychain_reads_back(),
        };
    PersistOutcome { tier, policy, durable }
}

/// Read an identity key back from the keychain: the Data Protection keychain
/// first, then the legacy one. Can prompt (Touch ID / keychain password).
fn read_back_identity_key(key_account: &str) -> Option<Zeroizing<Vec<u8>>> {
    if let Ok(Some(read)) = platform::read_key(SERVICE_NAME, key_account) {
        return Some(Zeroizing::new(read));
    }
    platform::read_legacy_key(SERVICE_NAME, key_account).ok().flatten().map(Zeroizing::new)
}

/// `persist_identity_key_in` against the real keychain and app data dir.
/// Returns whether some store provably holds the key (`PersistOutcome::durable`).
#[must_use = "a key that is not durable exists in memory only"]
fn persist_identity_key(pubkey: &str, hex_str: &str) -> bool {
    persist_identity_key_with(pubkey, hex_str, platform::store_key)
}

/// The keychain write `persist_identity_key_with` runs: service, key account,
/// marker account, key bytes.
type KeychainStore = fn(&str, &str, &str, &[u8]) -> Result<KeychainTier, String>;

/// `persist_identity_key` with the keychain write chosen by the caller:
/// `platform::store_key` for a key that has another copy while it is written,
/// `platform::promote_legacy_key` for one read from the legacy keychain.
#[must_use = "a key that is not durable exists in memory only"]
fn persist_identity_key_with(pubkey: &str, hex_str: &str, write: KeychainStore) -> bool {
    let key_account = get_key_account_for(pubkey);
    let marker_account = get_marker_account_for(pubkey);
    let store = || write(SERVICE_NAME, &key_account, &marker_account, hex_str.as_bytes());
    let Some(dir) = app_data_dir() else {
        // Nowhere for a file or a tier record: the keychain is the only store,
        // so the key counts as stored only once it reads back.
        log::error!("no app data dir: identity key stored in the keychain only");
        return match store() {
            Ok(_) => read_back_identity_key(&key_account).is_some_and(|read| read.as_slice() == hex_str.as_bytes()),
            Err(e) => {
                log::error!("Failed to persist identity key to the keychain: {e}");
                false
            }
        };
    };
    persist_identity_key_in(
        &dir,
        pubkey,
        hex_str,
        SIGNED_RELEASE_BUILD,
        is_backed_up(pubkey),
        store,
        || read_back_identity_key(&key_account),
    )
    .durable
}

/// Apply `fallback_policy` to a key that was just read from the keychain (a
/// successful read that derives to the account IS the verification).
fn settle_fallback(pubkey: &str, hex_str: &str, check: KeychainCheck) {
    if let Some(dir) = app_data_dir() {
        let only_tier = (!cfg!(target_os = "macos")).then_some(KeychainTier::OsStore);
        correct_stale_tier_in(&dir, pubkey, only_tier);
        let policy = fallback_policy(check, is_backed_up(pubkey), SIGNED_RELEASE_BUILD);
        apply_fallback_policy_in(&dir, pubkey, hex_str, policy);
    }
}

/// A backup was just confirmed for `pubkey`: on a signed build that was the
/// last thing its plaintext file was waiting for, so the keychain copy is read
/// back now (this can prompt) and the file goes if it matches. Nothing is read
/// where the answer could change nothing: an unsigned build keeps the file
/// regardless, and so does a key whose marker did not reach the disk.
fn settle_after_backup_in(
    dir: &Path,
    pubkey: &str,
    hex_str: &str,
    signed_release: bool,
    read_back: impl FnOnce() -> Option<Zeroizing<Vec<u8>>>,
) {
    if !signed_release || !backup_ack_path_in(dir, pubkey).exists() {
        return;
    }
    let check = if read_back().is_some_and(|read| read.as_slice() == hex_str.as_bytes()) {
        KeychainCheck::Verified
    } else {
        KeychainCheck::Unverified
    };
    apply_fallback_policy_in(dir, pubkey, hex_str, fallback_policy(check, true, signed_release));
}

/// Move a key from the single-key-era stores to the per-account ones.
/// `read_legacy` finds it, `persist` stores it under the new naming and says
/// whether that copy is durable, `remove_legacy` deletes the old copies. They
/// go only once the new copy is durable: until then they may be the only ones.
fn migrate_legacy_key_with(
    read_legacy: impl FnOnce() -> Option<Zeroizing<String>>,
    persist: impl FnOnce(&str, &str) -> bool,
    remove_legacy: impl FnOnce(),
) -> Option<(String, SecretKey)> {
    let hex_str = read_legacy()?;
    let sk = parse_hex_secret_key(&hex_str).ok()?;
    let pubkey = compute_pubkey(&sk);
    if persist(&pubkey, &hex_str) {
        remove_legacy();
    } else {
        log::error!(
            "legacy key for {} left where it is: its new copy could not be confirmed",
            &pubkey[..12]
        );
    }
    Some((pubkey, sk))
}

fn delete_fallback_key_for(pubkey: &str) {
    if let Some(path) = fallback_key_path_for(pubkey) {
        remove_private_file(&path);
    }
}

fn delete_legacy_fallback_key() {
    if let Some(path) = legacy_fallback_key_path() {
        let _ = std::fs::remove_file(path);
    }
}

/// File-based fallback path for a generic secret (mirrors the per-account key fallback files).
fn secret_fallback_path(key: &str) -> Option<PathBuf> {
    Some(secret_fallback_path_in(&app_data_dir()?, key))
}

/// Whether the file has the value now.
fn write_secret_fallback(key: &str, value: &str) -> bool {
    let Some(path) = secret_fallback_path(key) else { return false };
    write_private(&path, value.as_bytes())
        .inspect_err(|e| log::warn!("Failed to write secret fallback file: {e}"))
        .is_ok()
}

fn read_secret_fallback(key: &str) -> Option<String> {
    let path = secret_fallback_path(key)?;
    let s = std::fs::read_to_string(&path).ok()?;
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn delete_secret_fallback(key: &str) {
    if let Some(path) = secret_fallback_path(key) {
        let _ = std::fs::remove_file(path);
    }
}

/// The empty file that says: the OS store has this secret. Only for a store that may not be
/// running the next time (`SecretStore::may_stop`).
fn secret_note_path(key: &str) -> Option<PathBuf> {
    Some(app_data_dir()?.join(format!("{}.in_store", get_secret_account_for(key))))
}

/// Migrate a single-key legacy store to the multi-account scheme.
/// Returns the migrated pubkey if migration occurred.
fn migrate_legacy_key() -> Option<String> {
    let legacy_account = get_legacy_key_account();
    let legacy_marker = get_legacy_marker_account();

    let (pubkey, sk) = migrate_legacy_key_with(
        // The legacy keychain locations, then the legacy file.
        || {
            if let Ok(Some(data)) = platform::read_key(SERVICE_NAME, &legacy_account) {
                String::from_utf8(data).ok().map(Zeroizing::new)
            } else if let Ok(Some(data)) = platform::read_legacy_key(SERVICE_NAME, &legacy_account) {
                String::from_utf8(data).ok().map(Zeroizing::new)
            } else {
                read_legacy_fallback_key().map(|sk| Zeroizing::new(hex::encode(sk.to_secret_bytes())))
            }
        },
        // Per-account naming; the new file stays until a backup is confirmed
        // and the new item reads back on a signed build.
        persist_identity_key,
        || {
            let _ = platform::delete_items(SERVICE_NAME, &legacy_account, &legacy_marker);
            let _ = platform::delete_legacy_key(SERVICE_NAME, &legacy_account);
            delete_legacy_fallback_key();
        },
    )?;

    add_to_account_list(&pubkey);
    {
        let mut cache = get_cache();
        let map = cache.get_or_insert_with(HashMap::new);
        map.insert(pubkey.clone(), sk);
    }
    {
        let mut active = get_active();
        *active = Some(pubkey.clone());
    }

    log::info!("Migrated legacy key to multi-account storage for {}", &pubkey[..12]);
    Some(pubkey)
}

/// Where a stored identity key was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeySource {
    /// The Data Protection keychain on macOS; the OS credential store elsewhere.
    Keychain,
    /// The older macOS login keychain.
    LegacyKeychain,
    /// The plaintext key file.
    File,
}

/// One place an identity key may be stored, read only when its turn comes.
/// `Ok(None)`: nothing there. `Err`: stop looking (a dismissed keychain prompt;
/// see `os_store_read_for_lookup` for a store that could not be reached).
type KeyRead<'a> = Box<dyn FnOnce() -> Result<Option<Zeroizing<Vec<u8>>>, String> + 'a>;

/// The stored key for `pubkey`: the first source whose content is a key that
/// derives to that account, with the source it came from and its hex form.
///
/// A source holding anything else (another account's key, a damaged item) is
/// skipped, whichever source it is. Its content is never cached or written
/// anywhere, so a stale or planted item cannot replace the account's key in
/// the keychain or cost a signed build its key file.
fn first_key_for_account<'a>(
    pubkey: &str,
    sources: impl IntoIterator<Item = (KeySource, KeyRead<'a>)>,
) -> Result<Option<(KeySource, SecretKey, Zeroizing<String>)>, String> {
    let short = &pubkey[..12.min(pubkey.len())];
    for (source, read) in sources {
        let Some(bytes) = read()? else { continue };
        let Ok(text) = std::str::from_utf8(&bytes) else {
            log::error!("{source:?} item for {short} is not a key; ignoring it");
            continue;
        };
        let hex_str = Zeroizing::new(text.trim().to_string());
        match parse_hex_secret_key(&hex_str) {
            Ok(sk) if compute_pubkey(&sk) == pubkey => return Ok(Some((source, sk, hex_str))),
            Ok(_) => log::error!("{source:?} item for {short} holds a different key; ignoring it"),
            Err(_) => log::error!("{source:?} item for {short} is not a key; ignoring it"),
        }
    }
    Ok(None)
}

/// What a failed read of the OS store means while looking for a key.
///
/// On macOS the only failure `platform::read_key` reports is a dismissed
/// prompt, and the lookup stops there rather than go around it. Elsewhere a
/// failure means the store itself could not be reached (no Secret Service
/// running, a locked collection, a Credential Manager error). That must not
/// hide a key file sitting on the disk, so there the lookup goes on.
fn os_store_read_for_lookup(
    read: Result<Option<Vec<u8>>, String>,
    failure_stops_lookup: bool,
) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
    match read {
        Ok(found) => Ok(found.map(Zeroizing::new)),
        Err(e) if failure_stops_lookup => Err(e),
        Err(e) => {
            log::warn!("the OS credential store could not be read ({e}); looking for the key elsewhere");
            Ok(None)
        }
    }
}

/// What to say when no store gave up a key for `pubkey`. If the OS store
/// could not be read at all, the key may well still be in it, and "no key
/// found" would send the person off to import or generate another one.
fn no_key_error(pubkey: &str, store_error: Option<&str>) -> String {
    let short = &pubkey[..12.min(pubkey.len())];
    match store_error {
        Some(e) => format!(
            "Couldn't read the system keychain ({e}), and there is no key file for account {short}. \
             The key may still be in the keychain: unlock it or start its service, then try again."
        ),
        None => format!("No key found for account {short}"),
    }
}

/// Load a specific account's secret key from keychain/fallback.
/// Does NOT generate a new key.
fn load_account_key(pubkey: &str) -> Result<SecretKey, String> {
    // Check cache first
    {
        let cache = get_cache();
        if let Some(map) = cache.as_ref() {
            if let Some(sk) = map.get(pubkey) {
                return Ok(*sk);
            }
        }
    }

    let key_account = get_key_account_for(pubkey);
    // Kept for the message if nothing else has the key either.
    let store_error = std::cell::RefCell::new(None::<String>);

    let found = first_key_for_account(
        pubkey,
        [
            (
                KeySource::Keychain,
                Box::new(|| {
                    let read = platform::read_key(SERVICE_NAME, &key_account);
                    if let Err(e) = &read {
                        *store_error.borrow_mut() = Some(e.clone());
                    }
                    os_store_read_for_lookup(read, cfg!(target_os = "macos"))
                }) as KeyRead,
            ),
            (
                KeySource::LegacyKeychain,
                Box::new(|| Ok(platform::read_legacy_key(SERVICE_NAME, &key_account)?.map(Zeroizing::new))),
            ),
            (
                KeySource::File,
                Box::new(|| {
                    Ok(read_fallback_key_for(pubkey)
                        .map(|sk| Zeroizing::new(hex::encode(sk.to_secret_bytes()).into_bytes())))
                }),
            ),
        ],
    )?;
    let Some((source, sk, hex_str)) = found else {
        return Err(no_key_error(pubkey, store_error.borrow().as_deref()));
    };

    {
        let mut cache = get_cache();
        let map = cache.get_or_insert_with(HashMap::new);
        map.insert(pubkey.to_string(), sk);
    }
    // Each of these loads found a stored copy, which stays where it is: a
    // second copy that can't be made is logged, not a reason to fail the load.
    match source {
        // A successful read of a key that derives to this account IS the
        // verification: on a signed build its plaintext file can go, once a
        // backup is confirmed. Until then the file is kept, or put back.
        KeySource::Keychain => settle_fallback(pubkey, &hex_str, KeychainCheck::Verified),
        // Move it up to the Data Protection keychain where there is one. The
        // legacy item goes only once the new one exists, and the file follows
        // `fallback_policy`.
        KeySource::LegacyKeychain => {
            let _ = persist_identity_key_with(pubkey, &hex_str, platform::promote_legacy_key);
        }
        // Re-store in the keychain. The file it came from is not rewritten
        // (`write_private` leaves identical content alone) and goes only under
        // `fallback_policy`.
        KeySource::File => {
            let _ = persist_identity_key(pubkey, &hex_str);
        }
    }
    Ok(sk)
}

/// Get the active account's secret key (migrating legacy storage or falling
/// back to the first listed account). NEVER generates: minting an identity as a
/// side effect of a read produced orphan keys on disk. Use `keystore_generate_key`.
fn get_active_secret_key() -> Result<SecretKey, String> {
    // If we have an active pubkey, load that specific key
    {
        let active = get_active();
        if let Some(ref pk) = *active {
            return load_account_key(pk);
        }
    }

    // No active pubkey — try migration from legacy single-key
    if let Some(pubkey) = migrate_legacy_key() {
        return load_account_key(&pubkey);
    }

    // Check if any accounts exist in the list
    let accounts = load_account_list();
    if let Some(first) = accounts.first() {
        let mut active = get_active();
        *active = Some(first.clone());
        return load_account_key(first);
    }

    Err("No key found".to_string())
}

// ─── Tauri commands ──────────────────────────────────────────────────────

/// Get the public key of the active stored private key. Errors when no key
/// exists — it never generates one (see `keystore_generate_key`).
#[tauri::command]
pub fn keystore_get_public_key() -> Result<String, String> {
    let sk = get_active_secret_key()?;
    Ok(compute_pubkey(&sk))
}

/// Shown when a new or imported key could not be stored anywhere.
const KEY_NOT_SAVED: &str = "Couldn't save the key on this computer: the system keychain didn't take it, and the key file couldn't be written either. Check that the disk isn't full and the keychain is unlocked, then try again.";

/// Generate a brand-new keypair, store it, add to account list, set as active.
/// Unlike keystore_get_public_key, this ALWAYS creates a new key. Fails,
/// leaving no account behind, when the key could not be stored.
#[tauri::command]
pub fn keystore_generate_key() -> Result<String, String> {
    // Straight from the OS RNG; retry in the ~2^-128 case the bytes aren't a valid scalar.
    let sk = loop {
        let mut bytes = Zeroizing::new([0u8; 32]);
        rand::rngs::SysRng
            .try_fill_bytes(&mut *bytes)
            .map_err(|e| format!("OS RNG failed: {e}"))?;
        if let Ok(sk) = SecretKey::from_secret_bytes(*bytes) {
            break sk;
        }
    };
    let hex_str = Zeroizing::new(hex::encode(sk.to_secret_bytes()));
    let pubkey = compute_pubkey(&sk);

    // Store it before it becomes an account. Nobody holds a backup of a new
    // key, so its plaintext file is written and stays until one is confirmed
    // (`fallback_policy`); Settings → Security says so (`keystore_backup_status`).
    delete_backup_ack(&pubkey);
    if !persist_identity_key(&pubkey, &hex_str) {
        // Neither the keychain nor the file holds it. Used anyway, it would
        // work until the app closes and then be gone with everything made
        // under it. Nothing has used it yet, so it is dropped.
        let _ = platform::delete_items(SERVICE_NAME, &get_key_account_for(&pubkey), &get_marker_account_for(&pubkey));
        let _ = platform::delete_legacy_key(SERVICE_NAME, &get_key_account_for(&pubkey));
        delete_fallback_key_for(&pubkey);
        delete_key_tier(&pubkey);
        return Err(format!("{KEY_NOT_SAVED} No account was created."));
    }

    {
        let mut cache = get_cache();
        let map = cache.get_or_insert_with(HashMap::new);
        map.insert(pubkey.clone(), sk);
    }
    {
        let mut active = get_active();
        *active = Some(pubkey.clone());
    }
    add_to_account_list(&pubkey);

    Ok(pubkey)
}

/// Drop the in-memory copy of `pubkey`'s key (every key when `None`), and the
/// active account if it is one of them. The stored copies are not touched.
///
/// A logout leaves the key in the keystore unless the person chose to remove
/// it too, so this is what makes a logout that keeps it mean something: the
/// next sign-in has to read the keystore again, which on
/// the Touch ID tier asks for Touch ID. A key left in the cache would sign
/// that account back in with one click, for as long as the app keeps running.
fn forget_cached_keys(
    cache: &mut Option<HashMap<String, SecretKey>>,
    active: &mut Option<String>,
    pubkey: Option<&str>,
) {
    match pubkey {
        Some(pubkey) => {
            if let Some(mut sk) = cache.as_mut().and_then(|map| map.remove(pubkey)) {
                sk.non_secure_erase();
            }
            if active.as_deref() == Some(pubkey) {
                *active = None;
            }
        }
        None => {
            for sk in cache.iter_mut().flat_map(|map| map.values_mut()) {
                sk.non_secure_erase();
            }
            *cache = None;
            *active = None;
        }
    }
}

/// Log an account out of the keystore: with `pubkey`, that account; without,
/// every account (a full logout). Keys stay stored; only their in-memory
/// copies and the active account go (see `forget_cached_keys`).
#[tauri::command]
pub fn keystore_clear_active(pubkey: Option<String>) -> Result<(), String> {
    let mut active = get_active();
    let mut cache = get_cache();
    forget_cached_keys(&mut cache, &mut active, pubkey.as_deref());
    Ok(())
}

/// Sign a Nostr event (compute id + schnorr signature)
#[tauri::command]
pub fn keystore_sign_event(serialized_event: String) -> Result<SignedEventResult, String> {
    let sk = get_active_secret_key()?;

    // #116 — bind the signature to the active identity. The canonical NIP-01
    // serialization is [0, pubkey, created_at, kind, tags, content]; index 1 is
    // exactly what gets hashed. If it doesn't match the active key (e.g. the
    // account was switched mid-sign), refuse rather than emit a silently
    // misattributed / invalid signature.
    assert_event_pubkey(&serialized_event, &compute_pubkey(&sk))?;

    let id_bytes: [u8; 32] = Sha256::digest(serialized_event.as_bytes()).into();
    let event_id = hex::encode(id_bytes);

    let keypair = Keypair::from_secret_key(&sk);
    let sig = secp256k1::schnorr::sign_no_aux_rand(&id_bytes, &keypair);

    Ok(SignedEventResult {
        id: event_id,
        sig: hex::encode(sig.to_byte_array()),
    })
}

/// Shown by the OS prompt: "The Wired is trying to show your secret key" on
/// macOS, the whole message on Windows Hello.
const REVEAL_REASON: &str = "show your secret key";

/// The OS-authentication step of a reveal. A verified device owner passes.
/// Where the OS can't authenticate anyone (Linux, Windows without Hello, a Mac
/// with no password) or can't be asked right now, the native confirm dialog
/// that already ran is the floor. A cancelled or failed attempt refuses the
/// reveal: it never falls back to a weaker check or to the in-memory key.
fn reveal_gate(outcome: &crate::os_auth::OsAuthOutcome) -> Result<(), String> {
    use crate::os_auth::OsAuthOutcome;
    match outcome {
        OsAuthOutcome::Verified => Ok(()),
        OsAuthOutcome::NoWayToCheck(why) | OsAuthOutcome::CouldNotAsk(why) => {
            log::warn!("secret key reveal without OS authentication: {why}");
            Ok(())
        }
        OsAuthOutcome::Cancelled => Err("Secret key reveal cancelled".to_string()),
        OsAuthOutcome::Failed(why) => Err(format!("Couldn't verify it's you: {why}")),
    }
}

/// Return the hex-encoded secret key for display/export (Settings reveal,
/// onboarding backup, QR). This is the ONE command that hands the raw key to
/// the webview, so it takes two steps that injected script can't click
/// through: a native confirm dialog, then OS authentication of the device owner
/// on every keychain tier (LocalAuthentication on macOS, Windows Hello where
/// set up; see `reveal_gate` and os_auth.rs). Async so the blocking prompts run
/// off the main thread.
#[tauri::command]
pub async fn keystore_get_secret_key(app: tauri::AppHandle) -> Result<String, String> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    let confirmed = app
        .dialog()
        .message(
            "The Wired is about to show your secret key (nsec). Anyone who sees it has full control of your identity.\n\nOnly continue if you just asked for this in Settings or during setup.",
        )
        .title("Reveal secret key?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Reveal".into(), "Cancel".into()))
        .blocking_show();
    if !confirmed {
        return Err("Secret key reveal cancelled".to_string());
    }

    let auth_app = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        crate::os_auth::authenticate_device_owner(&auth_app, REVEAL_REASON)
    })
    .await
    .map_err(|e| format!("OS authentication did not finish: {e}"))?;
    reveal_gate(&outcome)?;

    let sk = get_active_secret_key()?;
    log::warn!("secret key exported to the UI for {}", &compute_pubkey(&sk)[..12]);
    Ok(hex::encode(sk.to_secret_bytes()))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus {
    /// The user confirmed a backup of the active key (or imported it).
    pub backed_up: bool,
    /// A plaintext copy of the active key currently exists on disk.
    pub fallback_present: bool,
    /// Signed CI build: the only kind that can go without the plaintext file,
    /// once a backup is confirmed.
    pub signed_release: bool,
    /// Where the key is stored; null if never recorded and the keychain can't say.
    pub keychain_tier: Option<KeychainTier>,
    /// Why the plaintext copy exists; null when there is none.
    pub fallback_reason: Option<FallbackReason>,
}

/// Why `pubkey`'s plaintext file exists, given whether it does. The same order
/// as `fallback_policy`: a backed-up key on a signed build whose file is still
/// there has a keychain copy that never read back.
fn fallback_reason_for(
    fallback_present: bool,
    signed_release: bool,
    backed_up: bool,
    tier: Option<KeychainTier>,
) -> Option<FallbackReason> {
    if !fallback_present {
        None
    } else if !signed_release {
        Some(FallbackReason::UnsignedBuild)
    } else if tier == Some(KeychainTier::FileOnly) {
        Some(FallbackReason::KeychainWriteFailed)
    } else if !backed_up {
        Some(FallbackReason::BackupNotConfirmed)
    } else {
        Some(FallbackReason::KeychainUnverified)
    }
}

/// Status from what is on disk. Reads the tier record only; `keystore_backup_status`
/// fills in a missing record from the keychain first.
fn backup_status_for(pubkey: &str) -> BackupStatus {
    let fallback_present = fallback_key_path_for(pubkey).map(|p| p.exists()).unwrap_or(false);
    let keychain_tier = app_data_dir().and_then(|dir| read_key_tier_in(&dir, pubkey));
    let backed_up = is_backed_up(pubkey);
    BackupStatus {
        backed_up,
        fallback_present,
        signed_release: SIGNED_RELEASE_BUILD,
        keychain_tier,
        fallback_reason: fallback_reason_for(fallback_present, SIGNED_RELEASE_BUILD, backed_up, keychain_tier),
    }
}

/// Backup and storage state of the active account (drives the Settings
/// "back up your key" banner and the key storage line), or of the account
/// `pubkey` names: the question asked at logout is about the account being
/// logged out, which is not always the active one.
#[tauri::command]
pub fn keystore_backup_status(pubkey: Option<String>) -> Result<BackupStatus, String> {
    let account = match pubkey {
        Some(pubkey) => {
            validate_pubkey(&pubkey)?;
            pubkey
        }
        None => get_active().clone().ok_or_else(|| "No active account".to_string())?,
    };
    key_tier_for(&account);
    Ok(backup_status_for(&account))
}

/// The user confirmed they hold a backup of the active key. Records the marker
/// (the Settings reminder goes away), then settles the plaintext file: a signed
/// build reads the keychain copy back and removes the file if it matches (see
/// `settle_after_backup_in`). Returns the resulting status.
#[tauri::command]
pub fn keystore_mark_backed_up() -> Result<BackupStatus, String> {
    let active = get_active().clone().ok_or_else(|| "No active account".to_string())?;
    write_backup_ack(&active);
    key_tier_for(&active);
    if let (true, Some(dir)) = (SIGNED_RELEASE_BUILD, app_data_dir()) {
        // A key that can't be loaded right now keeps its file.
        if let Ok(sk) = load_account_key(&active) {
            let hex_str = Zeroizing::new(hex::encode(sk.to_secret_bytes()));
            let key_account = get_key_account_for(&active);
            settle_after_backup_in(&dir, &active, &hex_str, SIGNED_RELEASE_BUILD, || {
                read_back_identity_key(&key_account)
            });
        }
    }
    Ok(backup_status_for(&active))
}

/// Check if a private key exists in the keystore.
#[tauri::command]
pub fn keystore_has_key() -> Result<bool, String> {
    // Check cache for active pubkey
    {
        let active = get_active();
        if let Some(ref pk) = *active {
            let cache = get_cache();
            if let Some(map) = cache.as_ref() {
                if map.contains_key(pk) {
                    return Ok(true);
                }
            }
            // Check marker for the active account
            let marker_account = get_marker_account_for(pk);
            if platform::marker_exists(SERVICE_NAME, &marker_account)? {
                return Ok(true);
            }
        }
    }

    // Check if any cached key exists
    {
        let cache = get_cache();
        if let Some(map) = cache.as_ref() {
            if !map.is_empty() {
                return Ok(true);
            }
        }
    }

    // Check if any accounts exist in list
    let accounts = load_account_list();
    if !accounts.is_empty() {
        return Ok(true);
    }

    // Check legacy key (and migrate if found)
    let legacy_account = get_legacy_key_account();
    let legacy_marker = get_legacy_marker_account();

    if platform::marker_exists(SERVICE_NAME, &legacy_marker)? {
        return Ok(true);
    }

    // Check legacy keychain
    if let Some(data) = platform::read_legacy_key(SERVICE_NAME, &legacy_account)? {
        let hex_str = String::from_utf8(data).map_err(|e| format!("Invalid legacy key: {e}"))?;
        let sk = parse_hex_secret_key(&hex_str)?;
        let pubkey = compute_pubkey(&sk);

        // Cache and set active
        {
            let mut cache = get_cache();
            let map = cache.get_or_insert_with(HashMap::new);
            map.insert(pubkey.clone(), sk);
        }
        {
            let mut active = get_active();
            *active = Some(pubkey);
        }

        return Ok(true);
    }

    // Check legacy fallback file
    if read_legacy_fallback_key().is_some() {
        return Ok(true);
    }

    Ok(false)
}

/// Import a hex-encoded secret key into the keystore with biometric protection.
/// Fails when the key could not be stored.
#[tauri::command]
pub fn keystore_import_key(secret_hex: String) -> Result<String, String> {
    let secret_hex = Zeroizing::new(secret_hex);
    let secret_bytes = Zeroizing::new(hex::decode(&*secret_hex).map_err(|e| format!("Invalid hex: {e}"))?);
    let sk = secret_key_from_bytes(&secret_bytes)?;
    let pubkey = compute_pubkey(&sk);

    // The user just typed/scanned this key, so they demonstrably hold a copy.
    // Recorded first: with it, a signed build that reads the keychain copy
    // back writes no plaintext file for this key (`fallback_policy`).
    let already_confirmed = is_backed_up(&pubkey);
    write_backup_ack(&pubkey);
    if !persist_identity_key(&pubkey, &secret_hex) {
        // Stored nowhere: it would be an account until the app closes. The
        // person still has the key they typed. The marker goes back to what
        // it was; anything else this key already had here (an earlier copy
        // of the same account) is left alone.
        if !already_confirmed {
            delete_backup_ack(&pubkey);
        }
        return Err(format!("{KEY_NOT_SAVED} The account was not added."));
    }

    // Update cache and set active
    {
        let mut cache = get_cache();
        let map = cache.get_or_insert_with(HashMap::new);
        map.insert(pubkey.clone(), sk);
    }
    {
        let mut active = get_active();
        *active = Some(pubkey.clone());
    }

    // Add to account list
    add_to_account_list(&pubkey);

    Ok(pubkey)
}

/// Whether the single-key-era copy `legacy_hex` is `pubkey`'s key. It holds
/// one key, for whichever account had this app before accounts were stored
/// apart, so it goes with that account's key and with no other.
fn legacy_key_is_for(pubkey: &str, legacy_hex: Option<Zeroizing<String>>) -> bool {
    legacy_hex
        .and_then(|hex_str| parse_hex_secret_key(&hex_str).ok())
        .is_some_and(|sk| compute_pubkey(&sk) == pubkey)
}

/// What the OS store answered when asked to give up every copy of a key.
#[derive(Debug, PartialEq)]
enum StoreRemoval {
    /// No item for the key is left in it.
    Gone,
    /// An item is still there, or one that may be this key could not be read.
    /// Carries what to tell the person.
    Kept(String),
    /// The store itself could not be reached, so it cannot say.
    Unreachable(String),
}

/// Remove every copy of `pubkey`'s key from this computer, and the records
/// about it.
///
/// `Ok(())` means no copy is left: "removed" is said on that and nothing else.
/// An error means a copy is still here and the account can still be signed in
/// to. The order is what makes the second half true: the OS store first (the
/// step that can really fail, with nothing touched yet), then the
/// single-key-era file (a spare copy), then the account's own key file, and
/// the records only once no copy is left.
///
/// `delete_from_store` deletes the store's items and reports what is left there.
fn remove_account_key_in(
    dir: &Path,
    pubkey: &str,
    delete_from_store: impl FnOnce() -> StoreRemoval,
) -> Result<(), String> {
    match delete_from_store() {
        StoreRemoval::Gone => {}
        StoreRemoval::Kept(why) => return Err(why),
        // Recorded as never stored there (the write failed and no earlier one
        // is on record): the file below is the only copy this app knows of.
        // Without this, a computer with no credential store at all could
        // never remove a key. What the record cannot rule out is an item put
        // there by a version from before tiers were recorded, in a store that
        // has not answered once since.
        StoreRemoval::Unreachable(e) if read_key_tier_in(dir, pubkey) == Some(KeychainTier::FileOnly) => {
            log::warn!("the OS credential store could not be reached ({e}); this key was only ever in its file");
        }
        StoreRemoval::Unreachable(e) => return Err(format!("the system keychain could not be reached: {e}")),
    }

    let legacy_file = legacy_fallback_key_path_in(dir);
    let legacy_hex = std::fs::read_to_string(&legacy_file).ok().map(Zeroizing::new);
    if legacy_key_is_for(pubkey, legacy_hex) {
        remove_private_file(&legacy_file);
        if legacy_file.exists() {
            return Err("an older key file could not be removed".to_string());
        }
    }

    let key_file = fallback_key_path_in(dir, pubkey);
    remove_private_file(&key_file);
    if key_file.exists() || private_tmp_path(&key_file).exists() {
        return Err("its key file could not be removed".to_string());
    }

    // No copy is left. What is recorded about the key goes too, the list
    // entry included, so that the login screen stops offering the account.
    let _ = std::fs::remove_file(backup_ack_path_in(dir, pubkey));
    let _ = std::fs::remove_file(key_tier_path_in(dir, pubkey));
    if let Some(mut list) = read_account_list_file_in(dir) {
        if list.iter().any(|p| p == pubkey) {
            list.retain(|p| p != pubkey);
            if let Err(e) = write_account_list_file_in(dir, &list) {
                log::warn!("Failed to write the account list file: {e}");
            }
        }
    }
    Ok(())
}

/// What removing a key means for the single-key-era keychain item.
#[derive(Debug, PartialEq)]
enum LegacyItem {
    /// Not there, or another account's key.
    Leave,
    /// It holds the key being removed.
    Delete,
    /// There, but it could not be read: it may be the key being removed.
    Unknown,
}

fn legacy_item_for_removal(pubkey: &str, exists: bool, held: Option<Zeroizing<String>>) -> LegacyItem {
    if !exists {
        LegacyItem::Leave
    } else if held.is_none() {
        LegacyItem::Unknown
    } else if legacy_key_is_for(pubkey, held) {
        LegacyItem::Delete
    } else {
        LegacyItem::Leave
    }
}

/// Ask the OS store to give up every copy of `pubkey`'s key: the
/// single-key-era item when it holds this key, then the account's own item.
/// The older item goes first: if it will not, the account's own item has not
/// been touched.
fn remove_key_from_os_store(pubkey: &str) -> StoreRemoval {
    let still_there = |account: &str| platform::key_item_exists(SERVICE_NAME, account);

    let legacy_account = get_legacy_key_account();
    let legacy_exists = match still_there(&legacy_account) {
        Ok(exists) => exists,
        Err(e) => return StoreRemoval::Unreachable(e),
    };
    // Read only when there is one (the read can ask for Touch ID or a password).
    let held = legacy_exists
        .then(|| {
            platform::read_key(SERVICE_NAME, &legacy_account)
                .ok()
                .flatten()
                .or_else(|| platform::read_legacy_key(SERVICE_NAME, &legacy_account).ok().flatten())
                .map(Zeroizing::new)
        })
        .flatten()
        .map(|bytes| Zeroizing::new(String::from_utf8_lossy(&bytes).into_owned()));
    match legacy_item_for_removal(pubkey, legacy_exists, held) {
        LegacyItem::Leave => {}
        LegacyItem::Unknown => {
            return StoreRemoval::Kept(
                "an older keychain item could not be read, and it may hold this key".to_string(),
            )
        }
        LegacyItem::Delete => {
            let _ = platform::delete_items(SERVICE_NAME, &legacy_account, &get_legacy_marker_account());
            let _ = platform::delete_legacy_key(SERVICE_NAME, &legacy_account);
            match still_there(&legacy_account) {
                Ok(false) => {}
                Ok(true) => return StoreRemoval::Kept("an older keychain item still holds it".to_string()),
                Err(e) => return StoreRemoval::Unreachable(e),
            }
        }
    }

    let key_account = get_key_account_for(pubkey);
    let _ = platform::delete_items(SERVICE_NAME, &key_account, &get_marker_account_for(pubkey));
    let _ = platform::delete_legacy_key(SERVICE_NAME, &key_account);
    match still_there(&key_account) {
        Ok(false) => StoreRemoval::Gone,
        Ok(true) => StoreRemoval::Kept("the system keychain still holds it".to_string()),
        Err(e) => StoreRemoval::Unreachable(e),
    }
}

/// Which key a removal is about.
#[derive(Debug, Clone, PartialEq)]
enum RemovalTarget {
    /// This account's key.
    Account(String),
    /// No account was named and none is active: whatever the single-key era
    /// left behind.
    SingleKeyEra,
}

/// The key `keystore_delete_key` was asked about: the account `pubkey` names,
/// else the active one. A pubkey from the webview is checked before anything
/// is built from it.
fn removal_target(pubkey: Option<String>, active: Option<String>) -> Result<RemovalTarget, String> {
    match pubkey {
        Some(pubkey) => {
            validate_pubkey(&pubkey)?;
            Ok(RemovalTarget::Account(pubkey))
        }
        None => Ok(active.map_or(RemovalTarget::SingleKeyEra, RemovalTarget::Account)),
    }
}

// ─── The system check before a key that is not unlocked is removed ───
//
// Removing a key ends its account for anyone without a backup, so it takes
// more than being at the keyboard. An account that is signed in had its key
// read from the keystore to get there (Touch ID on that tier), and that is the
// check for the removals offered inside it: Log Out's "also remove the key"
// and Delete Key. A key nobody has unlocked in this run (a row of the list of
// stored keys, on the login screen or in Add Account) has had no check at
// all, so the device owner authenticates first, with the OS prompt the reveal
// uses (os_auth.rs).
//
// Where the computer has no way to authenticate anyone (Linux, Windows
// without Hello, a Mac with no login password), the removal goes ahead after
// the dialog's warning: the owner's decision, since signing in asks for
// nothing there either. A check that exists but could not be asked right now
// (Hello busy, no prompt possible in this session) is not the same thing and
// refuses; os_auth.rs tells the two apart.
//
// Which of the two it is is read here, from the keys held in memory. The
// webview does not say, so a page that calls the command itself meets the
// same prompt.
//
// What this does not cover: on every tier but Touch ID, signing in reads the
// key with no prompt, so signing in and then removing the key at logout takes
// no authentication at all. This check guards the key nobody signed in to,
// and no more than that.

/// Whether `pubkey`'s key has been unlocked in this run: it is in memory.
/// A key gets there when its account is signed in to, generated or imported,
/// and leaves when the account logs out (`forget_cached_keys`) or the app
/// closes.
fn key_is_unlocked(cache: &Option<HashMap<String, SecretKey>>, pubkey: &str) -> bool {
    cache.as_ref().is_some_and(|keys| keys.contains_key(pubkey))
}

/// Said when the person dismissed the system prompt.
const REMOVAL_CHECK_CANCELLED: &str = "the system check was cancelled";

/// Said when a check exists but could not be asked right now (Windows Hello
/// busy, a session that cannot show a prompt, an answer the keystore does not
/// know).
const REMOVAL_CHECK_NOT_NOW: &str = "the system check could not be started right now: try again in a moment";

/// What the system check means for a removal. A verified device owner
/// passes, and so does a computer that has no way to authenticate anyone:
/// signing in asks for nothing there either, and the dialog's warning (and its
/// tick when no backup is confirmed) is the check there is. A check that
/// exists but could not be asked is refused, as are a cancel and a failure:
/// that computer may well have Hello or a password. The texts are fragments:
/// the screens show them as the reason a key was not removed.
fn removal_gate(outcome: &crate::os_auth::OsAuthOutcome) -> Result<(), String> {
    use crate::os_auth::OsAuthOutcome;
    match outcome {
        OsAuthOutcome::Verified => Ok(()),
        OsAuthOutcome::Cancelled => Err(REMOVAL_CHECK_CANCELLED.to_string()),
        OsAuthOutcome::Failed(why) => Err(format!(
            "the system could not confirm it's you: {}",
            why.trim().trim_end_matches('.')
        )),
        OsAuthOutcome::NoWayToCheck(why) => {
            log::warn!("key removal without OS authentication, none on this computer: {why}");
            Ok(())
        }
        OsAuthOutcome::CouldNotAsk(why) => {
            log::warn!("key removal refused, the OS check could not be asked: {why}");
            Err(REMOVAL_CHECK_NOT_NOW.to_string())
        }
    }
}

/// Run `remove`, after the system check when the key is not unlocked. A
/// check that is not passed returns before `remove` is called: nothing has
/// been deleted and no record has been touched.
fn remove_after_check(
    unlocked: bool,
    authenticate: impl FnOnce() -> crate::os_auth::OsAuthOutcome,
    remove: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if !unlocked {
        removal_gate(&authenticate())?;
    }
    remove()
}

/// What the system prompt says is about to happen. On macOS it finishes the
/// sentence "The Wired is trying to …"; elsewhere it is the whole message.
fn removal_reason(target: &RemovalTarget, completes_a_sentence: bool) -> String {
    let act = match target {
        RemovalTarget::Account(pubkey) => format!("remove the key for {} from this computer", short_npub(pubkey)),
        RemovalTarget::SingleKeyEra => "remove an identity key from this computer".to_string(),
    };
    if completes_a_sentence {
        act
    } else {
        format!("The Wired is about to {act}.")
    }
}

/// The account as its row in the list of stored keys names it (`shortNpub`
/// in StoredKeys.tsx): the first 14 and the last 8 characters of its npub.
fn short_npub(pubkey: &str) -> String {
    match npub_of(pubkey) {
        Some(npub) => format!("{}\u{2026}{}", &npub[..14], &npub[npub.len() - 8..]),
        None => pubkey.to_string(),
    }
}

/// NIP-19 `npub` of a hex pubkey: bech32 (BIP-173) over its 32 bytes.
fn npub_of(pubkey: &str) -> Option<String> {
    const CHARSET: &[u8; 32] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    const GENERATOR: [u32; 5] = [0x3b6a_57b2, 0x2650_8e6d, 0x1ea1_19fa, 0x3d42_33dd, 0x2a14_62b3];
    const HRP: &[u8] = b"npub";

    let bytes = hex::decode(pubkey).ok().filter(|bytes| bytes.len() == 32)?;

    // The bytes as 5-bit groups, the last one padded with zero bits.
    let mut groups: Vec<u8> = Vec::with_capacity(52);
    let (mut acc, mut bits) = (0u32, 0u32);
    for byte in bytes {
        acc = ((acc << 8) | u32::from(byte)) & 0x1fff;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            groups.push(((acc >> bits) & 31) as u8);
        }
    }
    if bits > 0 {
        groups.push(((acc << (5 - bits)) & 31) as u8);
    }

    let checksum_input = HRP
        .iter()
        .map(|c| c >> 5)
        .chain([0])
        .chain(HRP.iter().map(|c| c & 31))
        .chain(groups.iter().copied())
        .chain([0; 6]);
    let mut polymod: u32 = 1;
    for value in checksum_input {
        let top = polymod >> 25;
        polymod = ((polymod & 0x01ff_ffff) << 5) ^ u32::from(value);
        for (bit, generator) in GENERATOR.iter().enumerate() {
            if (top >> bit) & 1 == 1 {
                polymod ^= generator;
            }
        }
    }
    polymod ^= 1;
    let checksum = (0..6).map(|i| ((polymod >> (5 * (5 - i))) & 31) as u8);

    let mut npub = String::from("npub1");
    npub.extend(groups.iter().copied().chain(checksum).map(|group| CHARSET[group as usize] as char));
    Some(npub)
}

/// Remove `target` from every store, the records about it and the copy in
/// memory. No check is made here: `keystore_delete_key` makes it first.
fn delete_stored_key(target: &RemovalTarget) -> Result<(), String> {
    let target = match target {
        RemovalTarget::Account(pubkey) => pubkey.as_str(),
        RemovalTarget::SingleKeyEra => {
            let legacy_account = get_legacy_key_account();
            let legacy_marker = get_legacy_marker_account();
            let _ = platform::delete_items(SERVICE_NAME, &legacy_account, &legacy_marker);
            let _ = platform::delete_legacy_key(SERVICE_NAME, &legacy_account);
            delete_legacy_fallback_key();
            invalidate_cache();
            return Ok(());
        }
    };

    match app_data_dir() {
        Some(dir) => remove_account_key_in(&dir, target, || remove_key_from_os_store(target))?,
        // No data dir: no key file was ever written, the store is all there is.
        None => match remove_key_from_os_store(target) {
            StoreRemoval::Gone => {}
            StoreRemoval::Kept(why) => return Err(why),
            StoreRemoval::Unreachable(e) => return Err(format!("the system keychain could not be reached: {e}")),
        },
    }
    // The keychain's copy of the account list (the file's entry is gone already).
    remove_from_account_list(target);

    // Remove from cache and scrub the bytes
    {
        let mut cache = get_cache();
        if let Some(map) = cache.as_mut() {
            if let Some(mut sk) = map.remove(target) {
                sk.non_secure_erase();
            }
        }
    }

    // If we deleted the active account, switch to another or clear
    {
        let mut active = get_active();
        if active.as_deref() == Some(target) {
            let accounts = load_account_list();
            *active = accounts.first().cloned();
        }
    }

    Ok(())
}

/// Delete a private key from this computer: every stored copy, the records
/// about it, and the copy in memory. With `pubkey`, that account; without, the
/// active one.
///
/// Called when the person asks for it: Log Out's "also remove the key",
/// Settings → Security → Delete Key, and the control on a row of the list of
/// stored keys (an account nobody is signed in to). An error means a copy is
/// still here (see `remove_account_key_in`), and the caller leaves the account
/// as it was: signed in, or still in the list.
///
/// A key that has not been unlocked in this run goes only after the device
/// owner passed the OS prompt, asked for here, in the same call (see "The
/// system check" above). Async so the prompt waits off the main thread.
#[tauri::command]
pub async fn keystore_delete_key(app: tauri::AppHandle, pubkey: Option<String>) -> Result<(), String> {
    let target = removal_target(pubkey, get_active().clone())?;
    tauri::async_runtime::spawn_blocking(move || {
        let unlocked = match &target {
            RemovalTarget::Account(pubkey) => key_is_unlocked(&get_cache(), pubkey),
            RemovalTarget::SingleKeyEra => false,
        };
        remove_after_check(
            unlocked,
            || crate::os_auth::authenticate_device_owner(&app, &removal_reason(&target, cfg!(target_os = "macos"))),
            || delete_stored_key(&target),
        )
    })
    .await
    .map_err(|e| format!("the removal did not finish: {e}"))?
}

/// List all stored account pubkeys
#[tauri::command]
pub fn keystore_list_accounts() -> Result<Vec<String>, String> {
    Ok(match app_data_dir() {
        Some(dir) => accounts_offered_in(&dir, load_account_list),
        None => load_account_list(),
    })
}

/// Switch the active account to a different stored pubkey
#[tauri::command]
pub fn keystore_switch_account(pubkey: String) -> Result<(), String> {
    // Verify the key exists by trying to load it
    let _sk = load_account_key(&pubkey)?;

    // A key found on disk that the saved list had lost goes back on the list.
    if !load_account_list_quietly().contains(&pubkey) {
        add_to_account_list(&pubkey);
    }

    let mut active = get_active();
    *active = Some(pubkey);
    Ok(())
}

/// NIP-44 encrypt plaintext for a recipient
#[tauri::command]
pub fn keystore_nip44_encrypt(
    recipient_pubkey: String,
    plaintext: String,
) -> Result<String, String> {
    let sk = get_active_secret_key()?;
    let pubkey = crate::nip44::xonly_to_pubkey(&recipient_pubkey)?;
    let conversation_key = crate::nip44::get_conversation_key(&sk, &pubkey)?;
    crate::nip44::encrypt(&plaintext, &conversation_key)
}

/// NIP-44 decrypt a payload from a sender
#[tauri::command]
pub fn keystore_nip44_decrypt(
    sender_pubkey: String,
    ciphertext: String,
) -> Result<String, String> {
    let sk = get_active_secret_key()?;
    let pubkey = crate::nip44::xonly_to_pubkey(&sender_pubkey)?;
    let conversation_key = crate::nip44::get_conversation_key(&sk, &pubkey)?;
    crate::nip44::decrypt(&ciphertext, &conversation_key)
}

/// The OS store, as transport secrets use it. A test puts its own in place.
trait SecretStore {
    /// `None` when nothing is there.
    fn read(&self, account: &str) -> Result<Option<Vec<u8>>, StoreUnread>;
    /// Whether it has the value now.
    fn keep(&self, account: &str, value: &str) -> bool;
    fn delete(&self, account: &str);
    /// Whether it may not be running the next time.
    fn may_stop(&self) -> bool;
}

struct OsStore;

impl SecretStore for OsStore {
    fn read(&self, account: &str) -> Result<Option<Vec<u8>>, StoreUnread> {
        platform::read_secret(SERVICE_NAME, account)
    }

    fn keep(&self, account: &str, value: &str) -> bool {
        store_secret_verified(account, &format!("{account}_marker"), value.as_bytes())
    }

    fn delete(&self, account: &str) {
        let _ = platform::delete_items(SERVICE_NAME, account, &format!("{account}_marker"));
    }

    fn may_stop(&self) -> bool {
        cfg!(target_os = "linux")
    }
}

/// The OS store could not say whether it has a secret.
#[derive(Debug)]
struct StoreUnread {
    why: String,
    /// None is running that could: on Linux it is a service, and not every computer has it.
    no_store: bool,
}

/// Note whether the store has this secret. See `stored_secret`.
fn note_secret(store: &impl SecretStore, key: &str, in_store: bool) {
    let Some(path) = secret_note_path(key).filter(|_| store.may_stop()) else { return };
    if !in_store {
        remove_private_file(&path);
    } else if let Err(e) = write_private(&path, b"") {
        log::warn!("Failed to note that the keychain has secret '{key}': {e}");
    }
}

/// The store has this secret now: its file goes, after that is noted.
fn keep_in_store_only(store: &impl SecretStore, key: &str) {
    note_secret(store, key, true);
    delete_secret_fallback(key);
}

/// Store an arbitrary secret string (NIP-46 bunker connection, NWC URI) WITHOUT biometric
/// protection, keyed by a caller-namespaced id. Best-effort keychain + plaintext file fallback
/// (consistent with the existing per-account key fallback).
#[tauri::command]
pub fn keystore_set_secret(key: String, value: String) -> Result<(), String> {
    set_secret_in(&OsStore, &validate_secret_key(&key)?, &value);
    Ok(())
}

fn set_secret_in(store: &impl SecretStore, key: &str, value: &str) {
    let account = get_secret_account_for(key);
    // Keychain-first, but only drop the plaintext file fallback once we've VERIFIED
    // the secret actually round-trips. Some environments (unsigned/ad-hoc builds,
    // a broken Data Protection keychain on macOS) report a successful write yet
    // can't read the item back on relaunch — there we MUST keep the file fallback
    // or the secret is silently lost on restart. (Transport secrets only — the
    // identity key keeps its own always-on fallback.)
    if store.keep(&account, value) {
        keep_in_store_only(store, key);
    } else {
        log::warn!("keychain unverified for secret '{key}'; keeping owner-only file fallback");
        if write_secret_fallback(key, value) {
            // The store can still have the value before this one: Windows refuses more than
            // 2560 bytes, which is a list of five wallets, and keeps what it had. That would
            // be read first, and the file deleted.
            store.delete(&account);
        }
    }
}

/// Write a secret to the keychain and confirm it reads back identically. Returns
/// false if the write failed OR the read-back didn't match (keychain unreliable).
fn store_secret_verified(account: &str, marker: &str, value: &[u8]) -> bool {
    if platform::store_secret(SERVICE_NAME, account, marker, value).is_err() {
        return false;
    }
    matches!(platform::read_key(SERVICE_NAME, account), Ok(Some(read)) if read.as_slice() == value)
}

/// A stored transport secret, and which copy of it was found.
#[derive(Debug, PartialEq)]
enum StoredSecret {
    InStore(String),
    InFile(String),
}

/// The copy of a transport secret that counts: the OS store's, else the file's.
///
/// `None` only if neither has one. A store that could not be read is an error, because
/// callers write on what they are told: a list that looks empty is stored again with one
/// entry in it, and the others are gone. The same goes for a key that seems to be missing.
///
/// Where no store is running, the secrets are in files, and one without a file was never
/// stored. Unless it is `noted` that the store has it: then that is only not running now.
fn stored_secret(
    in_store: Result<Option<Vec<u8>>, StoreUnread>,
    noted: impl FnOnce() -> bool,
    in_file: impl FnOnce() -> Option<String>,
) -> Result<Option<StoredSecret>, String> {
    let (data, failure) = match in_store {
        Ok(data) => (data, None),
        Err(StoreUnread { no_store: true, why }) => {
            (None, noted().then(|| format!("the system keyring that has it is not running ({why})")))
        }
        Err(e) => (None, Some(e.why)),
    };
    if let Some(s) = data.and_then(|d| String::from_utf8(d).ok()).filter(|s| !s.is_empty()) {
        return Ok(Some(StoredSecret::InStore(s)));
    }
    match (in_file(), failure) {
        (Some(s), _) => Ok(Some(StoredSecret::InFile(s))),
        (None, Some(e)) => Err(e),
        (None, None) => Ok(None),
    }
}

/// Read a secret stored via keystore_set_secret. Returns None if absent, and an error if
/// that could not be found out.
#[tauri::command]
pub fn keystore_get_secret(key: String) -> Result<Option<String>, String> {
    get_secret_in(&OsStore, &validate_secret_key(&key)?)
}

fn get_secret_in(store: &impl SecretStore, key: &str) -> Result<Option<String>, String> {
    let account = get_secret_account_for(key);
    let noted = || secret_note_path(key).is_some_and(|path| path.exists());
    Ok(match stored_secret(store.read(&account), noted, || read_secret_fallback(key))? {
        Some(StoredSecret::InStore(s)) => {
            // Keychain is authoritative — clean up any stale plaintext copy
            // left by the pre-hardening "always write fallback" behavior.
            keep_in_store_only(store, key);
            Some(s)
        }
        // Legacy/last-resort plaintext fallback: try to migrate it into the keychain
        // and delete the file ONLY if the keychain write verifiably round-trips (else
        // keep the file — see keystore_set_secret).
        Some(StoredSecret::InFile(s)) => {
            if store.keep(&account, &s) {
                keep_in_store_only(store, key);
            }
            Some(s)
        }
        None => {
            // Also when it was removed from the store by hand.
            note_secret(store, key, false);
            None
        }
    })
}

/// Delete a secret stored via keystore_set_secret.
#[tauri::command]
pub fn keystore_delete_secret(key: String) -> Result<(), String> {
    delete_secret_in(&OsStore, &validate_secret_key(&key)?);
    Ok(())
}

fn delete_secret_in(store: &impl SecretStore, key: &str) {
    store.delete(&get_secret_account_for(key));
    delete_secret_fallback(key);
    note_secret(store, key, false);
}

#[derive(serde::Serialize)]
pub struct SignedEventResult {
    pub id: String,
    pub sig: String,
}

#[cfg(test)]
mod sign_guard_tests {
    use super::*;

    // PROBE #116 — keystore_sign_event must refuse to sign an event whose embedded
    // pubkey doesn't match the active signing key.
    const ACTIVE: &str = "1111111111111111111111111111111111111111111111111111111111111111";

    fn event_with_pubkey(pk: &str) -> String {
        format!(r#"[0,"{pk}",1700000000,1,[],"hi"]"#)
    }

    #[test]
    fn accepts_matching_pubkey() {
        assert!(assert_event_pubkey(&event_with_pubkey(ACTIVE), ACTIVE).is_ok());
    }

    #[test]
    fn rejects_mismatched_pubkey() {
        let other = "2222222222222222222222222222222222222222222222222222222222222222";
        assert!(assert_event_pubkey(&event_with_pubkey(other), ACTIVE).is_err());
    }

    #[test]
    fn rejects_malformed_event() {
        assert!(assert_event_pubkey("not json", ACTIVE).is_err());
        assert!(assert_event_pubkey("[0]", ACTIVE).is_err());
    }
}

/// `keystore_{set,get,delete}_secret` take a caller-supplied `key` that ends up
/// in a keychain account name AND a fallback filename under the app data dir.
/// These pin the IPC-boundary validator so a compromised webview can't turn the
/// key into a path (`../`), a hidden file, or a control-character payload.
#[cfg(test)]
mod secret_key_tests {
    use super::*;

    const HEX: &str = "1111111111111111111111111111111111111111111111111111111111111111";

    #[test]
    fn accepts_every_key_shape_the_app_uses() {
        for k in [
            format!("nip46_{HEX}"),
            format!("nwc_wallets_{HEX}"),
            format!("llm_providers_{HEX}"),
            format!("llm_apikey_{HEX}_V1StGXR8_Z5jdHi6B-myT"), // nanoid provider id
            format!("llm_apikey_{HEX}_ollama"),
            format!("ai_websearch_key_{HEX}"),
            format!("music.projectKey.{HEX}.{HEX}"),
            format!("music.projectKeys.{HEX}"),
            "embedded_relay_identity".to_string(),
            "embedded_relay_tunnel_secret".to_string(),
        ] {
            assert_eq!(validate_secret_key(&k).as_deref(), Ok(k.as_str()), "{k}");
        }
    }

    #[test]
    fn rejects_path_separators_traversal_and_control_characters() {
        for bad in [
            "",
            "../nostr_pk_x.key",
            "..",
            "a..b",
            "a/b",
            "a\\b",
            "/abs",
            "C:\\x",
            ".hidden",
            "-dash-first",
            "_underscore_first",
            "a b",
            "a\nb",
            "a\0b",
            "a\tb",
            "a%2e%2e",
            "ключ",
            "a:b",
            "a*b",
            "a?b",
            "a\"b",
            "a'b",
            "a$b",
            "a;b",
            "a|b",
        ] {
            assert!(validate_secret_key(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn bounds_the_length() {
        let max = format!("a{}", "b".repeat(191));
        assert!(validate_secret_key(&max).is_ok());
        let too_long = format!("a{}", "b".repeat(192));
        assert!(validate_secret_key(&too_long).is_err());
    }

    #[test]
    fn a_validated_key_always_yields_a_file_directly_inside_the_data_dir() {
        let dir = Path::new("/tmp/wired-data");
        for k in [
            format!("nip46_{HEX}"),
            format!("music.projectKey.{HEX}.{HEX}"),
            format!("llm_apikey_{HEX}_V1StGXR8_Z5jdHi6B-myT"),
        ] {
            let key = validate_secret_key(&k).unwrap();
            let p = secret_fallback_path_in(dir, &key);
            assert_eq!(p.parent(), Some(dir), "{p:?}");
            let name = p.file_name().unwrap().to_string_lossy();
            assert!(name.starts_with("nostr_secret_"), "{name}");
            assert!(name.ends_with(".secret"), "{name}");
            assert!(!name.contains(".."), "{name}");
        }
    }

    #[test]
    fn the_ipc_commands_reject_a_bad_key_before_touching_storage() {
        // Each command must fail on validation alone (no keychain / fs access
        // happens for an invalid key, so this is safe to run anywhere).
        assert!(keystore_set_secret("../x".into(), "v".into()).is_err());
        assert!(keystore_get_secret("../x".into()).is_err());
        assert!(keystore_delete_secret("../x".into()).is_err());
        assert!(keystore_set_secret(String::new(), "v".into()).is_err());
    }
}

#[cfg(test)]
mod fallback_policy_tests {
    use super::*;

    const CHECKS: [KeychainCheck; 3] = [KeychainCheck::Verified, KeychainCheck::WriteFailed, KeychainCheck::Unverified];

    #[test]
    fn unsigned_builds_always_keep_the_file() {
        for check in CHECKS {
            for backed_up in [false, true] {
                assert_eq!(
                    fallback_policy(check, backed_up, false),
                    FallbackPolicy::Keep(FallbackReason::UnsignedBuild),
                    "{check:?} backed_up={backed_up}"
                );
            }
        }
    }

    /// The one case in which the app removes the file: a signed build, a
    /// keychain copy that read back, and a confirmed backup. Any one missing
    /// keeps it.
    #[test]
    fn the_file_is_dropped_only_when_all_three_conditions_hold() {
        for check in CHECKS {
            for backed_up in [false, true] {
                for signed in [false, true] {
                    let dropped = fallback_policy(check, backed_up, signed) == FallbackPolicy::Drop;
                    assert_eq!(
                        dropped,
                        check == KeychainCheck::Verified && backed_up && signed,
                        "{check:?} backed_up={backed_up} signed={signed}"
                    );
                }
            }
        }
    }

    #[test]
    fn without_a_confirmed_backup_a_good_keychain_copy_keeps_its_file() {
        assert_eq!(
            fallback_policy(KeychainCheck::Verified, false, true),
            FallbackPolicy::Keep(FallbackReason::BackupNotConfirmed)
        );
        // Stored but not read back: the read-back is skipped while it could change nothing.
        assert_eq!(
            fallback_policy(KeychainCheck::Unverified, false, true),
            FallbackPolicy::Keep(FallbackReason::BackupNotConfirmed)
        );
    }

    #[test]
    fn signed_builds_keep_the_file_while_the_keychain_copy_is_unproven() {
        for backed_up in [false, true] {
            assert_eq!(
                fallback_policy(KeychainCheck::WriteFailed, backed_up, true),
                FallbackPolicy::Keep(FallbackReason::KeychainWriteFailed)
            );
        }
        assert_eq!(
            fallback_policy(KeychainCheck::Unverified, true, true),
            FallbackPolicy::Keep(FallbackReason::KeychainUnverified)
        );
    }

    #[test]
    fn dev_and_local_builds_are_never_signed_release() {
        // The test binary is never built by the release workflow.
        assert!(!SIGNED_RELEASE_BUILD);
    }

    #[test]
    fn fallback_and_ack_paths_are_per_account_and_instance() {
        let dir = Path::new("/tmp/x");
        let a = fallback_key_path_in(dir, "aa");
        let b = fallback_key_path_in(dir, "bb");
        assert_ne!(a, b);
        assert!(a.to_string_lossy().ends_with("nostr_pk_aa.key") || a.to_string_lossy().contains("nostr_pk_aa_"));
        let ack = backup_ack_path_in(dir, "aa");
        assert!(ack.to_string_lossy().contains("nostr_backup_ack_aa"));
        assert_ne!(ack, a);
        let tier = key_tier_path_in(dir, "aa");
        assert!(tier.to_string_lossy().contains("nostr_key_tier_aa"));
        assert_ne!(tier, a);
        assert_ne!(tier, ack);
        // Not a `.key`/`.secret` file: the tier record holds no secret.
        assert!(tier.extension().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn write_private_creates_owner_only_files() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("wired_keystore_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("k.key");
        write_private(&path, b"secret").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"secret");
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        // A rewrite replaces the content and stays private.
        write_private(&path, b"x").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"x");
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The key file may be the only copy of a key. A rewrite that fails (a full
    /// disk, a crash) must leave the old content whole, so the new content goes
    /// to a temp file first. Here that temp file cannot be created.
    #[test]
    fn a_failed_rewrite_leaves_the_old_file_whole() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nostr_pk_x.key");
        write_private(&path, b"old key").unwrap();

        std::fs::create_dir(private_tmp_path(&path)).unwrap();
        assert!(write_private(&path, b"new key").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"old key");
    }

    #[test]
    fn a_rewrite_swaps_the_file_in_whole_and_leaves_no_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nostr_pk_x.key");
        write_private(&path, b"old key").unwrap();
        #[cfg(unix)]
        let before = std::os::unix::fs::MetadataExt::ino(&std::fs::metadata(&path).unwrap());

        write_private(&path, b"new key").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new key");
        assert!(!private_tmp_path(&path).exists());
        // Another file took its place: the old one was never opened for writing.
        #[cfg(unix)]
        assert_ne!(before, std::os::unix::fs::MetadataExt::ino(&std::fs::metadata(&path).unwrap()));
    }

    #[test]
    fn writing_what_the_file_already_holds_leaves_it_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nostr_pk_x.key");
        write_private(&path, b"the key").unwrap();
        #[cfg(unix)]
        let before = std::os::unix::fs::MetadataExt::ino(&std::fs::metadata(&path).unwrap());

        // Even with the temp file blocked: nothing needs writing.
        std::fs::create_dir(private_tmp_path(&path)).unwrap();
        write_private(&path, b"the key").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"the key");
        #[cfg(unix)]
        assert_eq!(before, std::os::unix::fs::MetadataExt::ino(&std::fs::metadata(&path).unwrap()));
    }

    fn env_of(vars: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<PathBuf> {
        move |name| vars.iter().find(|(k, _)| *k == name).map(|(_, v)| PathBuf::from(v))
    }

    #[test]
    fn the_data_dir_follows_home_where_home_is_set() {
        let home = PathBuf::from("/Users/a");
        for (os, root) in [
            ("macos", "Library/Application Support"),
            ("linux", ".local/share"),
            ("windows", "AppData/Roaming"),
        ] {
            assert_eq!(
                resolve_app_data_dir(os, env_of(&[("HOME", "/Users/a"), ("LOCALAPPDATA", "/elsewhere")])),
                Some(home.join(root).join(SERVICE_NAME)),
                "{os}"
            );
        }
    }

    /// A Windows app started from the Start menu has no `HOME`. Without a data
    /// dir there is no key file, no backup marker and no tier record, and a key
    /// the credential store refuses has nowhere to go.
    #[test]
    fn windows_without_home_still_has_a_data_dir() {
        assert_eq!(
            resolve_app_data_dir(
                "windows",
                env_of(&[("LOCALAPPDATA", "C:/Users/a/AppData/Local"), ("USERPROFILE", "C:/Users/a")])
            ),
            Some(PathBuf::from("C:/Users/a/AppData/Local").join(SERVICE_NAME))
        );
        assert_eq!(
            resolve_app_data_dir("windows", env_of(&[("USERPROFILE", "C:/Users/a")])),
            Some(PathBuf::from("C:/Users/a").join("AppData").join("Local").join(SERVICE_NAME))
        );
        assert_eq!(resolve_app_data_dir("windows", env_of(&[])), None);
    }

    #[test]
    fn other_platforms_have_no_data_dir_without_home() {
        for os in ["macos", "linux"] {
            assert_eq!(
                resolve_app_data_dir(os, env_of(&[("LOCALAPPDATA", "/x"), ("USERPROFILE", "/y")])),
                None,
                "{os}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn harden_sweep_tightens_secret_files_only_and_keeps_contents() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("wired_harden_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let key = dir.join("nostr_pk_abc.key");
        let secret = dir.join("nostr_secret_nwc.secret");
        let list = dir.join("account_list.json");
        for (p, body) in [(&key, "deadbeef"), (&secret, "nwc://x"), (&list, "[]")] {
            std::fs::write(p, body).unwrap();
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o644)).unwrap();
        }

        harden_existing_files(&dir);

        assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(&key).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(&secret).unwrap().permissions().mode() & 0o777, 0o600);
        // Non-secret files are left alone.
        assert_eq!(std::fs::metadata(&list).unwrap().permissions().mode() & 0o777, 0o644);
        // Contents untouched, nothing deleted.
        assert_eq!(std::fs::read_to_string(&key).unwrap(), "deadbeef");
        assert_eq!(std::fs::read_to_string(&secret).unwrap(), "nwc://x");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 3);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn harden_sweep_on_missing_dir_is_a_noop() {
        harden_existing_files(Path::new("/definitely/not/here/wired"));
    }
}

#[cfg(test)]
mod secret_tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    #[test]
    fn secret_account_name_is_namespaced() {
        let acct = get_secret_account_for("nwc_abc");
        assert!(acct.starts_with("nostr_secret_nwc_abc"));
    }

    #[test]
    fn secret_file_fallback_roundtrip() {
        let key = "__wired_secret_test_roundtrip__";
        // Skip when there's no HOME (no fallback path available in this env).
        if secret_fallback_path(key).is_none() {
            return;
        }
        delete_secret_fallback(key);
        assert_eq!(read_secret_fallback(key), None);

        assert!(write_secret_fallback(key, "nostr+walletconnect://example"));
        assert_eq!(
            read_secret_fallback(key),
            Some("nostr+walletconnect://example".to_string())
        );

        delete_secret_fallback(key);
        assert_eq!(read_secret_fallback(key), None);
    }

    const SAVED: &str = r#"{"wallets":["one","two"]}"#;

    fn unread(no_store: bool) -> Result<Option<Vec<u8>>, StoreUnread> {
        Err(StoreUnread { why: "the keychain could not be read (-25308)".to_string(), no_store })
    }

    /// The list of wallets, read as empty from a locked keychain, was stored again with
    /// only the wallet in it that was being added.
    #[test]
    fn a_store_that_cannot_be_read_does_not_look_empty() {
        for noted in [false, true] {
            let read = stored_secret(unread(false), || noted, || None);
            assert_eq!(read, Err("the keychain could not be read (-25308)".to_string()));
            assert_eq!(stored_secret(Ok(None), || noted, || None), Ok(None));
        }
    }

    /// The file is there because the store did not take the secret.
    #[test]
    fn the_file_answers_for_a_store_that_has_nothing_or_cannot_say() {
        let in_file = Ok(Some(StoredSecret::InFile(SAVED.to_string())));
        for noted in [false, true] {
            for in_store in [unread(false), unread(true), Ok(None), Ok(Some(Vec::new())), Ok(Some(vec![0xff, 0xfe]))] {
                assert_eq!(stored_secret(in_store, || noted, || Some(SAVED.to_string())), in_file);
            }
        }
    }

    /// The Secret Service of a Linux computer, and a secret in it.
    struct Service {
        key: String,
        items: RefCell<HashMap<String, Vec<u8>>>,
        off: Cell<bool>,
    }

    impl SecretStore for Service {
        fn read(&self, account: &str) -> Result<Option<Vec<u8>>, StoreUnread> {
            if self.off.get() { unread(true) } else { Ok(self.items.borrow().get(account).cloned()) }
        }

        fn keep(&self, account: &str, value: &str) -> bool {
            if !self.off.get() {
                self.items.borrow_mut().insert(account.to_string(), value.as_bytes().to_vec());
            }
            !self.off.get()
        }

        fn delete(&self, account: &str) {
            if !self.off.get() {
                self.items.borrow_mut().remove(account);
            }
        }

        fn may_stop(&self) -> bool {
            true
        }
    }

    impl Service {
        fn new(test: &str) -> Self {
            let key = format!("wired_secret_test_{test}_{}", std::process::id());
            Self { key, items: RefCell::default(), off: Cell::new(false) }
        }

        fn set(&self, value: &str) {
            set_secret_in(self, &self.key, value);
        }

        fn get(&self) -> Result<Option<String>, String> {
            get_secret_in(self, &self.key)
        }

        fn get_while_off(&self) -> Result<Option<String>, String> {
            self.off.set(true);
            let got = self.get();
            self.off.set(false);
            got
        }

        fn assert_not_missing_while_off(&self) {
            let error = self.get_while_off().expect_err("read as never stored");
            assert!(error.contains("is not running"), "{error}");
            assert_eq!(self.get(), Ok(Some("the key".to_string())));
        }
    }

    impl Drop for Service {
        fn drop(&mut self) {
            delete_secret_in(self, &self.key);
        }
    }

    /// The self-hosted relay found no key while the service was not running, made a new one,
    /// and was no longer the host of its spaces.
    #[test]
    fn a_secret_the_store_took_is_not_missing_while_no_store_is_running() {
        let service = Service::new("taken");
        service.set("the key");
        service.assert_not_missing_while_off();
    }

    #[test]
    fn nor_is_one_that_an_older_version_stored_once_it_was_read() {
        let service = Service::new("older");
        service.keep(&get_secret_account_for(&service.key), "the key");
        assert_eq!(service.get(), Ok(Some("the key".to_string())));
        service.assert_not_missing_while_off();
    }

    #[test]
    fn nor_is_one_that_moved_from_its_file_to_the_store() {
        let service = Service::new("moved");
        service.off.set(true);
        service.set("the key");
        assert_eq!(service.get_while_off(), Ok(Some("the key".to_string())));
        assert_eq!(service.get(), Ok(Some("the key".to_string())));
        assert_eq!(read_secret_fallback(&service.key), None);
        service.assert_not_missing_while_off();
    }

    #[test]
    fn without_a_store_only_a_secret_that_is_gone_or_was_never_stored_is_missing() {
        let service = Service::new("gone");
        assert_eq!(service.get_while_off(), Ok(None));

        service.set("the key");
        delete_secret_in(&service, &service.key);
        assert_eq!(service.get_while_off(), Ok(None));

        // With the system's own tool, or together with the whole keyring.
        service.set("the key");
        service.items.borrow_mut().clear();
        assert_eq!(service.get(), Ok(None));
        assert_eq!(service.get_while_off(), Ok(None));
    }

    /// As on the computer that runs this in CI. (With a Secret Service: `Ok(None)`, also when
    /// it has no keyring yet.)
    #[cfg(target_os = "linux")]
    #[test]
    fn a_linux_computer_without_a_secret_service_has_no_store() {
        let key = format!("wired_secret_test_never_stored_{}", std::process::id());
        match platform::read_secret(SERVICE_NAME, &get_secret_account_for(&key)) {
            Ok(found) => assert_eq!(found, None),
            Err(e) => assert!(e.no_store, "{}", e.why),
        }
        assert_eq!(keystore_get_secret(key), Ok(None));
    }

    /// With the real Credential Manager: it takes 2560 bytes and no more.
    #[cfg(windows)]
    #[test]
    fn a_secret_too_long_for_the_store_takes_the_place_of_the_one_in_it() {
        let key = format!("wired_secret_test_too_long_{}", std::process::id());
        let long = "x".repeat(3000);
        keystore_set_secret(key.clone(), "short".to_string()).unwrap();
        keystore_set_secret(key.clone(), long.clone()).unwrap();
        let read = keystore_get_secret(key.clone());
        keystore_delete_secret(key.clone()).unwrap();
        assert_eq!(read, Ok(Some(long)));
        assert_eq!(keystore_get_secret(key), Ok(None));
    }

    #[test]
    fn the_stores_copy_comes_first() {
        assert_eq!(
            stored_secret(Ok(Some(SAVED.as_bytes().to_vec())), || true, || panic!("the file must not be read here")),
            Ok(Some(StoredSecret::InStore(SAVED.to_string())))
        );
    }
}

/// Where a new or imported identity key ends up, with a fake keychain (the
/// `store` / `read_back` closures) and a temporary app data dir. Nothing here
/// touches the real keychain, so these run anywhere.
#[cfg(test)]
mod key_file_policy_tests {
    use super::*;

    const PK: &str = "aa00000000000000000000000000000000000000000000000000000000000001";
    const HEX: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const OTHER_HEX: &[u8] = b"2222222222222222222222222222222222222222222222222222222222222222";

    fn read_back_hex() -> Option<Zeroizing<Vec<u8>>> {
        Some(Zeroizing::new(HEX.as_bytes().to_vec()))
    }

    fn never_read_back() -> Option<Zeroizing<Vec<u8>>> {
        panic!("the keychain must not be read back here (it can prompt for Touch ID)");
    }

    fn key_file(dir: &Path) -> Option<String> {
        std::fs::read_to_string(fallback_key_path_in(dir, PK)).ok()
    }

    fn confirm_backup(dir: &Path) {
        std::fs::write(backup_ack_path_in(dir, PK), b"").unwrap();
    }

    /// A data dir nothing can be written to: its parent is a file.
    fn unwritable_dir(root: &Path) -> PathBuf {
        let blocker = root.join("not_a_dir");
        std::fs::write(&blocker, b"").unwrap();
        blocker.join("data")
    }

    #[test]
    fn a_signed_build_writes_no_key_file_for_a_backed_up_key_the_keychain_verifies() {
        // An imported key: the person typed it, so they hold a copy.
        let dir = tempfile::tempdir().unwrap();
        let out = persist_identity_key_in(dir.path(), PK, HEX, true, true, || Ok(KeychainTier::Biometric), read_back_hex);
        assert_eq!(out.policy, FallbackPolicy::Drop);
        assert!(out.durable);
        assert_eq!(key_file(dir.path()), None);
        assert_eq!(read_key_tier_in(dir.path(), PK), Some(KeychainTier::Biometric));
    }

    #[test]
    fn a_signed_build_keeps_a_new_keys_file_until_a_backup_is_confirmed() {
        // A new key: the keychain took it, and nobody has confirmed a backup.
        // The read-back is skipped: it can prompt, and the file stays either way.
        let dir = tempfile::tempdir().unwrap();
        let out = persist_identity_key_in(dir.path(), PK, HEX, true, false, || Ok(KeychainTier::Biometric), never_read_back);
        assert_eq!(out.policy, FallbackPolicy::Keep(FallbackReason::BackupNotConfirmed));
        assert!(out.durable);
        assert_eq!(key_file(dir.path()).as_deref(), Some(HEX));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(fallback_key_path_in(dir.path(), PK)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn a_signed_build_keeps_an_existing_key_file_without_a_backup_tick() {
        let dir = tempfile::tempdir().unwrap();
        write_private(&fallback_key_path_in(dir.path(), PK), HEX.as_bytes()).unwrap();
        assert!(!backup_ack_path_in(dir.path(), PK).exists());

        // Storing it again (a key found in the file at launch) keeps the file,
        persist_identity_key_in(dir.path(), PK, HEX, true, false, || Ok(KeychainTier::DataProtection), read_back_hex);
        assert_eq!(key_file(dir.path()).as_deref(), Some(HEX));

        // and so does a launch that reads the key from the keychain.
        apply_fallback_policy_in(dir.path(), PK, HEX, fallback_policy(KeychainCheck::Verified, false, true));
        assert_eq!(key_file(dir.path()).as_deref(), Some(HEX));
    }

    #[test]
    fn a_launch_puts_back_a_missing_key_file_while_no_backup_is_confirmed() {
        let dir = tempfile::tempdir().unwrap();
        assert!(apply_fallback_policy_in(dir.path(), PK, HEX, fallback_policy(KeychainCheck::Verified, false, true)));
        assert_eq!(key_file(dir.path()).as_deref(), Some(HEX));
    }

    #[test]
    fn confirming_a_backup_removes_the_file_once_the_keychain_copy_reads_back() {
        let dir = tempfile::tempdir().unwrap();
        write_private(&fallback_key_path_in(dir.path(), PK), HEX.as_bytes()).unwrap();
        confirm_backup(dir.path());

        settle_after_backup_in(dir.path(), PK, HEX, true, read_back_hex);
        assert_eq!(key_file(dir.path()), None);
    }

    #[test]
    fn confirming_a_backup_keeps_the_file_when_the_keychain_copy_does_not_read_back() {
        for read_back in [None, Some(Zeroizing::new(OTHER_HEX.to_vec()))] {
            let dir = tempfile::tempdir().unwrap();
            write_private(&fallback_key_path_in(dir.path(), PK), HEX.as_bytes()).unwrap();
            confirm_backup(dir.path());

            settle_after_backup_in(dir.path(), PK, HEX, true, || read_back);
            assert_eq!(key_file(dir.path()).as_deref(), Some(HEX));
        }
    }

    #[test]
    fn confirming_a_backup_changes_nothing_unsigned_or_without_the_marker() {
        // Unsigned: the file stays whatever the keychain says, so it isn't asked.
        let dir = tempfile::tempdir().unwrap();
        write_private(&fallback_key_path_in(dir.path(), PK), HEX.as_bytes()).unwrap();
        confirm_backup(dir.path());
        settle_after_backup_in(dir.path(), PK, HEX, false, never_read_back);
        assert_eq!(key_file(dir.path()).as_deref(), Some(HEX));

        // Signed, but the marker never made it to disk: still not confirmed.
        let dir = tempfile::tempdir().unwrap();
        write_private(&fallback_key_path_in(dir.path(), PK), HEX.as_bytes()).unwrap();
        settle_after_backup_in(dir.path(), PK, HEX, true, never_read_back);
        assert_eq!(key_file(dir.path()).as_deref(), Some(HEX));
    }

    #[test]
    fn a_signed_build_keeps_an_owner_only_file_when_the_keychain_refuses_the_key() {
        for backed_up in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let out = persist_identity_key_in(
                dir.path(),
                PK,
                HEX,
                true,
                backed_up,
                || Err("errSecMissingEntitlement".to_string()),
                never_read_back,
            );
            assert_eq!(out.policy, FallbackPolicy::Keep(FallbackReason::KeychainWriteFailed));
            assert_eq!(out.tier, KeychainTier::FileOnly);
            // The file took it: the key is stored.
            assert!(out.durable);
            let path = fallback_key_path_in(dir.path(), PK);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), HEX);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            }
            assert_eq!(read_key_tier_in(dir.path(), PK), Some(KeychainTier::FileOnly));
        }
    }

    #[test]
    fn a_signed_build_keeps_the_file_when_the_read_back_differs_or_is_cancelled() {
        for read_back in [None, Some(Zeroizing::new(OTHER_HEX.to_vec()))] {
            let dir = tempfile::tempdir().unwrap();
            let out = persist_identity_key_in(dir.path(), PK, HEX, true, true, || Ok(KeychainTier::Legacy), || read_back);
            assert_eq!(out.policy, FallbackPolicy::Keep(FallbackReason::KeychainUnverified));
            assert!(out.durable);
            assert_eq!(key_file(dir.path()).as_deref(), Some(HEX));
            assert_eq!(read_key_tier_in(dir.path(), PK), Some(KeychainTier::Legacy));
        }
    }

    #[test]
    fn an_unsigned_build_always_keeps_the_file_and_never_reads_back() {
        for backed_up in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let out =
                persist_identity_key_in(dir.path(), PK, HEX, false, backed_up, || Ok(KeychainTier::Biometric), never_read_back);
            assert_eq!(out.policy, FallbackPolicy::Keep(FallbackReason::UnsignedBuild));
            assert!(out.durable);
            assert_eq!(key_file(dir.path()).as_deref(), Some(HEX));

            // A keychain read at launch doesn't remove it either.
            apply_fallback_policy_in(dir.path(), PK, HEX, fallback_policy(KeychainCheck::Verified, backed_up, false));
            assert_eq!(key_file(dir.path()).as_deref(), Some(HEX));
        }
    }

    /// The login screen offers what this returns. A key file is an account
    /// whether or not the saved list still names it.
    #[test]
    fn key_files_on_disk_name_their_accounts() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let other = "bb00000000000000000000000000000000000000000000000000000000000002";
        // Its own account, so that it is its own file on a file system that
        // ignores case too.
        let shouting = "CC00000000000000000000000000000000000000000000000000000000000003";
        for name in [
            format!("nostr_pk_{PK}.key"),
            // Another instance's key, a half-written file, and files that are not keys.
            format!("nostr_pk_{other}_2.key"),
            format!("nostr_pk_{PK}.key.tmp"),
            format!("nostr_pk_{shouting}.key"),
            "nostr_pk_short.key".to_string(),
            format!("nostr_backup_ack_{PK}"),
            "account_list.json".to_string(),
        ] {
            std::fs::write(dir.join(name), HEX).unwrap();
        }

        assert_eq!(pubkeys_with_key_files_in(dir, ""), vec![PK.to_string()]);
        assert_eq!(pubkeys_with_key_files_in(dir, "_2"), vec![other.to_string()]);
        assert!(pubkeys_with_key_files_in(&dir.join("missing"), "").is_empty());
    }

    #[test]
    fn removing_a_key_file_takes_a_leftover_temp_file_with_it() {
        let tmp = tempfile::tempdir().unwrap();
        let path = fallback_key_path_in(tmp.path(), PK);
        std::fs::write(&path, HEX).unwrap();
        std::fs::write(private_tmp_path(&path), HEX).unwrap();

        remove_private_file(&path);
        assert!(!path.exists());
        assert!(!private_tmp_path(&path).exists(), "the key outlived its deletion in a temp file");

        // Dropping the file under the policy clears a temp file even when the
        // file itself is already gone.
        std::fs::write(private_tmp_path(&path), HEX).unwrap();
        assert!(!apply_fallback_policy_in(tmp.path(), PK, HEX, FallbackPolicy::Drop));
        assert!(!private_tmp_path(&path).exists());
    }

    /// A launch where the credential store could not be written records
    /// `file_only`. Once the store gives the key back, that record is wrong.
    #[test]
    fn a_key_the_keychain_gave_back_is_no_longer_recorded_as_file_only() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();

        record_key_tier_in(dir, PK, KeychainTier::FileOnly);
        correct_stale_tier_in(dir, PK, Some(KeychainTier::OsStore));
        assert_eq!(read_key_tier_in(dir, PK), Some(KeychainTier::OsStore));

        // macOS: a read does not say which tier answered, so nothing is claimed.
        record_key_tier_in(dir, PK, KeychainTier::FileOnly);
        correct_stale_tier_in(dir, PK, None);
        assert_eq!(read_key_tier_in(dir, PK), None);

        // A record that is not `file_only` is what the last write found: kept.
        for tier in [KeychainTier::Biometric, KeychainTier::DataProtection, KeychainTier::Legacy] {
            record_key_tier_in(dir, PK, tier);
            correct_stale_tier_in(dir, PK, None);
            correct_stale_tier_in(dir, PK, Some(KeychainTier::OsStore));
            assert_eq!(read_key_tier_in(dir, PK), Some(tier));
        }
    }

    #[test]
    fn a_key_file_the_saved_list_lost_is_still_offered() {
        let (a, b, c) = ("a".repeat(64), "b".repeat(64), "c".repeat(64));

        assert_eq!(known_accounts(vec![b.clone()], vec![a.clone(), b.clone()]), vec![b.clone(), a.clone()]);
        assert_eq!(known_accounts(Vec::new(), vec![c.clone()]), vec![c.clone()]);
        // A listed account with no file (a signed build, backup confirmed) stays listed.
        assert_eq!(known_accounts(vec![a.clone()], Vec::new()), vec![a]);
    }

    /// Generate and import turn this into an error: an account whose key no
    /// store holds would work until the app closes and then be gone.
    #[test]
    fn a_key_that_no_store_took_is_not_durable() {
        for signed in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let dir = unwritable_dir(root.path());
            let out = persist_identity_key_in(&dir, PK, HEX, signed, false, || Err("keychain locked".to_string()), never_read_back);
            assert!(!out.durable, "signed={signed}");
        }
    }

    /// With no file to vouch for the key, the keychain copy is all there is, so
    /// it is read back even where that is otherwise skipped.
    #[test]
    fn a_key_only_the_keychain_took_is_durable_once_it_reads_back() {
        for signed in [false, true] {
            for backed_up in [false, true] {
                let root = tempfile::tempdir().unwrap();
                let dir = unwritable_dir(root.path());
                let stored = persist_identity_key_in(&dir, PK, HEX, signed, backed_up, || Ok(KeychainTier::Legacy), read_back_hex);
                assert!(stored.durable, "signed={signed} backed_up={backed_up}");

                let lost = persist_identity_key_in(&dir, PK, HEX, signed, backed_up, || Ok(KeychainTier::Legacy), || None);
                assert!(!lost.durable, "signed={signed} backed_up={backed_up}");

                let wrong = persist_identity_key_in(&dir, PK, HEX, signed, backed_up, || Ok(KeychainTier::Legacy), || {
                    Some(Zeroizing::new(OTHER_HEX.to_vec()))
                });
                assert!(!wrong.durable, "signed={signed} backed_up={backed_up}");
            }
        }
    }

    #[test]
    fn the_old_single_key_copies_go_only_once_the_new_copy_is_durable() {
        use std::cell::Cell;
        let pubkey = compute_pubkey(&parse_hex_secret_key(HEX).unwrap());
        for durable in [false, true] {
            let removed = Cell::new(false);
            let migrated = migrate_legacy_key_with(
                || Some(Zeroizing::new(HEX.to_string())),
                |pk, hex| {
                    assert_eq!((pk, hex), (pubkey.as_str(), HEX));
                    durable
                },
                || removed.set(true),
            );
            // The key is usable this session either way.
            assert_eq!(migrated.map(|(pk, _)| pk), Some(pubkey.clone()));
            assert_eq!(removed.get(), durable);
        }
        // Nothing to migrate: nothing is stored and nothing is removed.
        let nothing = migrate_legacy_key_with(|| None, |_, _| panic!("stored"), || panic!("removed"));
        assert!(nothing.is_none());
    }

    #[test]
    fn the_fallback_reason_says_why_the_file_exists() {
        // (file present, signed build, backup confirmed, keychain tier)
        assert_eq!(fallback_reason_for(false, true, false, Some(KeychainTier::Biometric)), None);
        assert_eq!(fallback_reason_for(false, false, false, None), None);
        for backed_up in [false, true] {
            assert_eq!(
                fallback_reason_for(true, false, backed_up, Some(KeychainTier::Biometric)),
                Some(FallbackReason::UnsignedBuild)
            );
            assert_eq!(
                fallback_reason_for(true, true, backed_up, Some(KeychainTier::FileOnly)),
                Some(FallbackReason::KeychainWriteFailed)
            );
        }
        // The keychain has it and no backup is confirmed: the file is the safety net.
        for tier in [Some(KeychainTier::Biometric), None] {
            assert_eq!(fallback_reason_for(true, true, false, tier), Some(FallbackReason::BackupNotConfirmed));
        }
        // Backup confirmed and the file is still there: the keychain copy never read back.
        for tier in [Some(KeychainTier::Biometric), None] {
            assert_eq!(fallback_reason_for(true, true, true, tier), Some(FallbackReason::KeychainUnverified));
        }
    }

    // ─── Removing a key: Log Out → "also remove", Settings → Delete Key ───

    const OTHER: &str = "2222222222222222222222222222222222222222222222222222222222222222";

    fn account_of(hex: &str) -> String {
        compute_pubkey(&parse_hex_secret_key(hex).unwrap())
    }

    /// What a key that has been in use leaves under the data dir.
    fn stored_account(dir: &Path, pubkey: &str, hex: &str) {
        let key = fallback_key_path_in(dir, pubkey);
        std::fs::write(&key, hex).unwrap();
        std::fs::write(private_tmp_path(&key), hex).unwrap();
        std::fs::write(backup_ack_path_in(dir, pubkey), b"").unwrap();
        record_key_tier_in(dir, pubkey, KeychainTier::OsStore);
    }

    /// The OS store, asked to give up every copy of the key.
    fn store_gave_it_up() -> StoreRemoval {
        StoreRemoval::Gone
    }

    fn store_kept_it() -> StoreRemoval {
        StoreRemoval::Kept("the system keychain still holds it".to_string())
    }

    fn store_out_of_reach(why: &'static str) -> impl FnOnce() -> StoreRemoval {
        move || StoreRemoval::Unreachable(why.to_string())
    }

    #[test]
    fn a_removed_key_leaves_no_copy_and_the_account_is_no_longer_offered() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let (gone, kept) = (account_of(HEX), account_of(OTHER));
        stored_account(dir, &gone, HEX);
        stored_account(dir, &kept, OTHER);
        // The single-key-era file still holds the same key.
        std::fs::write(legacy_fallback_key_path_in(dir), HEX).unwrap();
        write_account_list_file_in(dir, &[gone.clone(), kept.clone()]).unwrap();
        assert_eq!(accounts_offered_in(dir, Vec::new), vec![gone.clone(), kept.clone()]);

        remove_account_key_in(dir, &gone, store_gave_it_up).expect("the key is removed");

        let key = fallback_key_path_in(dir, &gone);
        for left in [
            key.clone(),
            private_tmp_path(&key),
            backup_ack_path_in(dir, &gone),
            key_tier_path_in(dir, &gone),
            legacy_fallback_key_path_in(dir),
        ] {
            assert!(!left.exists(), "left behind: {left:?}");
        }
        // Neither the saved list nor the scan for key files brings it back,
        // and a keychain copy of the list is not consulted while the file is there.
        assert_eq!(accounts_offered_in(dir, Vec::new), vec![kept.clone()]);
        assert_eq!(accounts_offered_in(dir, || vec![gone.clone()]), vec![kept.clone()]);

        // The other account is as it was.
        assert_eq!(std::fs::read_to_string(fallback_key_path_in(dir, &kept)).unwrap(), OTHER);
        assert!(backup_ack_path_in(dir, &kept).exists());
        assert_eq!(read_key_tier_in(dir, &kept), Some(KeychainTier::OsStore));
    }

    /// "Removed" is only said when it is true. With a copy still in the OS
    /// store, nothing else is touched: the account goes on working.
    #[test]
    fn a_key_the_os_store_still_holds_is_not_called_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let pubkey = account_of(HEX);
        stored_account(dir, &pubkey, HEX);
        write_account_list_file_in(dir, &[pubkey.clone()]).unwrap();

        // The single-key-era file is a copy too, and it is not touched either.
        std::fs::write(legacy_fallback_key_path_in(dir), HEX).unwrap();

        let err = remove_account_key_in(dir, &pubkey, store_kept_it).unwrap_err();
        assert_eq!(err, "the system keychain still holds it");

        assert_eq!(std::fs::read_to_string(legacy_fallback_key_path_in(dir)).unwrap(), HEX);

        assert_eq!(std::fs::read_to_string(fallback_key_path_in(dir, &pubkey)).unwrap(), HEX);
        assert!(backup_ack_path_in(dir, &pubkey).exists());
        assert_eq!(read_key_tier_in(dir, &pubkey), Some(KeychainTier::OsStore));
        assert_eq!(accounts_offered_in(dir, Vec::new), vec![pubkey]);
    }

    /// A store that cannot be reached may still hold the key. The one case
    /// where it cannot: the key was recorded as never having gone into it.
    #[test]
    fn a_store_that_cannot_be_reached_stops_the_removal_unless_the_key_was_only_ever_a_file() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let pubkey = account_of(HEX);
        stored_account(dir, &pubkey, HEX);
        let key = fallback_key_path_in(dir, &pubkey);

        let err = remove_account_key_in(dir, &pubkey, store_out_of_reach("locked collection")).unwrap_err();
        assert!(err.contains("locked collection"), "{err}");
        assert_eq!(std::fs::read_to_string(&key).unwrap(), HEX);
        assert!(backup_ack_path_in(dir, &pubkey).exists());

        record_key_tier_in(dir, &pubkey, KeychainTier::FileOnly);
        remove_account_key_in(dir, &pubkey, store_out_of_reach("no secret service")).expect("file-only key");
        assert!(!key.exists());
        assert!(!backup_ack_path_in(dir, &pubkey).exists());
    }

    /// "Only ever in its file" has to stay true for the removal above to lean
    /// on it. A launch where the store could not be written (locked, not
    /// running) must not replace the record of a store that took the key
    /// earlier: its copy is still there, and removing the key has to wait for it.
    #[test]
    fn a_failed_write_does_not_forget_that_the_store_took_the_key_before() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let pubkey = account_of(HEX);
        persist_identity_key_in(dir, &pubkey, HEX, false, false, || Ok(KeychainTier::OsStore), never_read_back);
        assert_eq!(read_key_tier_in(dir, &pubkey), Some(KeychainTier::OsStore));

        let later = persist_identity_key_in(
            dir,
            &pubkey,
            HEX,
            false,
            false,
            || Err("locked collection".to_string()),
            never_read_back,
        );
        assert!(later.durable, "the file still has it");
        assert_eq!(read_key_tier_in(dir, &pubkey), Some(KeychainTier::OsStore));

        let err = remove_account_key_in(dir, &pubkey, store_out_of_reach("locked collection")).unwrap_err();
        assert!(err.contains("could not be reached"), "{err}");
        assert_eq!(std::fs::read_to_string(fallback_key_path_in(dir, &pubkey)).unwrap(), HEX);
    }

    #[test]
    fn a_key_file_that_will_not_go_is_reported_and_its_records_stay() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let pubkey = account_of(HEX);
        // A directory with something in it, where the key file would be:
        // removing it as a file fails on every platform.
        let key = fallback_key_path_in(dir, &pubkey);
        std::fs::create_dir(&key).unwrap();
        std::fs::write(key.join("in_the_way"), b"").unwrap();
        std::fs::write(backup_ack_path_in(dir, &pubkey), b"").unwrap();
        write_account_list_file_in(dir, &[pubkey.clone()]).unwrap();

        let err = remove_account_key_in(dir, &pubkey, store_gave_it_up).unwrap_err();
        assert!(err.contains("key file"), "{err}");
        assert!(backup_ack_path_in(dir, &pubkey).exists());
        assert_eq!(read_account_list_file_in(dir), Some(vec![pubkey]));
    }

    /// The single-key-era file holds one key, for whichever account had this
    /// app first. Another account's removal must not take it.
    #[test]
    fn the_old_single_key_file_goes_only_with_its_own_account() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let pubkey = account_of(HEX);
        stored_account(dir, &pubkey, HEX);
        std::fs::write(legacy_fallback_key_path_in(dir), OTHER).unwrap();

        remove_account_key_in(dir, &pubkey, store_gave_it_up).expect("the key is removed");
        assert_eq!(std::fs::read_to_string(legacy_fallback_key_path_in(dir)).unwrap(), OTHER);

        assert!(legacy_key_is_for(&pubkey, Some(Zeroizing::new(HEX.to_string()))));
        assert!(!legacy_key_is_for(&pubkey, Some(Zeroizing::new(OTHER.to_string()))));
        assert!(!legacy_key_is_for(&pubkey, Some(Zeroizing::new("not a key".to_string()))));
        assert!(!legacy_key_is_for(&pubkey, None));
    }

    /// The older copy goes before the account's own file: if it will not go,
    /// the file the app signs in from is still there.
    #[cfg(unix)]
    #[test]
    fn an_old_single_key_file_that_will_not_go_leaves_the_account_usable() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let pubkey = account_of(HEX);
        stored_account(dir, &pubkey, HEX);
        std::fs::write(legacy_fallback_key_path_in(dir), HEX).unwrap();

        // A directory nothing can be removed from.
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let read_only = std::fs::write(dir.join("probe"), b"").is_err();
        let outcome = remove_account_key_in(dir, &pubkey, store_gave_it_up);
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        if !read_only {
            // Running as a user the permission does not bind (root).
            return;
        }

        assert_eq!(outcome.unwrap_err(), "an older key file could not be removed");
        assert_eq!(std::fs::read_to_string(fallback_key_path_in(dir, &pubkey)).unwrap(), HEX);
        assert!(backup_ack_path_in(dir, &pubkey).exists());
        assert_eq!(read_key_tier_in(dir, &pubkey), Some(KeychainTier::OsStore));
    }

    /// The single-key-era keychain item: it goes with the account whose key
    /// it holds, stays for any other, and one that is there but cannot be read
    /// may be this key, so it is not passed over.
    #[test]
    fn the_old_single_key_keychain_item_is_judged_by_whose_key_it_holds() {
        let pubkey = account_of(HEX);
        let held = |hex: &str| Some(Zeroizing::new(hex.to_string()));

        assert_eq!(legacy_item_for_removal(&pubkey, false, None), LegacyItem::Leave);
        assert_eq!(legacy_item_for_removal(&pubkey, true, held(HEX)), LegacyItem::Delete);
        assert_eq!(legacy_item_for_removal(&pubkey, true, held(OTHER)), LegacyItem::Leave);
        assert_eq!(legacy_item_for_removal(&pubkey, true, held("not a key")), LegacyItem::Leave);
        assert_eq!(legacy_item_for_removal(&pubkey, true, None), LegacyItem::Unknown);
    }

    /// With no list file (it was lost, or never written), the keychain copy of
    /// the list is what is offered, plus any key file on disk.
    #[test]
    fn the_offered_accounts_fall_back_to_the_keychain_list_when_the_file_is_missing() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let (listed, on_disk) = (account_of(HEX), account_of(OTHER));
        std::fs::write(fallback_key_path_in(dir, &on_disk), OTHER).unwrap();

        assert_eq!(accounts_offered_in(dir, || vec![listed.clone()]), vec![listed, on_disk]);
    }
}

/// Commands that build keychain account names and file paths from a pubkey
/// the webview sends.
#[cfg(test)]
mod pubkey_argument_tests {
    use super::*;

    #[test]
    fn only_a_lowercase_hex_pubkey_is_accepted() {
        assert!(validate_pubkey(&"a1".repeat(32)).is_ok());
        for bad in [
            String::new(),
            "a".repeat(63),
            "a".repeat(65),
            "A".repeat(64),
            format!("../{}", "a".repeat(61)),
            format!("{}/", "a".repeat(63)),
            format!("{}\0", "a".repeat(63)),
            format!("{}g", "a".repeat(63)),
        ] {
            assert!(validate_pubkey(&bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn the_commands_reject_anything_else_before_touching_storage() {
        // Each fails on validation alone, so this is safe to run anywhere.
        for bad in ["../../outside", "", "nostr_account_list"] {
            assert!(removal_target(Some(bad.to_string()), None).is_err(), "{bad:?}");
            assert!(keystore_backup_status(Some(bad.to_string())).is_err(), "{bad:?}");
        }
    }
}

/// A stored key is used only if it is this account's key, whichever store it
/// came from.
#[cfg(test)]
mod key_source_tests {
    use super::*;

    const HEX: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const OTHER_HEX: &str = "2222222222222222222222222222222222222222222222222222222222222222";

    fn account() -> String {
        compute_pubkey(&parse_hex_secret_key(HEX).unwrap())
    }

    fn holds(content: &'static [u8]) -> KeyRead<'static> {
        Box::new(move || Ok(Some(Zeroizing::new(content.to_vec()))))
    }

    fn empty() -> KeyRead<'static> {
        Box::new(|| Ok(None))
    }

    fn never_read(source: &'static str) -> KeyRead<'static> {
        Box::new(move || panic!("the {source} must not be read here"))
    }

    #[test]
    fn a_store_holding_another_accounts_key_is_passed_over() {
        let pk = account();
        // The Data Protection item is missing; the legacy keychain holds some
        // other key under this account's name; the file has the right one.
        let found = first_key_for_account(
            &pk,
            [
                (KeySource::Keychain, empty()),
                (KeySource::LegacyKeychain, holds(OTHER_HEX.as_bytes())),
                (KeySource::File, holds(HEX.as_bytes())),
            ],
        )
        .unwrap()
        .expect("the file's key");
        assert_eq!(found.0, KeySource::File);
        assert_eq!(compute_pubkey(&found.1), pk);
        assert_eq!(found.2.as_str(), HEX);
    }

    /// Linux with no Secret Service running, a locked collection, a Credential
    /// Manager error: the key file is the copy that is left, and it was never
    /// read, so the account could not be opened although its key was on disk.
    #[test]
    fn a_credential_store_that_cannot_be_reached_does_not_hide_the_key_file() {
        let pk = account();
        let found = first_key_for_account(
            &pk,
            [
                (
                    KeySource::Keychain,
                    Box::new(|| os_store_read_for_lookup(Err("no secret service".to_string()), false)) as KeyRead,
                ),
                (KeySource::File, holds(HEX.as_bytes())),
            ],
        )
        .expect("an unreachable store is not the end of the lookup")
        .expect("the file's key");
        assert_eq!(found.0, KeySource::File);
        assert_eq!(compute_pubkey(&found.1), pk);
    }

    /// macOS reports one failure, a dismissed Touch ID prompt. Going on to the
    /// next store there would ask again or walk around the prompt.
    #[test]
    fn a_dismissed_prompt_still_ends_the_lookup() {
        let pk = account();
        let result = first_key_for_account(
            &pk,
            [
                (
                    KeySource::Keychain,
                    Box::new(|| os_store_read_for_lookup(Err("Authentication cancelled".to_string()), true)) as KeyRead,
                ),
                (KeySource::File, never_read("key file")),
            ],
        );
        assert_eq!(result.err().as_deref(), Some("Authentication cancelled"));
    }

    /// "No key found" sends people off to import or generate another key.
    /// When the store could not be read, the key may still be in it.
    #[test]
    fn an_unreadable_store_is_not_reported_as_a_missing_key() {
        let pk = account();
        let missing = no_key_error(&pk, None);
        assert_eq!(missing, format!("No key found for account {}", &pk[..12]));

        let unreadable = no_key_error(&pk, Some("no secret service"));
        assert!(!unreadable.contains("No key found"), "{unreadable}");
        assert!(unreadable.contains("no secret service"), "{unreadable}");
        assert!(unreadable.contains("may still be in the keychain"), "{unreadable}");
        assert!(!unreadable.contains(&pk[12..]), "only the short form of the account is shown");
    }

    /// A logout that keeps the key stored must still take the in-memory copy:
    /// with it still cached, signing back in would skip the keystore, and with it
    /// Touch ID, for as long as the app runs.
    #[test]
    fn logging_an_account_out_forgets_its_key_and_only_its_key() {
        let key = |hex: &str| parse_hex_secret_key(hex).unwrap();
        let (me, other) = (account(), compute_pubkey(&key(OTHER_HEX)));
        let filled = || Some(HashMap::from([(me.clone(), key(HEX)), (other.clone(), key(OTHER_HEX))]));

        // The active account logs out: its key and the active marker go.
        let (mut cache, mut active) = (filled(), Some(me.clone()));
        forget_cached_keys(&mut cache, &mut active, Some(&me));
        let left = cache.as_ref().unwrap();
        assert!(!left.contains_key(&me));
        assert!(left.contains_key(&other));
        assert_eq!(active, None);

        // A background account logs out: the active account is untouched.
        let (mut cache, mut active) = (filled(), Some(me.clone()));
        forget_cached_keys(&mut cache, &mut active, Some(&other));
        assert!(cache.as_ref().unwrap().contains_key(&me));
        assert!(!cache.as_ref().unwrap().contains_key(&other));
        assert_eq!(active.as_deref(), Some(me.as_str()));

        // A full logout: nothing is left in memory.
        let (mut cache, mut active) = (filled(), Some(me.clone()));
        forget_cached_keys(&mut cache, &mut active, None);
        assert!(cache.is_none());
        assert_eq!(active, None);

        // Nothing cached, an unknown account: nothing to do, nothing breaks.
        let (mut cache, mut active) = (None, None);
        forget_cached_keys(&mut cache, &mut active, Some(&me));
        forget_cached_keys(&mut cache, &mut active, None);
        assert!(cache.is_none() && active.is_none());
    }

    #[test]
    fn a_store_that_answers_is_passed_through_as_it_is() {
        for stops in [true, false] {
            assert!(os_store_read_for_lookup(Ok(None), stops).unwrap().is_none());
            let found = os_store_read_for_lookup(Ok(Some(HEX.as_bytes().to_vec())), stops).unwrap();
            assert_eq!(found.expect("the stored bytes").as_slice(), HEX.as_bytes());
        }
    }

    #[test]
    fn no_key_is_better_than_another_accounts_key() {
        let pk = account();
        for source in [KeySource::Keychain, KeySource::LegacyKeychain, KeySource::File] {
            let found = first_key_for_account(&pk, [(source, holds(OTHER_HEX.as_bytes()))]).unwrap();
            assert!(found.is_none(), "{source:?} gave back a key that is not this account's");
        }
    }

    #[test]
    fn a_damaged_item_does_not_hide_a_good_copy() {
        let pk = account();
        for damaged in [&b"not a key"[..], &b"\xff\xfe\x00"[..], &b""[..]] {
            let found = first_key_for_account(
                &pk,
                [(KeySource::Keychain, holds(damaged)), (KeySource::File, holds(HEX.as_bytes()))],
            )
            .unwrap()
            .expect("the file's key");
            assert_eq!(found.0, KeySource::File);
        }
    }

    #[test]
    fn the_first_store_with_the_key_wins_and_the_rest_are_left_alone() {
        let pk = account();
        let found = first_key_for_account(
            &pk,
            [
                (KeySource::Keychain, holds(HEX.as_bytes())),
                (KeySource::LegacyKeychain, never_read("legacy keychain")),
                (KeySource::File, never_read("key file")),
            ],
        )
        .unwrap()
        .expect("the keychain's key");
        assert_eq!(found.0, KeySource::Keychain);
    }

    #[test]
    fn a_dismissed_keychain_prompt_ends_the_lookup() {
        let pk = account();
        let result = first_key_for_account(
            &pk,
            [
                (
                    KeySource::Keychain,
                    Box::new(|| Err("Authentication cancelled".to_string())) as KeyRead,
                ),
                (KeySource::LegacyKeychain, never_read("legacy keychain")),
                (KeySource::File, never_read("key file")),
            ],
        );
        assert_eq!(result.map(|_| ()), Err("Authentication cancelled".to_string()));
    }
}

/// Which keychain tier a key landed in is recorded, reported, and never lost
/// silently.
#[cfg(test)]
mod keychain_tier_tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn the_first_tier_that_takes_the_key_is_reported() {
        let tried = RefCell::new(Vec::new());
        let attempt = |tier: KeychainTier, ok: bool| -> (KeychainTier, Box<dyn FnOnce() -> Result<(), &'static str> + '_>) {
            let tried = &tried;
            (
                tier,
                Box::new(move || {
                    tried.borrow_mut().push(tier);
                    if ok { Ok(()) } else { Err("refused") }
                }),
            )
        };

        let landed = store_in_first_tier([
            attempt(KeychainTier::Biometric, false),
            attempt(KeychainTier::DataProtection, true),
            attempt(KeychainTier::Legacy, true),
        ]);
        assert_eq!(landed, Ok(KeychainTier::DataProtection));
        // Stops at the first success: the legacy keychain is never written.
        assert_eq!(*tried.borrow(), vec![KeychainTier::Biometric, KeychainTier::DataProtection]);

        assert_eq!(
            store_in_first_tier([attempt(KeychainTier::Biometric, true), attempt(KeychainTier::Legacy, true)]),
            Ok(KeychainTier::Biometric)
        );
        assert_eq!(
            store_in_first_tier([attempt(KeychainTier::Biometric, false), attempt(KeychainTier::Legacy, false)]),
            Err(vec!["refused", "refused"])
        );
    }

    #[test]
    fn the_tier_record_roundtrips_per_account() {
        let dir = tempfile::tempdir().unwrap();
        for tier in [
            KeychainTier::Biometric,
            KeychainTier::DataProtection,
            KeychainTier::Legacy,
            KeychainTier::OsStore,
            KeychainTier::FileOnly,
        ] {
            assert_eq!(KeychainTier::parse(tier.as_str()), Some(tier));
            record_key_tier_in(dir.path(), "aa", tier);
            assert_eq!(read_key_tier_in(dir.path(), "aa"), Some(tier));
        }
        assert_eq!(read_key_tier_in(dir.path(), "bb"), None);
        std::fs::write(key_tier_path_in(dir.path(), "cc"), "touch_id_probably").unwrap();
        assert_eq!(read_key_tier_in(dir.path(), "cc"), None);
    }

    #[test]
    fn tiers_and_reasons_serialize_as_the_names_the_ui_reads() {
        let names: Vec<_> = [
            KeychainTier::Biometric,
            KeychainTier::DataProtection,
            KeychainTier::Legacy,
            KeychainTier::OsStore,
            KeychainTier::FileOnly,
        ]
        .iter()
        .map(|t| serde_json::to_value(t).unwrap())
        .collect();
        assert_eq!(
            names,
            ["biometric", "data_protection", "legacy", "os_store", "file_only"].map(serde_json::Value::from)
        );
        let reasons: Vec<_> = [
            FallbackReason::UnsignedBuild,
            FallbackReason::KeychainWriteFailed,
            FallbackReason::KeychainUnverified,
            FallbackReason::BackupNotConfirmed,
        ]
        .iter()
        .map(|r| serde_json::to_value(r).unwrap())
        .collect();
        assert_eq!(
            reasons,
            ["unsigned_build", "keychain_write_failed", "keychain_unverified", "backup_not_confirmed"]
                .map(serde_json::Value::from)
        );
    }

    /// Compiles against the old `BackupStatus` too: there the two fields are
    /// missing, so the UI could not tell where the key lives or why a
    /// plaintext copy exists.
    #[test]
    fn backup_status_reports_the_tier_and_why_a_file_exists() {
        // An account with nothing on disk: both fields present, both null.
        let pk = "00000000000000000000000000000000000000000000000000000000000000f1";
        let status = serde_json::to_value(backup_status_for(pk)).unwrap();
        let fields = status.as_object().unwrap();
        assert!(fields.contains_key("keychainTier"), "{status}");
        assert!(fields.contains_key("fallbackReason"), "{status}");
        assert_eq!(fields["keychainTier"], serde_json::Value::Null);
        assert_eq!(fields["fallbackReason"], serde_json::Value::Null);
    }
}

/// A key that has not been unlocked in this run is removed only after the
/// device owner passed the system check, made in the same call as the removal.
#[cfg(test)]
mod removal_check_tests {
    use super::*;
    use crate::os_auth::OsAuthOutcome;
    use std::cell::RefCell;

    const HEX: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const OTHER: &str = "2222222222222222222222222222222222222222222222222222222222222222";

    fn account_of(hex: &str) -> String {
        compute_pubkey(&parse_hex_secret_key(hex).unwrap())
    }

    /// What a key that has been in use leaves under the data dir.
    fn stored_account(dir: &Path, pubkey: &str, hex: &str) {
        let key = fallback_key_path_in(dir, pubkey);
        std::fs::write(&key, hex).unwrap();
        std::fs::write(backup_ack_path_in(dir, pubkey), b"").unwrap();
        record_key_tier_in(dir, pubkey, KeychainTier::OsStore);
    }

    /// Two stored accounts, the first of which also has the single-key-era file.
    fn two_accounts(dir: &Path) -> (String, String) {
        let (mine, other) = (account_of(HEX), account_of(OTHER));
        stored_account(dir, &mine, HEX);
        stored_account(dir, &other, OTHER);
        std::fs::write(legacy_fallback_key_path_in(dir), HEX).unwrap();
        write_account_list_file_in(dir, &[mine.clone(), other.clone()]).unwrap();
        (mine, other)
    }

    /// Every file under the data dir with what it holds.
    fn everything_in(dir: &Path) -> Vec<(String, Vec<u8>)> {
        let mut files: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .map(|path| (path.file_name().unwrap().to_string_lossy().into_owned(), std::fs::read(&path).unwrap()))
            .collect();
        files.sort();
        files
    }

    /// Removes `pubkey` the way the command does, with a store that gives the
    /// key up when asked. Returns the result and the order things were asked in.
    fn remove(dir: &Path, pubkey: &str, unlocked: bool, answer: Option<OsAuthOutcome>) -> (Result<(), String>, Vec<&'static str>) {
        let asked = RefCell::new(Vec::new());
        let result = remove_after_check(
            unlocked,
            || {
                asked.borrow_mut().push("system check");
                answer.expect("the system check was asked for a key that is unlocked")
            },
            || {
                remove_account_key_in(dir, pubkey, || {
                    asked.borrow_mut().push("store");
                    StoreRemoval::Gone
                })
            },
        );
        (result, asked.into_inner())
    }

    #[test]
    fn a_check_that_is_not_passed_removes_nothing_and_touches_no_record() {
        for (denied, says) in [
            (OsAuthOutcome::Cancelled, "cancelled"),
            (OsAuthOutcome::Failed("too many attempts".into()), "too many attempts"),
            (OsAuthOutcome::Failed("the request timed out".into()), "timed out"),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path();
            let (mine, other) = two_accounts(dir);
            let before = everything_in(dir);

            let (result, asked) = remove(dir, &mine, false, Some(denied.clone()));

            let err = result.expect_err("a key was removed without the check passing");
            assert!(err.contains(says), "{denied:?}: {err}");
            // The store was never asked to give the key up.
            assert_eq!(asked, ["system check"], "{denied:?}");
            assert_eq!(everything_in(dir), before, "{denied:?}");
            assert_eq!(accounts_offered_in(dir, Vec::new), vec![mine, other], "{denied:?}");
        }
    }

    #[test]
    fn a_passed_check_removes_the_key_and_the_account_is_not_offered_again() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let (mine, other) = two_accounts(dir);

        let (result, asked) = remove(dir, &mine, false, Some(OsAuthOutcome::Verified));

        result.expect("the key is removed");
        // The check comes first, and the removal after it in the same call.
        assert_eq!(asked, ["system check", "store"]);
        let key = fallback_key_path_in(dir, &mine);
        for left in [key, backup_ack_path_in(dir, &mine), key_tier_path_in(dir, &mine), legacy_fallback_key_path_in(dir)] {
            assert!(!left.exists(), "left behind: {left:?}");
        }
        assert_eq!(accounts_offered_in(dir, Vec::new), vec![other.clone()]);
        assert_eq!(accounts_offered_in(dir, || vec![mine.clone()]), vec![other.clone()]);
        // The other account is as it was.
        assert_eq!(std::fs::read_to_string(fallback_key_path_in(dir, &other)).unwrap(), OTHER);
        assert!(backup_ack_path_in(dir, &other).exists());
    }

    /// The owner's decision: where the computer cannot authenticate anyone
    /// (signing in asks for nothing there either), the dialog's warning is the
    /// check, and the removal goes ahead in the same call.
    #[test]
    fn where_the_computer_has_no_way_to_check_the_removal_goes_ahead() {
        for why in ["no OS authentication API on this platform", "Windows Hello is not set up (2)", "this Mac has no login password (-5)"] {
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path();
            let (mine, other) = two_accounts(dir);

            let (result, asked) = remove(dir, &mine, false, Some(OsAuthOutcome::NoWayToCheck(why.into())));

            result.unwrap_or_else(|err| panic!("{why}: not removed: {err}"));
            assert_eq!(asked, ["system check", "store"], "{why}");
            assert!(!fallback_key_path_in(dir, &mine).exists(), "{why}");
            assert_eq!(accounts_offered_in(dir, Vec::new), vec![other], "{why}");
        }
    }

    /// A check that exists but could not be asked is not "no check": the
    /// computer may well have Hello or a password. Nothing goes, and the
    /// person is told to try again.
    #[test]
    fn a_check_that_could_not_be_asked_removes_nothing_and_says_to_try_again() {
        for why in ["Windows Hello is busy (4)", "Windows Hello availability check failed: 0x80004005", "the session cannot show a prompt (-1004)"] {
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path();
            let (mine, other) = two_accounts(dir);
            let before = everything_in(dir);

            let (result, asked) = remove(dir, &mine, false, Some(OsAuthOutcome::CouldNotAsk(why.into())));

            let err = result.expect_err("a key was removed when the check could not be asked");
            assert_eq!(err, REMOVAL_CHECK_NOT_NOW, "{why}");
            assert!(err.contains("try again"), "{err}");
            assert_eq!(asked, ["system check"], "{why}");
            assert_eq!(everything_in(dir), before, "{why}");
            assert_eq!(accounts_offered_in(dir, Vec::new), vec![mine, other], "{why}");
        }
    }

    /// Logout's "also remove the key" and Delete Key: the account is signed
    /// in, its key was unlocked to get there, and nothing more is asked.
    #[test]
    fn a_key_unlocked_in_this_run_is_removed_without_a_second_check() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let (mine, other) = two_accounts(dir);

        let (result, asked) = remove(dir, &mine, true, None);

        result.expect("the key is removed");
        assert_eq!(asked, ["store"]);
        assert_eq!(accounts_offered_in(dir, Vec::new), vec![other]);
    }

    /// The store saying no still counts after a passed check.
    #[test]
    fn a_passed_check_does_not_make_a_key_the_store_kept_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let (mine, _) = two_accounts(dir);
        let before = everything_in(dir);

        let result = remove_after_check(
            false,
            || OsAuthOutcome::Verified,
            || remove_account_key_in(dir, &mine, || StoreRemoval::Kept("the system keychain still holds it".into())),
        );

        assert_eq!(result.unwrap_err(), "the system keychain still holds it");
        assert_eq!(everything_in(dir), before);
    }

    /// "Unlocked" is the keystore's own fact: the key is in memory. That is
    /// so from signing in (which reads the keystore, Touch ID where the key
    /// has it) until the account logs out.
    #[test]
    fn only_a_key_held_in_memory_counts_as_unlocked() {
        let key = |hex: &str| parse_hex_secret_key(hex).unwrap();
        let (mine, other) = (account_of(HEX), account_of(OTHER));

        assert!(!key_is_unlocked(&None, &mine));
        assert!(!key_is_unlocked(&Some(HashMap::new()), &mine));

        let mut cache = Some(HashMap::from([(mine.clone(), key(HEX))]));
        assert!(key_is_unlocked(&cache, &mine));
        // Another account being signed in unlocks nothing but its own key.
        assert!(!key_is_unlocked(&cache, &other));

        // Logged out with the key kept: locked again.
        let mut active = Some(mine.clone());
        forget_cached_keys(&mut cache, &mut active, Some(&mine));
        assert!(!key_is_unlocked(&cache, &mine));
    }

    #[test]
    fn each_refusal_says_why() {
        assert_eq!(removal_gate(&OsAuthOutcome::Verified), Ok(()));
        assert_eq!(removal_gate(&OsAuthOutcome::Cancelled), Err("the system check was cancelled".to_string()));
        assert_eq!(
            removal_gate(&OsAuthOutcome::Failed("Authentication failed.".into())),
            Err("the system could not confirm it's you: Authentication failed".to_string())
        );
        assert_eq!(
            removal_gate(&OsAuthOutcome::CouldNotAsk("Windows Hello is busy (4)".into())),
            Err("the system check could not be started right now: try again in a moment".to_string())
        );
        assert_eq!(removal_gate(&OsAuthOutcome::NoWayToCheck("no OS authentication API on this platform".into())), Ok(()));
    }

    /// The same short form the list of stored keys shows on the account's
    /// row, so the prompt can be matched to it.
    #[test]
    fn an_account_is_named_by_its_short_npub() {
        assert_eq!(
            short_npub("3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d"),
            "npub180cvv07tj\u{2026}wsyjh6w6"
        );
        assert_eq!(
            short_npub("7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e"),
            "npub10elfcs4fr\u{2026}8qzvjptg"
        );
        assert_eq!(
            npub_of("3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d").as_deref(),
            Some("npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6")
        );
        // Never a panic on something that is not a pubkey.
        assert_eq!(npub_of("not hex"), None);
        assert_eq!(npub_of("abcd"), None);
        assert_eq!(short_npub("abcd"), "abcd");
    }

    /// macOS finishes "The Wired is trying to …" with it; elsewhere it is the
    /// whole message.
    #[test]
    fn the_prompt_says_what_is_about_to_happen_and_to_which_account() {
        let target = RemovalTarget::Account("3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d".into());
        assert_eq!(
            removal_reason(&target, true),
            "remove the key for npub180cvv07tj\u{2026}wsyjh6w6 from this computer"
        );
        assert_eq!(
            removal_reason(&target, false),
            "The Wired is about to remove the key for npub180cvv07tj\u{2026}wsyjh6w6 from this computer."
        );
        assert_eq!(removal_reason(&RemovalTarget::SingleKeyEra, true), "remove an identity key from this computer");
    }

    #[test]
    fn the_key_asked_about_is_the_named_account_or_else_the_active_one() {
        let (mine, other) = (account_of(HEX), account_of(OTHER));
        assert_eq!(removal_target(Some(mine.clone()), Some(other.clone())), Ok(RemovalTarget::Account(mine.clone())));
        assert_eq!(removal_target(None, Some(other.clone())), Ok(RemovalTarget::Account(other)));
        assert_eq!(removal_target(None, None), Ok(RemovalTarget::SingleKeyEra));
        assert!(removal_target(Some("../../outside".into()), Some(mine)).is_err());
    }
}

/// A reveal needs a verified device owner wherever the OS can tell; a cancel or
/// a failure never falls back to the cached key.
#[cfg(test)]
mod reveal_gate_tests {
    use super::*;
    use crate::os_auth::OsAuthOutcome;

    #[test]
    fn a_verified_owner_may_reveal() {
        assert!(reveal_gate(&OsAuthOutcome::Verified).is_ok());
    }

    /// Both ways of having no prompt go on, as the one did before they were
    /// told apart: the reveal is unchanged by the removal's rule.
    #[test]
    fn without_os_authentication_the_confirm_dialog_is_the_floor() {
        assert!(reveal_gate(&OsAuthOutcome::NoWayToCheck("no OS authentication API on this platform".into())).is_ok());
        assert!(reveal_gate(&OsAuthOutcome::CouldNotAsk("Windows Hello is busy (4)".into())).is_ok());
    }

    #[test]
    fn a_cancelled_or_failed_check_refuses_the_reveal() {
        assert_eq!(
            reveal_gate(&OsAuthOutcome::Cancelled),
            Err("Secret key reveal cancelled".to_string())
        );
        let failed = reveal_gate(&OsAuthOutcome::Failed("too many attempts".into()));
        assert!(failed.unwrap_err().contains("too many attempts"));
    }
}

/// Real-keychain checks: they write to the login keychain under a throwaway
/// service name and clean up after themselves. Ignored by default so CI never
/// meets a keychain prompt; run them on a Mac with
/// `cargo test --lib -- --ignored keychain_cleanup_tests`.
#[cfg(all(test, target_os = "macos"))]
mod keychain_cleanup_tests {
    use super::platform;
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    use security_framework::passwords::{delete_generic_password_options, PasswordOptions};

    /// Deletes every item the test may have written, even when it fails.
    struct Scratch {
        service: String,
        accounts: Vec<&'static str>,
    }

    impl Scratch {
        fn new(accounts: &[&'static str]) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default();
            Self {
                service: format!("app.thewired.desktop.test.{}.{nanos}", std::process::id()),
                accounts: accounts.to_vec(),
            }
        }

        /// Items left for `account`, Data Protection and legacy keychain together.
        fn items_left(&self, account: &str) -> usize {
            [false, true]
                .into_iter()
                .map(|data_protection| {
                    let mut q = ItemSearchOptions::new();
                    q.class(ItemClass::generic_password())
                        .service(&self.service)
                        .account(account)
                        .load_attributes(true)
                        .limit(Limit::All);
                    if data_protection {
                        q.ignore_legacy_keychains();
                    }
                    q.search().map(|found| found.len()).unwrap_or(0)
                })
                .sum()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            for account in &self.accounts {
                for data_protection in [false, true] {
                    let mut opts = PasswordOptions::new_generic_password(&self.service, account);
                    if data_protection {
                        opts.use_protected_keychain();
                    }
                    let _ = delete_generic_password_options(opts);
                }
            }
        }
    }

    #[test]
    #[ignore = "writes to the login keychain"]
    fn deleting_a_key_leaves_nothing_in_either_keychain() {
        let (key, marker) = ("nostr_pk_cleanup_test", "nostr_mk_cleanup_test");
        let scratch = Scratch::new(&[key, marker]);
        let tier = platform::store_key(&scratch.service, key, marker, b"not a real key")
            .expect("store_key");
        assert!(scratch.items_left(key) > 0, "store_key wrote no key item");

        // What keystore_delete_key does to the keychain.
        platform::delete_items(&scratch.service, key, marker).unwrap();
        platform::delete_legacy_key(&scratch.service, key).unwrap();

        assert_eq!(
            (scratch.items_left(key), scratch.items_left(marker)),
            (0, 0),
            "items left after deleting a key stored at tier {tier:?}"
        );
    }

    /// `key_item_exists` is how a removal is seen to have worked: it must see
    /// a stored key, and stop seeing it once the key is deleted.
    #[test]
    #[ignore = "writes to the login keychain"]
    fn a_stored_key_is_seen_until_it_is_deleted_and_not_after() {
        let (key, marker) = ("nostr_pk_exists_test", "nostr_mk_exists_test");
        let scratch = Scratch::new(&[key, marker]);
        assert_eq!(platform::key_item_exists(&scratch.service, key), Ok(false));

        platform::store_key(&scratch.service, key, marker, b"not a real key").expect("store_key");
        assert_eq!(platform::key_item_exists(&scratch.service, key), Ok(true));

        platform::delete_items(&scratch.service, key, marker).unwrap();
        platform::delete_legacy_key(&scratch.service, key).unwrap();
        assert_eq!(platform::key_item_exists(&scratch.service, key), Ok(false));
    }

    /// When the legacy item was created, as the keychain reports it.
    fn legacy_created_at(scratch: &Scratch, account: &str) -> Option<String> {
        let mut q = ItemSearchOptions::new();
        q.class(ItemClass::generic_password())
            .service(&scratch.service)
            .account(account)
            .load_attributes(true)
            .limit(Limit::All);
        let found = q.search().ok()?;
        found.first()?.simplify_dict()?.get("cdat").cloned()
    }

    #[test]
    #[ignore = "writes to the login keychain"]
    fn promoting_a_legacy_key_never_leaves_it_stored_nowhere() {
        use security_framework::passwords::set_generic_password_options;

        let (key, marker) = ("nostr_pk_promote_test", "nostr_mk_promote_test");
        let scratch = Scratch::new(&[key, marker]);
        let data = b"not a real key";
        set_generic_password_options(data, PasswordOptions::new_generic_password(&scratch.service, key))
            .expect("legacy item");
        let created = legacy_created_at(&scratch, key).expect("the legacy item's creation date");
        // A delete and re-add within the same second would keep the same date.
        std::thread::sleep(std::time::Duration::from_millis(1100));

        let tier = platform::promote_legacy_key(&scratch.service, key, marker, data).expect("promote");

        if tier == super::KeychainTier::Legacy {
            // No Data Protection keychain for this binary (a test build is
            // unsigned): the item must be the very one that was there before.
            assert_eq!(
                platform::read_legacy_key(&scratch.service, key).unwrap().as_deref(),
                Some(&data[..]),
                "the legacy item is gone"
            );
            assert_eq!(
                legacy_created_at(&scratch, key).as_deref(),
                Some(created.as_str()),
                "the legacy item was deleted and added again"
            );
        } else {
            assert_eq!(
                platform::read_key(&scratch.service, key).unwrap().as_deref(),
                Some(&data[..]),
                "the Data Protection item does not hold the key"
            );
            assert_eq!(
                platform::read_legacy_key(&scratch.service, key).unwrap(),
                None,
                "the legacy copy was left behind"
            );
        }
    }

    #[test]
    #[ignore = "writes to the login keychain"]
    fn deleting_a_secret_leaves_nothing_in_either_keychain() {
        let (secret, marker) = (
            "nostr_secret_cleanup_test",
            "nostr_secret_cleanup_test_marker",
        );
        let scratch = Scratch::new(&[secret, marker]);
        platform::store_secret(&scratch.service, secret, marker, b"not a real secret")
            .expect("store_secret");
        assert!(scratch.items_left(secret) > 0, "store_secret wrote no item");

        // What keystore_delete_secret does.
        platform::delete_items(&scratch.service, secret, marker).unwrap();

        assert_eq!(
            (scratch.items_left(secret), scratch.items_left(marker)),
            (0, 0),
            "items left after deleting a secret"
        );
    }
}
