//! Restarting the app, which the client asks for once an update is installed.
//!
//! macOS needs its own way. Tauri restarts by asking LaunchServices for a
//! *new instance* of the bundle (`open -n`) while this one is still running.
//! The Dock ties its pinned icon to the instance that was there first, so the
//! new one gets a second icon of its own; when the old instance then exits,
//! the pinned icon looks like the app is closed and the running app sits on a
//! duplicate. Opening the app the ordinary way only once this process is gone
//! starts a single instance, which the Dock shows on the pinned icon.
//!
//! So a small helper process outlives this one: it waits for our pid to
//! disappear and then runs a plain `open`. Windows and Linux have no such
//! notion and keep Tauri's restart.

use tauri::AppHandle;

/// Restart the app. On macOS, exits and comes back as one instance; elsewhere
/// (and when not running from an app bundle, as in `tauri dev`) this is
/// Tauri's own restart.
#[tauri::command]
pub fn app_relaunch(app: AppHandle) {
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        let bundle = tauri::process::current_binary(&app.env())
            .ok()
            .and_then(|exe| helper::bundle_root(&exe));
        if let Some(bundle) = bundle {
            match helper::open_once_gone(std::process::id(), &bundle, helper::OPEN, helper::PATIENCE_TENTHS) {
                // A normal exit, so the app's shutdown runs first. The helper
                // takes it from there.
                Ok(()) => return app.exit(0),
                Err(e) => log::warn!("could not start the relaunch helper, restarting directly: {e}"),
            }
        }
    }
    app.request_restart();
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod helper {
    use std::os::unix::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};

    pub const OPEN: &str = "/usr/bin/open";

    /// How long the helper waits for the old process, in tenths of a second.
    /// An exit takes well under a second; past this it is stuck.
    pub const PATIENCE_TENTHS: u32 = 150;

    /// `$0` the pid to wait for, `$1` the app bundle, `$2` the `open` program,
    /// `$3` the patience. Everything variable arrives as an argument, never
    /// inside the script text.
    ///
    /// The short pause after the process is gone lets LaunchServices notice:
    /// a plain `open` of an app it still lists as running only activates it,
    /// and nothing would come back. If the old process never goes away, the
    /// last resort is what Tauri does: a new instance beside it (`-n`).
    const WAIT_THEN_OPEN: &str = r#"
i=0
while /bin/kill -0 "$0" 2>/dev/null && [ "$i" -lt "$3" ]; do
  /bin/sleep 0.1
  i=$((i+1))
done
if /bin/kill -0 "$0" 2>/dev/null; then
  exec "$2" -n "$1"
