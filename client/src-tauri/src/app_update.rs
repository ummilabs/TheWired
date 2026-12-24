//! Finding and installing an update. The page asks for both here, and holds
//! no permission on the updater plugin itself.
//!
//! **The install is the app's own.** The updater plugin's install, on Windows,
//! puts the app away as if it had already gone before it starts the installer
//! (`AppHandle::cleanup_before_exit`): the windows are hidden, the tray icon
//! is removed and the lock that makes a second launch hand over to this copy
//! is given up. Only then is the installer started, and the process ends only
//! if that worked. When the installer cannot be started (the system or an
//! antivirus refuses it, or removes it first), the plugin returns an error and
//! the app goes on running with no window, no tray icon and no lock, still
//! holding the asset port: nothing on screen says it is there, and every new
//! launch stops on "another program is using local port 14420"
//! (`localhost.rs`) until it is ended by hand.
//!
//! So the client installs through `app_update_install`. It builds the same
//! updater (endpoints and key from `tauri.conf.json`), and the one thing it
//! does before the installer starts is take the tray icon out of sight, so
//! that the process does not leave a dead icon behind when it ends. If the
//! installer starts, the process ends right after and the system lets go of
//! the window, the lock and the port; if it does not, the icon is shown again,
//! the app is as it was and the reason goes back to the page.
//!
//! **On Windows this app reads its own entry of `latest.json`.** Versions up
//! to 0.8.2 install through the plugin, so an installer that Windows refuses
//! to start leaves them hidden as described above, and nothing published
//! later reaches a copy in that state. Windows refuses, on some computers, an
//! installer that is not code-signed. Those versions read the
//! `windows-x86_64` entry, which the release workflow writes only for a
//! code-signed installer: without it they stay on the version they have.
//! This app is whole after a refused installer, so it reads
//! `windows-x86_64-gen2`, which every release carries
//! (`.github/workflows/release.yml`).
//!
//! **A failed install is remembered.** The file is fetched and checked before
//! the install, so an install that fails is likely to fail the same way on
//! the next start. The version and the reason are kept in the app's local
//! data folder, and for a week the check answers that this version is not to
//! be installed unasked. Installing it by hand (Settings → App) stays
//! possible throughout.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Updater, UpdaterExt};

/// Which Windows entry of `latest.json` this app reads:
/// `windows-<arch>-<this>`. A new name is how installed copies are kept from
/// an update they cannot take safely: they go on reading the old entry, and
/// the release workflow decides whether to write it. Change it only together
/// with the entry the workflow writes (a test compares the two).
const WINDOWS_ENTRY: &str = "gen2";

/// How long a version whose install failed here is left to the person.
const RETRY_AFTER_SECS: u64 = 7 * 24 * 60 * 60;

/// The architecture as the updater plugin names it in a target.
fn plugin_arch(arch: &str) -> &str {
    match arch {
        "x86" => "i686",
        "arm" => "armv7",
        other => other,
    }
}

fn windows_target(arch: &str) -> String {
    format!("windows-{}-{WINDOWS_ENTRY}", plugin_arch(arch))
}

/// The `latest.json` entry to read, where it is not the plugin's own choice.
fn own_target(windows: bool, arch: &str) -> Option<String> {
    windows.then(|| windows_target(arch))
}

/// The plugin's updater (endpoints and key from `tauri.conf.json`), set up as
/// the module docs describe.
fn updater(app: &AppHandle) -> Result<Updater, String> {
    let tray = app.clone();
    let mut builder = app
        .updater_builder()
        // Replaces the plugin's `cleanup_before_exit`. Windows only: the
        // plugin runs it right before it starts the installer.
        .on_before_exit(move || crate::background::set_tray_visible(&tray, false));
    if let Some(target) = own_target(cfg!(windows), std::env::consts::ARCH) {
        builder = builder.target(target);
    }
    builder.build().map_err(|e| e.to_string())
}

// ── a failed install, remembered ───────────────────────────────────────────

/// An install that did not work on this computer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct FailedInstall {
    version: String,
    /// When, in seconds since 1970.
    at: u64,
    message: String,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn parse_failure(text: &str) -> Option<FailedInstall> {
    serde_json::from_str(text).ok()
}

