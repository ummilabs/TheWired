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
/// bundles. Only such builds may go without the plaintext identity-key file.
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
}

/// What a keychain write plus read-back proved about an identity key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeychainCheck {
    /// Read back from the keychain and identical.
    Verified,
    /// The keychain refused the write.
    WriteFailed,
    /// Written, but not read back identical. Unsigned builds skip the read-back
    /// (it can prompt and changes nothing there) and land here too.
    Unverified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FallbackPolicy {
    /// (Re)write the plaintext file: the keychain alone can't be trusted with this key.
    Keep(FallbackReason),
    /// Delete the plaintext file: the keychain copy is proven on a signed build.
    Drop,
}

/// Decide whether an identity key's plaintext file must exist.
/// - Unsigned/dev builds always keep it: the keychain item is bound to a code
///   signature that changes with every rebuild, and losing the file loses the key.
/// - Signed builds keep it only while the keychain copy is not proven (the
///   write failed, or the read-back didn't match), and drop it once it is.
///   Whether the user ticked "I've saved my key" plays no part.
fn fallback_policy(check: KeychainCheck, signed_release: bool) -> FallbackPolicy {
    if !signed_release {
        return FallbackPolicy::Keep(FallbackReason::UnsignedBuild);
    }
    match check {
        KeychainCheck::Verified => FallbackPolicy::Drop,
        KeychainCheck::WriteFailed => FallbackPolicy::Keep(FallbackReason::KeychainWriteFailed),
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
    use super::{store_in_first_tier, KeychainTier};
    use security_framework::passwords::{
        delete_generic_password_options, generic_password, set_generic_password_options,
        AccessControlOptions, PasswordOptions,
    };

    /// errSecItemNotFound
    const ITEM_NOT_FOUND: i32 = -25300;

    fn is_not_found(e: &security_framework::base::Error) -> bool {
        e.code() == ITEM_NOT_FOUND
    }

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
    use super::KeychainTier;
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

    pub fn read_legacy_key(_service: &str, _account: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(None) // No migration needed on non-macOS
    }

    pub fn delete_legacy_key(_service: &str, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

// ─── Account list persistence ───────────────────────────────────────────

/// `<platform app-data root>/app.thewired.desktop` — home of the account list,
/// fallback key files, transport-secret fallbacks and backup-ack markers.
fn app_data_dir() -> Option<PathBuf> {
    let home = std::env::var("HOME").ok()?;
    let mut dir = PathBuf::from(home);
    #[cfg(target_os = "macos")]
    dir.push("Library/Application Support");
    #[cfg(target_os = "linux")]
    dir.push(".local/share");
    #[cfg(target_os = "windows")]
    dir.push("AppData/Roaming");
    dir.push(SERVICE_NAME);
    Some(dir)
}

fn account_list_path() -> Option<PathBuf> {
    Some(app_data_dir()?.join(format!("account_list{}.json", instance_suffix())))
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
    if let Some(path) = account_list_path() {
        if let Ok(json) = std::fs::read_to_string(&path) {
            if let Ok(list) = serde_json::from_str::<Vec<String>>(&json) {
                return list;
            }
        }
    }
    Vec::new()
}

fn save_account_list(list: &[String]) {
    let json = serde_json::to_string(list).unwrap_or_else(|_| "[]".to_string());

    // Save to keychain (best-effort, no biometric)
    let acct = get_account_list_account();
    let marker = format!("{}_marker", acct);
    let _ = platform::store_key(SERVICE_NAME, &acct, &marker, json.as_bytes());

    // Always save fallback file
    if let Some(path) = account_list_path() {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&path, &json);
    }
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
/// proves possession). Drives the Settings backup reminder; it plays no part in
/// whether the plaintext file exists (see `fallback_policy`).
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
fn legacy_fallback_key_path() -> Option<PathBuf> {
    Some(app_data_dir()?.join(format!("{}.key", get_legacy_key_account())))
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
/// write it only when the keychain write or its read-back fails (see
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

/// Write a secret file that is owner-only from the moment it exists. On Unix
/// the file is created with mode 0600 (no umask window); `harden_perms` then
/// also tightens the parent directory. Truncates any existing file.
fn write_private(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path)?;
    f.write_all(contents)?;
    f.sync_all()?;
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
/// or remove it.
fn apply_fallback_policy_in(dir: &Path, pubkey: &str, hex_str: &str, policy: FallbackPolicy) {
    let path = fallback_key_path_in(dir, pubkey);
    match policy {
        FallbackPolicy::Keep(reason) => {
            if reason != FallbackReason::UnsignedBuild {
                log::warn!(
                    "keeping a plaintext copy of identity key {} ({:?})",
                    &pubkey[..12.min(pubkey.len())],
                    reason
                );
            }
            if let Err(e) = write_private(&path, hex_str.as_bytes()) {
                log::warn!("Failed to write fallback key file: {e}");
            }
        }
        FallbackPolicy::Drop => {
            if path.exists() {
                log::info!(
                    "keychain copy verified: removing plaintext key file for {}",
                    &pubkey[..12.min(pubkey.len())]
                );
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

/// What persisting an identity key did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PersistOutcome {
    tier: KeychainTier,
    policy: FallbackPolicy,
}

/// Store an identity key in the keychain, record the tier it landed in, and
/// settle its plaintext file under `dir`. `store` writes the keychain item and
/// returns its tier; `read_back` reads it again. Only signed builds read back:
/// on macOS the read can prompt for Touch ID, and unsigned builds keep the file
/// whatever it says. A key that loses the read-back (or whose prompt the user
/// dismisses) keeps its file until the next launch reads the keychain copy.
fn persist_identity_key_in(
    dir: &Path,
    pubkey: &str,
    hex_str: &str,
    signed_release: bool,
    store: impl FnOnce() -> Result<KeychainTier, String>,
    read_back: impl FnOnce() -> Option<Zeroizing<Vec<u8>>>,
) -> PersistOutcome {
    let (tier, check) = match store() {
        Err(e) => {
            log::error!("Failed to persist identity key to the keychain: {e}");
            (KeychainTier::FileOnly, KeychainCheck::WriteFailed)
        }
        Ok(tier) => {
            if tier != KeychainTier::Biometric && tier != KeychainTier::OsStore {
                log::warn!("identity key stored without Touch ID (tier: {})", tier.as_str());
            }
            let check = if !signed_release {
                KeychainCheck::Unverified
            } else if read_back().is_some_and(|read| read.as_slice() == hex_str.as_bytes()) {
                KeychainCheck::Verified
            } else {
                KeychainCheck::Unverified
            };
            (tier, check)
        }
    };
    record_key_tier_in(dir, pubkey, tier);
    let policy = fallback_policy(check, signed_release);
    apply_fallback_policy_in(dir, pubkey, hex_str, policy);
    PersistOutcome { tier, policy }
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
/// Without a data dir (no HOME) there is nowhere for a file or a tier record,
/// so the key goes to the keychain alone, as it always has there.
fn persist_identity_key(pubkey: &str, hex_str: &str) -> Option<PersistOutcome> {
    persist_identity_key_with(pubkey, hex_str, platform::store_key)
}

/// The keychain write `persist_identity_key_with` runs: service, key account,
/// marker account, key bytes.
type KeychainStore = fn(&str, &str, &str, &[u8]) -> Result<KeychainTier, String>;

/// `persist_identity_key` with the keychain write chosen by the caller:
/// `platform::store_key` for a key that has another copy while it is written,
/// `platform::promote_legacy_key` for one read from the legacy keychain.
fn persist_identity_key_with(pubkey: &str, hex_str: &str, write: KeychainStore) -> Option<PersistOutcome> {
    let key_account = get_key_account_for(pubkey);
    let marker_account = get_marker_account_for(pubkey);
    let store = || write(SERVICE_NAME, &key_account, &marker_account, hex_str.as_bytes());
    let Some(dir) = app_data_dir() else {
        log::error!("no app data dir: identity key stored in the keychain only");
        if let Err(e) = store() {
            log::error!("Failed to persist identity key to the keychain: {e}");
        }
        return None;
    };
    Some(persist_identity_key_in(
        &dir,
        pubkey,
        hex_str,
        SIGNED_RELEASE_BUILD,
        store,
        || read_back_identity_key(&key_account),
    ))
}

/// Apply `fallback_policy` to a key that was just read from the keychain (a
/// successful read that derives to the account IS the verification).
fn settle_fallback(pubkey: &str, hex_str: &str, check: KeychainCheck) {
    if let Some(dir) = app_data_dir() {
        apply_fallback_policy_in(&dir, pubkey, hex_str, fallback_policy(check, SIGNED_RELEASE_BUILD));
    }
}

fn delete_fallback_key_for(pubkey: &str) {
    if let Some(path) = fallback_key_path_for(pubkey) {
        let _ = std::fs::remove_file(path);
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

fn write_secret_fallback(key: &str, value: &str) {
    if let Some(path) = secret_fallback_path(key) {
        if let Err(e) = write_private(&path, value.as_bytes()) {
            log::warn!("Failed to write secret fallback file: {e}");
        }
    }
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

/// Migrate a single-key legacy store to the multi-account scheme.
/// Returns the migrated pubkey if migration occurred.
fn migrate_legacy_key() -> Option<String> {
    let legacy_account = get_legacy_key_account();
    let legacy_marker = get_legacy_marker_account();

    // Try to read from legacy keychain locations
    let hex_str: Zeroizing<String> = if let Ok(Some(data)) = platform::read_key(SERVICE_NAME, &legacy_account) {
        Zeroizing::new(String::from_utf8(data).ok()?)
    } else if let Ok(Some(data)) = platform::read_legacy_key(SERVICE_NAME, &legacy_account) {
        Zeroizing::new(String::from_utf8(data).ok()?)
    } else if let Some(sk) = read_legacy_fallback_key() {
        Zeroizing::new(hex::encode(sk.to_secret_bytes()))
    } else {
        return None;
    };

    let sk = parse_hex_secret_key(&hex_str).ok()?;
    let pubkey = compute_pubkey(&sk);

    // Store under new per-account naming; the file stays unless the new item
    // verifiably reads back on a signed build.
    persist_identity_key(&pubkey, &hex_str);

    // Add to account list
    add_to_account_list(&pubkey);

    // Cache it
    let mut cache = get_cache();
    let map = cache.get_or_insert_with(HashMap::new);
    map.insert(pubkey.clone(), sk);

    // Set as active
    let mut active = get_active();
    *active = Some(pubkey.clone());

    // Clean up legacy entries (best-effort)
    let _ = platform::delete_items(SERVICE_NAME, &legacy_account, &legacy_marker);
    let _ = platform::delete_legacy_key(SERVICE_NAME, &legacy_account);
    delete_legacy_fallback_key();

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
/// `Ok(None)`: nothing there. `Err`: stop looking (a dismissed keychain prompt).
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

    let found = first_key_for_account(
        pubkey,
        [
            (
                KeySource::Keychain,
                Box::new(|| Ok(platform::read_key(SERVICE_NAME, &key_account)?.map(Zeroizing::new))) as KeyRead,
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
        return Err(format!("No key found for account {}", &pubkey[..12.min(pubkey.len())]));
    };

    {
        let mut cache = get_cache();
        let map = cache.get_or_insert_with(HashMap::new);
        map.insert(pubkey.to_string(), sk);
    }
    match source {
        // A successful read of a key that derives to this account IS the
        // verification: on a signed build its plaintext file can go.
        KeySource::Keychain => settle_fallback(pubkey, &hex_str, KeychainCheck::Verified),
        // Move it up to the Data Protection keychain where there is one. The
        // legacy item goes only once the new one exists, and the file stays
        // unless the keychain copy reads back on a signed build.
        KeySource::LegacyKeychain => {
            persist_identity_key_with(pubkey, &hex_str, platform::promote_legacy_key);
        }
        // Re-store in the keychain; the file goes only once that copy reads
        // back on a signed build.
        KeySource::File => {
            persist_identity_key(pubkey, &hex_str);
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

/// Generate a brand-new keypair, store it, add to account list, set as active.
/// Unlike keystore_get_public_key, this ALWAYS creates a new key.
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

    // Cache immediately
    {
        let mut cache = get_cache();
        let map = cache.get_or_insert_with(HashMap::new);
        map.insert(pubkey.clone(), sk);
    }
    {
        let mut active = get_active();
        *active = Some(pubkey.clone());
    }

    // Persist to the keychain. A signed build writes the plaintext file only if
    // the keychain refuses the key or it doesn't read back; Settings → Security
    // then warns (`keystore_backup_status`). Unsigned builds always keep it.
    delete_backup_ack(&pubkey);
    persist_identity_key(&pubkey, &hex_str);
    add_to_account_list(&pubkey);

    Ok(pubkey)
}

/// Clear the active pubkey (on logout). Next login will pick from account list or generate.
#[tauri::command]
pub fn keystore_clear_active() -> Result<(), String> {
    let mut active = get_active();
    *active = None;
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
/// that can't evaluate the policy) the native confirm dialog that already ran
/// is the floor. A cancelled or failed attempt refuses the reveal: it never
/// falls back to a weaker check or to the in-memory key.
fn reveal_gate(outcome: &crate::os_auth::OsAuthOutcome) -> Result<(), String> {
    use crate::os_auth::OsAuthOutcome;
    match outcome {
        OsAuthOutcome::Verified => Ok(()),
        OsAuthOutcome::Unavailable(why) => {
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
    /// Signed CI build: the only kind that can go without the plaintext file.
    pub signed_release: bool,
    /// Where the key is stored; null if never recorded and the keychain can't say.
    pub keychain_tier: Option<KeychainTier>,
    /// Why the plaintext copy exists; null when there is none.
    pub fallback_reason: Option<FallbackReason>,
}

/// Why `pubkey`'s plaintext file exists, given whether it does.
fn fallback_reason_for(fallback_present: bool, signed_release: bool, tier: Option<KeychainTier>) -> Option<FallbackReason> {
    if !fallback_present {
        None
    } else if !signed_release {
        Some(FallbackReason::UnsignedBuild)
    } else if tier == Some(KeychainTier::FileOnly) {
        Some(FallbackReason::KeychainWriteFailed)
    } else {
        Some(FallbackReason::KeychainUnverified)
    }
}

/// Status from what is on disk. Reads the tier record only; `keystore_backup_status`
/// fills in a missing record from the keychain first.
fn backup_status_for(pubkey: &str) -> BackupStatus {
    let fallback_present = fallback_key_path_for(pubkey).map(|p| p.exists()).unwrap_or(false);
    let keychain_tier = app_data_dir().and_then(|dir| read_key_tier_in(&dir, pubkey));
    BackupStatus {
        backed_up: is_backed_up(pubkey),
        fallback_present,
        signed_release: SIGNED_RELEASE_BUILD,
        keychain_tier,
        fallback_reason: fallback_reason_for(fallback_present, SIGNED_RELEASE_BUILD, keychain_tier),
    }
}

/// Backup and storage state of the active account (drives the Settings
/// "back up your key" banner and the key storage line).
#[tauri::command]
pub fn keystore_backup_status() -> Result<BackupStatus, String> {
    let active = get_active().clone().ok_or_else(|| "No active account".to_string())?;
    key_tier_for(&active);
    Ok(backup_status_for(&active))
}

/// The user confirmed they hold a backup of the active key. Records the marker
/// (the Settings reminder goes away) and returns the resulting status. Whether
/// a plaintext file exists does not depend on it (see `fallback_policy`).
#[tauri::command]
pub fn keystore_mark_backed_up() -> Result<BackupStatus, String> {
    let active = get_active().clone().ok_or_else(|| "No active account".to_string())?;
    write_backup_ack(&active);
    key_tier_for(&active);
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

/// Import a hex-encoded secret key into the keystore with biometric protection
#[tauri::command]
pub fn keystore_import_key(secret_hex: String) -> Result<String, String> {
    let secret_hex = Zeroizing::new(secret_hex);
    let secret_bytes = Zeroizing::new(hex::decode(&*secret_hex).map_err(|e| format!("Invalid hex: {e}"))?);
    let sk = secret_key_from_bytes(&secret_bytes)?;
    let pubkey = compute_pubkey(&sk);

    // Same rule as a generated key: a signed build writes the plaintext file
    // only if the keychain refuses the key or it doesn't read back.
    persist_identity_key(&pubkey, &secret_hex);
    // The user just typed/scanned this key, so they demonstrably hold a copy.
    write_backup_ack(&pubkey);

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

/// Delete a private key from the keystore.
/// If pubkey is provided, delete only that account. Otherwise delete the active account.
#[tauri::command]
pub fn keystore_delete_key(pubkey: Option<String>) -> Result<(), String> {
    let target = if let Some(pk) = pubkey {
        pk
    } else {
        // Delete active account
        let active = get_active();
        match active.as_ref() {
            Some(pk) => pk.clone(),
            None => {
                // Fallback: try legacy delete
                let legacy_account = get_legacy_key_account();
                let legacy_marker = get_legacy_marker_account();
                let _ = platform::delete_items(SERVICE_NAME, &legacy_account, &legacy_marker);
                let _ = platform::delete_legacy_key(SERVICE_NAME, &legacy_account);
                delete_legacy_fallback_key();
                invalidate_cache();
                return Ok(());
            }
        }
    };

    let key_account = get_key_account_for(&target);
    let marker_account = get_marker_account_for(&target);

    platform::delete_items(SERVICE_NAME, &key_account, &marker_account)?;
    let _ = platform::delete_legacy_key(SERVICE_NAME, &key_account);
    delete_fallback_key_for(&target);
    delete_backup_ack(&target);
    delete_key_tier(&target);
    remove_from_account_list(&target);

    // Remove from cache and scrub the bytes
    {
        let mut cache = get_cache();
        if let Some(map) = cache.as_mut() {
            if let Some(mut sk) = map.remove(&target) {
                sk.non_secure_erase();
            }
        }
    }

    // If we deleted the active account, switch to another or clear
    {
        let mut active = get_active();
        if active.as_ref() == Some(&target) {
            let accounts = load_account_list();
            *active = accounts.first().cloned();
        }
    }

    Ok(())
}

/// List all stored account pubkeys
#[tauri::command]
pub fn keystore_list_accounts() -> Result<Vec<String>, String> {
    Ok(load_account_list())
}

/// Switch the active account to a different stored pubkey
#[tauri::command]
pub fn keystore_switch_account(pubkey: String) -> Result<(), String> {
    // Verify the key exists by trying to load it
    let _sk = load_account_key(&pubkey)?;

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

/// Store an arbitrary secret string (NIP-46 bunker connection, NWC URI) WITHOUT biometric
/// protection, keyed by a caller-namespaced id. Best-effort keychain + plaintext file fallback
/// (consistent with the existing per-account key fallback).
#[tauri::command]
pub fn keystore_set_secret(key: String, value: String) -> Result<(), String> {
    let key = validate_secret_key(&key)?;
    let account = get_secret_account_for(&key);
    let marker = format!("{}_marker", account);
    // Keychain-first, but only drop the plaintext file fallback once we've VERIFIED
    // the secret actually round-trips. Some environments (unsigned/ad-hoc builds,
    // a broken Data Protection keychain on macOS) report a successful write yet
    // can't read the item back on relaunch — there we MUST keep the file fallback
    // or the secret is silently lost on restart. (Transport secrets only — the
    // identity key keeps its own always-on fallback.)
    if store_secret_verified(&account, &marker, value.as_bytes()) {
        delete_secret_fallback(&key);
    } else {
        log::warn!("keychain unverified for secret '{key}'; keeping owner-only file fallback");
        write_secret_fallback(&key, &value);
    }
    Ok(())
}

/// Write a secret to the keychain and confirm it reads back identically. Returns
/// false if the write failed OR the read-back didn't match (keychain unreliable).
fn store_secret_verified(account: &str, marker: &str, value: &[u8]) -> bool {
    if platform::store_secret(SERVICE_NAME, account, marker, value).is_err() {
        return false;
    }
    matches!(platform::read_key(SERVICE_NAME, account), Ok(Some(read)) if read.as_slice() == value)
}

/// Read a secret stored via keystore_set_secret. Returns None if absent.
#[tauri::command]
pub fn keystore_get_secret(key: String) -> Result<Option<String>, String> {
    let key = validate_secret_key(&key)?;
    let account = get_secret_account_for(&key);
    if let Ok(Some(data)) = platform::read_key(SERVICE_NAME, &account) {
        if let Ok(s) = String::from_utf8(data) {
            if !s.is_empty() {
                // Keychain is authoritative — clean up any stale plaintext copy
                // left by the pre-hardening "always write fallback" behavior.
                delete_secret_fallback(&key);
                return Ok(Some(s));
            }
        }
    }
    // Legacy/last-resort plaintext fallback: try to migrate it into the keychain
    // and delete the file ONLY if the keychain write verifiably round-trips (else
    // keep the file — see keystore_set_secret).
    if let Some(s) = read_secret_fallback(&key) {
        let marker = format!("{}_marker", account);
        if store_secret_verified(&account, &marker, s.as_bytes()) {
            delete_secret_fallback(&key);
        }
        return Ok(Some(s));
    }
    Ok(None)
}

/// Delete a secret stored via keystore_set_secret.
#[tauri::command]
pub fn keystore_delete_secret(key: String) -> Result<(), String> {
    let key = validate_secret_key(&key)?;
    let account = get_secret_account_for(&key);
    let marker = format!("{}_marker", account);
    let _ = platform::delete_items(SERVICE_NAME, &account, &marker);
    delete_secret_fallback(&key);
    Ok(())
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

    #[test]
    fn unsigned_builds_always_keep_the_file() {
        for check in [KeychainCheck::Verified, KeychainCheck::WriteFailed, KeychainCheck::Unverified] {
            assert_eq!(
                fallback_policy(check, false),
                FallbackPolicy::Keep(FallbackReason::UnsignedBuild),
                "{check:?}"
            );
        }
    }

    #[test]
    fn signed_builds_drop_the_file_once_the_keychain_copy_verifies() {
        // No backup tick involved: the keychain copy alone decides.
        assert_eq!(fallback_policy(KeychainCheck::Verified, true), FallbackPolicy::Drop);
    }

    #[test]
    fn signed_builds_keep_the_file_while_the_keychain_copy_is_unproven() {
        assert_eq!(
            fallback_policy(KeychainCheck::WriteFailed, true),
            FallbackPolicy::Keep(FallbackReason::KeychainWriteFailed)
        );
        assert_eq!(
            fallback_policy(KeychainCheck::Unverified, true),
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
        // Overwrite truncates and stays private.
        write_private(&path, b"x").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"x");
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        let _ = std::fs::remove_dir_all(&dir);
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

        write_secret_fallback(key, "nostr+walletconnect://example");
        assert_eq!(
            read_secret_fallback(key),
            Some("nostr+walletconnect://example".to_string())
        );

        delete_secret_fallback(key);
        assert_eq!(read_secret_fallback(key), None);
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

    fn read_back_hex() -> Option<Zeroizing<Vec<u8>>> {
        Some(Zeroizing::new(HEX.as_bytes().to_vec()))
    }

    fn never_read_back() -> Option<Zeroizing<Vec<u8>>> {
        panic!("the keychain must not be read back here (it can prompt for Touch ID)");
    }

    #[test]
    fn a_signed_build_writes_no_key_file_when_the_keychain_copy_verifies() {
        let dir = tempfile::tempdir().unwrap();
        let out = persist_identity_key_in(dir.path(), PK, HEX, true, || Ok(KeychainTier::Biometric), read_back_hex);
        assert_eq!(out.policy, FallbackPolicy::Drop);
        assert!(!fallback_key_path_in(dir.path(), PK).exists());
        assert_eq!(read_key_tier_in(dir.path(), PK), Some(KeychainTier::Biometric));
    }

    #[test]
    fn a_signed_build_drops_an_existing_key_file_without_a_backup_tick() {
        let dir = tempfile::tempdir().unwrap();
        write_private(&fallback_key_path_in(dir.path(), PK), HEX.as_bytes()).unwrap();
        assert!(!backup_ack_path_in(dir.path(), PK).exists());

        persist_identity_key_in(dir.path(), PK, HEX, true, || Ok(KeychainTier::DataProtection), read_back_hex);
        assert!(!fallback_key_path_in(dir.path(), PK).exists());

        // The same goes for a key read from the keychain at launch.
        write_private(&fallback_key_path_in(dir.path(), PK), HEX.as_bytes()).unwrap();
        apply_fallback_policy_in(dir.path(), PK, HEX, fallback_policy(KeychainCheck::Verified, true));
        assert!(!fallback_key_path_in(dir.path(), PK).exists());
    }

    #[test]
    fn a_signed_build_keeps_an_owner_only_file_when_the_keychain_refuses_the_key() {
        let dir = tempfile::tempdir().unwrap();
        let out = persist_identity_key_in(
            dir.path(),
            PK,
            HEX,
            true,
            || Err("errSecMissingEntitlement".to_string()),
            never_read_back,
        );
        assert_eq!(out.policy, FallbackPolicy::Keep(FallbackReason::KeychainWriteFailed));
        assert_eq!(out.tier, KeychainTier::FileOnly);
        let path = fallback_key_path_in(dir.path(), PK);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), HEX);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert_eq!(read_key_tier_in(dir.path(), PK), Some(KeychainTier::FileOnly));
    }

    #[test]
    fn a_signed_build_keeps_the_file_when_the_read_back_differs_or_is_cancelled() {
        for read_back in [
            None,
            Some(Zeroizing::new(b"2222222222222222222222222222222222222222222222222222222222222222".to_vec())),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let out = persist_identity_key_in(dir.path(), PK, HEX, true, || Ok(KeychainTier::Legacy), || read_back);
            assert_eq!(out.policy, FallbackPolicy::Keep(FallbackReason::KeychainUnverified));
            assert_eq!(std::fs::read_to_string(fallback_key_path_in(dir.path(), PK)).unwrap(), HEX);
            assert_eq!(read_key_tier_in(dir.path(), PK), Some(KeychainTier::Legacy));
        }
    }

    #[test]
    fn an_unsigned_build_always_keeps_the_file_and_never_reads_back() {
        let dir = tempfile::tempdir().unwrap();
        let out = persist_identity_key_in(dir.path(), PK, HEX, false, || Ok(KeychainTier::Biometric), never_read_back);
        assert_eq!(out.policy, FallbackPolicy::Keep(FallbackReason::UnsignedBuild));
        assert_eq!(std::fs::read_to_string(fallback_key_path_in(dir.path(), PK)).unwrap(), HEX);

        // A keychain read at launch doesn't remove it either.
        apply_fallback_policy_in(dir.path(), PK, HEX, fallback_policy(KeychainCheck::Verified, false));
        assert!(fallback_key_path_in(dir.path(), PK).exists());
    }

    #[test]
    fn the_fallback_reason_says_why_the_file_exists() {
        assert_eq!(fallback_reason_for(false, true, Some(KeychainTier::Biometric)), None);
        assert_eq!(fallback_reason_for(false, false, None), None);
        assert_eq!(fallback_reason_for(true, false, Some(KeychainTier::Biometric)), Some(FallbackReason::UnsignedBuild));
        assert_eq!(
            fallback_reason_for(true, true, Some(KeychainTier::FileOnly)),
            Some(FallbackReason::KeychainWriteFailed)
        );
        assert_eq!(
            fallback_reason_for(true, true, Some(KeychainTier::Biometric)),
            Some(FallbackReason::KeychainUnverified)
        );
        assert_eq!(fallback_reason_for(true, true, None), Some(FallbackReason::KeychainUnverified));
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
        ]
        .iter()
        .map(|r| serde_json::to_value(r).unwrap())
        .collect();
        assert_eq!(
            reasons,
            ["unsigned_build", "keychain_write_failed", "keychain_unverified"].map(serde_json::Value::from)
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

    #[test]
    fn without_os_authentication_the_confirm_dialog_is_the_floor() {
        assert!(reveal_gate(&OsAuthOutcome::Unavailable("no Hello".into())).is_ok());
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

        // What keystore_delete_key does on logout.
        platform::delete_items(&scratch.service, key, marker).unwrap();
        platform::delete_legacy_key(&scratch.service, key).unwrap();

        assert_eq!(
            (scratch.items_left(key), scratch.items_left(marker)),
            (0, 0),
            "items left after deleting a key stored at tier {tier:?}"
        );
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
