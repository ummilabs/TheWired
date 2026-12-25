//! Installers the updater left in the temp folder (Windows).
//!
//! On Windows the updater plugin writes each downloaded installer to a folder
//! of its own in the temp directory, `<app name>-<version>-updater-<random>`
//! (`Update::make_temp_dir`, tauri-plugin-updater 2.14), and starts it from
//! there. Nothing removes the folder afterwards: the app has ended by the time
//! the installer is done, and an attempt that does not finish leaves it as
//! well. Each holds the installer, about 10 MB, and a version that restarted
//! half way through its update left dozens.
//!
//! So the app removes them a little after it starts. Two rules keep that away
//! from a folder an installer is about to be started from, where the file is
//! not yet held open by Windows:
//!
//! - **In this process** the sweep and an install exclude each other
//!   (`INSTALL_BEGUN`). The download itself is kept in memory; the folder is
//!   written by `Update::install`, which `app_update_install` calls with the
//!   lock held. A sweep that has not run by then does not run at all.
//! - **Across processes** (the copy that handed over to an installer and
//!   ended, with Windows still looking the file over) a folder is left alone
//!   until it is an hour old.
//!
//! A folder that cannot be removed (its installer is running) stays for a
//! later start. If the plugin names its folders differently one day, nothing
//! matches and nothing is removed.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use tauri::AppHandle;

/// What the plugin puts between the version and its random characters.
const MARKER: &str = "-updater-";

/// How old a folder must be before it is removed.
const MIN_AGE: Duration = Duration::from_secs(60 * 60);

/// How long after startup the sweep runs: the window is up by then, and the
/// start has had the disk to itself.
const STARTUP_DELAY: Duration = Duration::from_secs(10);

/// True once an install has begun in this process. The sweep holds the lock
/// while it removes folders, an install while its installer is written and
/// started.
static INSTALL_BEGUN: Mutex<bool> = Mutex::new(false);

fn lock(install_begun: &Mutex<bool>) -> MutexGuard<'_, bool> {
    install_begun.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Call right before `Update::install` and hold the answer until it returns.
/// A sweep at work is waited for, and none starts afterwards in this process:
/// the install either ends the process or leaves a folder nothing runs from,
/// which the next start removes.
pub(super) fn begin_install() -> MutexGuard<'static, bool> {
    let mut begun = lock(&INSTALL_BEGUN);
    *begun = true;
    begun
}

/// Whether `name` is one the plugin gives a folder it makes for an installer
/// of `app_name`: the app's name, a version, the marker, random letters and
/// digits.
fn is_installer_folder(name: &str, app_name: &str) -> bool {
    if app_name.is_empty() {
        return false;
    }
    let Some(rest) = name.strip_prefix(app_name).and_then(|rest| rest.strip_prefix('-')) else {
        return false;
    };
    // The last marker: a version may hold the same letters.
    let Some((version, random)) = rest.rsplit_once(MARKER) else {
        return false;
    };
    let version_like = version.starts_with(|c: char| c.is_ascii_digit())
        && version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'));
    let random_like = !random.is_empty() && random.chars().all(|c| c.is_ascii_alphanumeric());
    version_like && random_like
}

/// Whether a folder last written at `modified` is old enough to go. A time
/// that is ahead of the clock (the clock was moved back) counts as new.
fn old_enough(modified: SystemTime, now: SystemTime) -> bool {
    now.duration_since(modified).is_ok_and(|age| age >= MIN_AGE)
}