fn failure_file(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_local_data_dir().ok()?;
    Some(dir.join(format!("update_install_failed{}.json", crate::keystore::instance_suffix())))
}

fn read_failure(app: &AppHandle) -> Option<FailedInstall> {
    parse_failure(&std::fs::read_to_string(failure_file(app)?).ok()?)
}

fn remember_failure(app: &AppHandle, failure: &FailedInstall) {
    let Some(file) = failure_file(app) else { return };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let written = serde_json::to_string(failure).map_err(|e| e.to_string());
    if let Err(e) = written.and_then(|text| std::fs::write(&file, text).map_err(|e| e.to_string())) {
        // The next start then tries the install again, as it did before.
        log::warn!("could not record the failed update install: {e}");
    }
}

fn forget_failure(app: &AppHandle) {
    if let Some(file) = failure_file(app) {
        let _ = std::fs::remove_file(file);
    }
}

// ── what the page is told ──────────────────────────────────────────────────

/// An update that can be installed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Available {
    pub version: String,
    /// Why installing this version failed on this computer before, if it did.
    pub failed_before: Option<String>,
    /// False while that failure is recent: the page then installs only when
    /// the person asks.
    pub install_unasked: bool,
}

/// What to say about `version`, given the failed install on record (of any
/// version) and the time.
fn available(version: String, failure: Option<FailedInstall>, now: u64) -> Available {
    let failure = failure.filter(|f| f.version == version);
    // A record from the future (the clock was moved back) holds nothing back.
    let recent = failure.as_ref().is_some_and(|f| f.at <= now && now - f.at < RETRY_AFTER_SECS);
    Available { version, failed_before: failure.map(|f| f.message), install_unasked: !recent }
}

/// Where an update stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    /// Finding or downloading it. Nothing was changed, and the next start
    /// tries again.
    Fetch,
    /// Installing the downloaded and checked file.
    Install,
}

/// Why `app_update_install` did not install.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InstallFailure {
    pub stage: Stage,
    pub message: String,
}

impl InstallFailure {
    fn fetching(message: impl ToString) -> Self {
        Self { stage: Stage::Fetch, message: message.to_string() }
    }
}

/// The reason an install failed, as the person reads it.
fn install_error_text(windows: bool, reason: &str) -> String {
    if windows {
        format!("Windows did not start the installer: {reason}")
    } else {
        reason.to_string()
    }
}

/// Download progress, in the shape the plugin's own command reports it.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum InstallEvent {
    #[serde(rename_all = "camelCase")]
    Started { content_length: Option<u64> },
    #[serde(rename_all = "camelCase")]
    Progress { chunk_length: usize },
    /// The download is done; the install follows.
    Finished,
}

// ── commands ───────────────────────────────────────────────────────────────

/// Looks for an update. Answers `None` when this is the newest version.
#[tauri::command]
pub async fn app_update_check(app: AppHandle) -> Result<Option<Available>, String> {
    let update = updater(&app)?.check().await.map_err(|e| e.to_string())?;
    let failure = read_failure(&app);
    let found = update.map(|update| available(update.version, failure.clone(), now()));
    // A record of any other version says nothing any more.
    if failure.is_some() && !found.as_ref().is_some_and(|a| a.failed_before.is_some()) {
        forget_failure(&app);
    }
    Ok(found)
}