fi
/bin/sleep 0.3
exec "$2" "$1"
"#;

    /// `<X>.app` when `exe` is `<X>.app/Contents/MacOS/<binary>`.
    pub fn bundle_root(exe: &Path) -> Option<PathBuf> {
        let macos = exe.parent()?;
        let contents = macos.parent()?;
        let bundle = contents.parent()?;
        let named = |dir: &Path, name: &str| dir.file_name().is_some_and(|n| n == name);
        let is_app = bundle.extension().is_some_and(|ext| ext == "app");
        (named(macos, "MacOS") && named(contents, "Contents") && is_app).then(|| bundle.to_path_buf())
    }

    /// Start the helper that opens `bundle` once process `pid` is gone. It is
    /// detached (its own process group, no stdio of ours), so it survives us.
    pub fn open_once_gone(pid: u32, bundle: &Path, open: &str, patience_tenths: u32) -> std::io::Result<()> {
        Command::new("/bin/sh")
            .arg("-c")
            .arg(WAIT_THEN_OPEN)
            .arg(pid.to_string())
            .arg(bundle)
            .arg(open)
            .arg(patience_tenths.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .map(|_| ())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::time::{Duration, Instant};

        #[test]
        fn finds_the_bundle_an_executable_runs_from() {
            assert_eq!(
                bundle_root(Path::new("/Applications/The Wired.app/Contents/MacOS/the-wired")),
                Some(PathBuf::from("/Applications/The Wired.app"))
            );
        }

        #[test]
        fn a_bare_binary_has_no_bundle() {
            // `tauri dev` and `cargo run`.
            assert_eq!(bundle_root(Path::new("/repo/client/src-tauri/target/debug/the-wired")), None);
            // The right folder names without an `.app` around them.
            assert_eq!(bundle_root(Path::new("/tmp/Contents/MacOS/the-wired")), None);
            assert_eq!(bundle_root(Path::new("/tmp/Thing.app/Contents/Resources/the-wired")), None);
            assert_eq!(bundle_root(Path::new("the-wired")), None);
        }

        /// The script as the app runs it, with a recorder standing in for
        /// `open`: it writes the arguments it was called with to a file. The
        /// file is written under another name and renamed into place, so it
        /// is never seen empty: a redirect creates it before `printf` has
        /// written a line, and a test reading it then would see a call with
        /// no arguments.
        struct Recorder {
            dir: tempfile::TempDir,
        }

        impl Recorder {
            fn new() -> Self {
                use std::os::unix::fs::PermissionsExt;
                let dir = tempfile::tempdir().unwrap();
                let program = dir.path().join("open");
                std::fs::write(&program, "#!/bin/sh\nd=\"$(dirname \"$0\")\"\nprintf '%s\\n' \"$@\" > \"$d/called.part\" && mv \"$d/called.part\" \"$d/called\"\n").unwrap();
                std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
                Self { dir }
            }

            fn program(&self) -> String {
                self.dir.path().join("open").to_string_lossy().into_owned()
            }

            fn called_with(&self) -> Option<Vec<String>> {
                let text = std::fs::read_to_string(self.dir.path().join("called")).ok()?;
                Some(text.lines().map(str::to_string).collect())
            }

            fn wait_for_call(&self) -> Vec<String> {
                let deadline = Instant::now() + Duration::from_secs(10);
                loop {
                    if let Some(args) = self.called_with() {
                        return args;
                    }
                    assert!(Instant::now() < deadline, "the helper never opened the app");
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        }

        fn sleeper(seconds: &str) -> std::process::Child {
            Command::new("/bin/sleep").arg(seconds).spawn().unwrap()
        }

        #[test]
        fn opens_the_app_only_after_the_old_process_is_gone_and_as_one_instance() {
            let recorder = Recorder::new();
            let mut old = sleeper("30");
            // A path with a space, like the real one.
            let bundle = Path::new("/Applications/The Wired.app");

            open_once_gone(old.id(), bundle, &recorder.program(), 100).unwrap();
            std::thread::sleep(Duration::from_millis(700));
            assert_eq!(recorder.called_with(), None, "opened while the old process was still running");

            old.kill().unwrap();
            old.wait().unwrap();

            // No `-n`: with the old process gone, an ordinary open starts the
            // one and only instance.
            assert_eq!(recorder.wait_for_call(), vec!["/Applications/The Wired.app"]);
        }

        #[test]
        fn a_process_that_never_exits_still_gets_the_app_back_as_a_new_instance() {
            let recorder = Recorder::new();
            let mut old = sleeper("30");

            // Half a second of patience.
            open_once_gone(old.id(), Path::new("/Applications/The Wired.app"), &recorder.program(), 5).unwrap();

            assert_eq!(recorder.wait_for_call(), vec!["-n", "/Applications/The Wired.app"]);
            old.kill().unwrap();
            old.wait().unwrap();
        }

        #[test]
        fn the_app_is_opened_through_the_system_open_command() {
            assert_eq!(OPEN, "/usr/bin/open");
            // The script names no program of its own to launch the app with.
            assert!(!WAIT_THEN_OPEN.contains("open "));
        }
    }
}