/// Removes the installer folders of `app_name` in `temp` that are old enough,
/// and answers how many went. Whatever cannot be read or removed is skipped.
fn remove_leftovers(temp: &Path, app_name: &str, now: SystemTime) -> usize {
    let Ok(entries) = std::fs::read_dir(temp) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_str().is_some_and(|name| is_installer_folder(name, app_name)) {
            continue;
        }
        // A folder itself: neither call follows a link, so one that carries
        // such a name is not followed to what it points at.
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|folder| folder.modified()) else {
            continue;
        };
        if old_enough(modified, now) && std::fs::remove_dir_all(entry.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// The sweep, unless an install has begun. Holds the lock until it is done.
fn sweep(install_begun: &Mutex<bool>, temp: &Path, app_name: &str, now: SystemTime) -> usize {
    let begun = lock(install_begun);
    if *begun {
        return 0;
    }
    remove_leftovers(temp, app_name, now)
}

/// App-start hook: removes the installers earlier updates left behind, off
/// the main thread and once the window is up. Windows only: the plugin makes
/// these folders nowhere else.
pub fn clear_at_startup(app: &AppHandle) {
    if !cfg!(windows) {
        return;
    }
    // The name the plugin builds the folder's name from.
    let app_name = app.package_info().name.clone();
    let spawned = std::thread::Builder::new().name("update-leftovers".into()).spawn(move || {
        std::thread::sleep(STARTUP_DELAY);
        sweep(&INSTALL_BEGUN, &std::env::temp_dir(), &app_name, SystemTime::now());
    });
    if let Err(e) = spawned {
        log::warn!("could not start the sweep of old update installers: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: &str = "The Wired";

    /// A time by which everything made in a test is old enough.
    fn later() -> SystemTime {
        SystemTime::now() + 2 * MIN_AGE
    }

    /// A folder as the plugin leaves it: the installer inside.
    fn leftover(temp: &Path, name: &str) -> std::path::PathBuf {
        let folder = temp.join(name);
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("The Wired-0.8.3-installer.exe"), b"MZ installer").unwrap();
        folder
    }

    #[test]
    fn the_plugin_s_folder_names_match() {
        for name in [
            "The Wired-0.8.3-updater-AbC123",
            "The Wired-0.8.2-updater-000000",
            "The Wired-10.20.30-updater-zZ9",
            // Prerelease and build parts of a version.
            "The Wired-1.0.0-beta.1-updater-x9Y8z7",
            "The Wired-1.2.3+build.5-updater-aaaaaa",
            // A version that holds the marker's own letters.
            "The Wired-1.0.0-updater-updater-AbC123",
        ] {
            assert!(is_installer_folder(name, APP), "{name}");
        }
        assert!(is_installer_folder("soot-0.1.0-updater-AbC123", "soot"));
    }

    #[test]
    fn other_names_do_not_match() {
        for name in [
            "",
            "The Wired",
            "The Wired-0.8.3",
            "The Wired-0.8.3-updater",
            // No random part, no version.
            "The Wired-0.8.3-updater-",
            "The Wired--updater-AbC123",
            "The Wired-updater-AbC123",
            // Not a version.
            "The Wired-latest-updater-AbC123",
            "The Wired-v0.8.3-updater-AbC123",
            "The Wired-0.8.3 copy-updater-AbC123",
            // Another program's, however close its name.
            "The Wired Beta-0.8.3-updater-AbC123",
            "The Wired2-0.8.3-updater-AbC123",
            "Wired-0.8.3-updater-AbC123",
            "the wired-0.8.3-updater-AbC123",
            "x The Wired-0.8.3-updater-AbC123",
            // More than the plugin writes after the marker.
            "The Wired-0.8.3-updater-AbC123.bak",
            "The Wired-0.8.3-updater-AbC 123",
            "The Wired-0.8.3-updater-AbC123-old",
            "The Wired-0.8.3-updater-../AbC123",
            // The installer file itself, and other things the app makes.
            "The Wired-0.8.3-installer.exe",
            "The Wired-0.8.3-installer-AbC123",
        ] {
            assert!(!is_installer_folder(name, APP), "{name}");
        }
        // No app name matches nothing, not everything.
        assert!(!is_installer_folder("-0.8.3-updater-AbC123", ""));
        assert!(!is_installer_folder("0.8.3-updater-AbC123", ""));
    }

    #[test]
    fn a_folder_is_left_alone_until_it_is_an_hour_old() {
        let now = SystemTime::now();
        assert!(!old_enough(now, now));
        assert!(!old_enough(now - Duration::from_secs(59 * 60), now));
        assert!(old_enough(now - MIN_AGE, now));
        assert!(old_enough(now - Duration::from_secs(30 * 24 * 60 * 60), now));
        // Written "after now": the clock was moved back.
        assert!(!old_enough(now + Duration::from_secs(60), now));
    }

    #[test]
    fn old_leftovers_go_and_everything_else_stays() {
        let temp = tempfile::tempdir().unwrap();
        let ours = [
            leftover(temp.path(), "The Wired-0.8.2-updater-AbC123"),
            leftover(temp.path(), "The Wired-0.8.2-updater-dEf456"),
            leftover(temp.path(), "The Wired-0.8.3-updater-x9Y8z7"),
        ];
        // The plugin removes the file when the installer did not start.
        let empty = temp.path().join("The Wired-0.8.3-updater-000000");
        std::fs::create_dir(&empty).unwrap();

        let theirs = [
            leftover(temp.path(), "The Wired Beta-0.8.3-updater-AbC123"),
            leftover(temp.path(), "Other App-0.8.3-updater-AbC123"),
            leftover(temp.path(), "The Wired-0.8.3-updater-AbC123.bak"),
            leftover(temp.path(), "The Wired"),
        ];
        // A file with a folder's name is not a folder.
        let file = temp.path().join("The Wired-0.8.3-updater-f1Le00");
        std::fs::write(&file, b"not a folder").unwrap();

        assert_eq!(remove_leftovers(temp.path(), APP, later()), 4);

        for folder in ours.iter().chain([&empty]) {
            assert!(!folder.exists(), "{} should be gone", folder.display());
        }
        for kept in theirs.iter().chain([&file]) {
            assert!(kept.exists(), "{} should still be there", kept.display());
        }
        assert!(theirs[0].join("The Wired-0.8.3-installer.exe").exists());
    }

    #[test]
    fn a_folder_just_written_stays() {
        let temp = tempfile::tempdir().unwrap();
        let fresh = leftover(temp.path(), "The Wired-0.8.3-updater-AbC123");

        // An installer may be about to start from it.
        assert_eq!(remove_leftovers(temp.path(), APP, SystemTime::now()), 0);
        assert!(fresh.join("The Wired-0.8.3-installer.exe").exists());

        assert_eq!(remove_leftovers(temp.path(), APP, later()), 1);
        assert!(!fresh.exists());
    }

    #[test]
    fn nothing_is_removed_once_an_install_has_begun() {
        let temp = tempfile::tempdir().unwrap();
        let folder = leftover(temp.path(), "The Wired-0.8.3-updater-AbC123");

        let install_begun = Mutex::new(true);
        assert_eq!(sweep(&install_begun, temp.path(), APP, later()), 0);
        assert!(folder.join("The Wired-0.8.3-installer.exe").exists());

        let no_install = Mutex::new(false);
        assert_eq!(sweep(&no_install, temp.path(), APP, later()), 1);
        assert!(!folder.exists());
    }

    #[test]
    fn a_missing_temp_folder_is_nothing_to_do() {
        let temp = tempfile::tempdir().unwrap();
        assert_eq!(remove_leftovers(&temp.path().join("gone"), APP, later()), 0);
    }

    /// A link that carries a folder's name is left, and so is what it points
    /// at. (Making a link needs a privilege on Windows, so this runs on the
    /// other systems; the rule is the same call on all of them.)
    #[cfg(unix)]
    #[test]
    fn a_link_with_a_folder_s_name_is_not_followed() {
        let temp = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let precious = elsewhere.path().join("keep.txt");
        std::fs::write(&precious, b"keep").unwrap();
        let link = temp.path().join("The Wired-0.8.3-updater-AbC123");
        std::os::unix::fs::symlink(elsewhere.path(), &link).unwrap();

        assert_eq!(remove_leftovers(temp.path(), APP, later()), 0);
        assert!(precious.exists());
        assert!(link.symlink_metadata().is_ok());
    }
}