/// Find, download and install the update. Answers the version installed, or
/// `None` when there is no update. On Windows a successful install ends the
/// process here (the installer starts the new version), so on Windows this
/// answers only when there is no update or the install failed.
#[tauri::command]
pub async fn app_update_install(
    app: AppHandle,
    on_event: Channel<InstallEvent>,
) -> Result<Option<String>, InstallFailure> {
    let updater = updater(&app).map_err(InstallFailure::fetching)?;
    let Some(update) = updater.check().await.map_err(InstallFailure::fetching)? else {
        return Ok(None);
    };
    let mut started = false;
    let bytes = update
        .download(
            |chunk_length, content_length| {
                if !started {
                    started = true;
                    let _ = on_event.send(InstallEvent::Started { content_length });
                }
                let _ = on_event.send(InstallEvent::Progress { chunk_length });
            },
            || {
                let _ = on_event.send(InstallEvent::Finished);
            },
        )
        .await
        .map_err(|e| {
            log::error!("update download failed: {e}");
            InstallFailure::fetching(e)
        })?;

    if let Err(e) = update.install(&bytes) {
        log::error!("update install failed: {e}");
        if cfg!(windows) {
            // Taken out of sight for an installer that then did not start.
            crate::background::set_tray_visible(&app, true);
        }
        let message = install_error_text(cfg!(windows), &e.to_string());
        remember_failure(
            &app,
            &FailedInstall { version: update.version.clone(), at: now(), message: message.clone() },
        );
        return Err(InstallFailure { stage: Stage::Install, message });
    }
    forget_failure(&app);
    Ok(Some(update.version.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: u64 = 24 * 60 * 60;

    fn failed(version: &str, at: u64) -> Option<FailedInstall> {
        Some(FailedInstall { version: version.into(), at, message: "refused".into() })
    }

    #[test]
    fn progress_reaches_the_page_in_the_plugin_s_shape() {
        let json = |e: InstallEvent| serde_json::to_value(e).unwrap();
        assert_eq!(
            json(InstallEvent::Started { content_length: Some(7) }),
            serde_json::json!({ "event": "Started", "data": { "contentLength": 7 } })
        );
        assert_eq!(
            json(InstallEvent::Progress { chunk_length: 3 }),
            serde_json::json!({ "event": "Progress", "data": { "chunkLength": 3 } })
        );
        assert_eq!(json(InstallEvent::Finished), serde_json::json!({ "event": "Finished" }));
    }

    #[test]
    fn the_page_is_told_where_an_update_stopped() {
        assert_eq!(
            serde_json::to_value(InstallFailure { stage: Stage::Install, message: "refused".into() }).unwrap(),
            serde_json::json!({ "stage": "install", "message": "refused" })
        );
        assert_eq!(
            serde_json::to_value(InstallFailure::fetching("offline")).unwrap(),
            serde_json::json!({ "stage": "fetch", "message": "offline" })
        );
    }

    #[test]
    fn an_update_reaches_the_page_with_what_happened_to_it_before() {
        assert_eq!(
            serde_json::to_value(available("1.2.3".into(), failed("1.2.3", 100), 200)).unwrap(),
            serde_json::json!({ "version": "1.2.3", "failedBefore": "refused", "installUnasked": false })
        );
        assert_eq!(
            serde_json::to_value(available("1.2.3".into(), None, 200)).unwrap(),
            serde_json::json!({ "version": "1.2.3", "failedBefore": null, "installUnasked": true })
        );
    }

    // ── the Windows entry ──────────────────────────────────────────────────

    #[test]
    fn windows_reads_an_entry_older_versions_do_not_look_for() {
        let target = own_target(true, "x86_64").unwrap();
        assert_eq!(target, "windows-x86_64-gen2");
        // What the updater plugin looks for when no target is set, which is
        // what every version up to 0.8.2 does: `{os}-{arch}-{installer}`,
        // then `{os}-{arch}`.
        for theirs in ["windows-x86_64", "windows-x86_64-nsis", "windows-x86_64-msi"] {
            assert_ne!(target, theirs);
        }
        assert_eq!(own_target(true, "aarch64").unwrap(), "windows-aarch64-gen2");
        assert_eq!(own_target(true, "x86").unwrap(), "windows-i686-gen2");
    }

    #[test]
    fn macos_and_linux_leave_the_entry_to_the_plugin() {
        assert_eq!(own_target(false, "x86_64"), None);
        assert_eq!(own_target(false, "aarch64"), None);
    }

    /// The entry this app reads is one the release workflow writes for every
    /// release, and the entry older versions read is written only by the
    /// switch. Either one wrong and Windows copies stop updating, or old ones
    /// are sent an installer that can leave them hidden.
    #[test]
    fn the_release_workflow_writes_the_entry_this_app_reads() {
        let workflow = include_str!("../../../.github/workflows/release.yml");
        let start = workflow.find("platforms: ({").expect("latest.json is built with `platforms: ({`");
        let always = &workflow[start..];
        let end = always.find("} + $old_windows)").expect("the old Windows entry is added from $old_windows");
        let always = &always[..end];

        let ours = format!("\"{}\":", windows_target("x86_64"));
        assert!(always.contains(&ours), "every release must carry {ours}");
        assert!(
            !always.contains("\"windows-x86_64\":"),
            "the entry versions up to 0.8.2 read must come from the switch only"
        );
        assert!(workflow.contains("WINDOWS_INSTALLER_CODE_SIGNED"));
        assert_eq!(
            workflow.matches("\"windows-x86_64\":").count(),
            1,
            "the old Windows entry is written in one place, under the switch"
        );
    }

    // ── a failed install, remembered ───────────────────────────────────────

    #[test]
    fn a_version_that_just_failed_is_not_installed_unasked() {
        let now = 100 * DAY;
        let update = available("1.2.3".into(), failed("1.2.3", now - 60), now);
        assert!(!update.install_unasked);
        assert_eq!(update.failed_before.as_deref(), Some("refused"));

        let almost_a_week = available("1.2.3".into(), failed("1.2.3", now - 7 * DAY + 1), now);
        assert!(!almost_a_week.install_unasked);
    }

    #[test]
    fn after_a_week_it_is_tried_again_and_still_says_what_happened() {
        let now = 100 * DAY;
        let update = available("1.2.3".into(), failed("1.2.3", now - 7 * DAY), now);
        assert!(update.install_unasked);
        assert_eq!(update.failed_before.as_deref(), Some("refused"));
    }

    #[test]
    fn a_failure_of_another_version_holds_nothing_back() {
        let now = 100 * DAY;
        let update = available("1.2.4".into(), failed("1.2.3", now - 60), now);
        assert!(update.install_unasked);
        assert_eq!(update.failed_before, None);
    }

    #[test]
    fn nothing_on_record_holds_nothing_back() {
        let update = available("1.2.3".into(), None, 100 * DAY);
        assert!(update.install_unasked);
        assert_eq!(update.failed_before, None);
    }

    #[test]
    fn a_record_from_the_future_holds_nothing_back() {
        // The clock was wrong when it was written, or has been moved back.
        let now = 100 * DAY;
        assert!(available("1.2.3".into(), failed("1.2.3", now + 30 * DAY), now).install_unasked);
    }

    #[test]
    fn the_record_reads_back_and_a_damaged_one_counts_as_none() {
        let record = failed("1.2.3", 42).unwrap();
        let text = serde_json::to_string(&record).unwrap();
        assert_eq!(parse_failure(&text), Some(record));
        assert_eq!(parse_failure(""), None);
        assert_eq!(parse_failure("{\"version\":\"1.2.3\""), None);
        assert_eq!(parse_failure("{\"version\":1}"), None);
    }

    #[test]
    fn a_failed_install_says_what_did_not_happen() {
        assert_eq!(
            install_error_text(true, "Access is denied. (os error 5)"),
            "Windows did not start the installer: Access is denied. (os error 5)"
        );
        assert_eq!(install_error_text(false, "read-only volume"), "read-only volume");
    }

    // ── permissions ────────────────────────────────────────────────────────

    /// The page reaches the updater only through this module's commands. The
    /// plugin's own install hides the app before it knows the installer runs,
    /// and its check reads the entry the plugin picks, not this app's.
    #[test]
    fn no_capability_grants_the_page_the_updater_plugin() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let mut files = 0;
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            files += 1;
            let caps: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            for permission in caps["permissions"].as_array().unwrap() {
                // A permission is its name, or an object that names it and
                // adds a scope.
                let id = permission
                    .as_str()
                    .or_else(|| permission["identifier"].as_str())
                    .unwrap_or_else(|| panic!("{}: a permission with no identifier", path.display()));
                assert!(!id.starts_with("updater:"), "{} grants {id}", path.display());
            }
        }
        assert!(files >= 3, "expected the capability files in {}", dir.display());
    }
}
