//! What this build of the app is: the platform and architecture it was
//! compiled for.
//!
//! Project notices can be addressed to one platform or one architecture
//! ("the arm64 build of this version must not be used"). The page cannot work
//! that out by itself: the macOS webview says "Intel" on Apple silicon, and no
//! webview knows which build of the app it is running in. So it asks here, and
//! gets the compiler's own answer.

use serde::Serialize;

#[derive(Serialize)]
pub struct BuildTarget {
    /// `std::env::consts::OS`: "windows", "macos" or "linux" for the builds we ship.
    os: &'static str,
    /// `std::env::consts::ARCH`: "x86_64" or "aarch64" for the builds we ship.
    arch: &'static str,
}

/// The platform and architecture this binary was built for. A build under
/// Rosetta or x64 emulation answers what it is, not what the processor is,
/// which is what a notice about a build has to match.
#[tauri::command]
pub fn app_build_target() -> BuildTarget {
    BuildTarget { os: std::env::consts::OS, arch: std::env::consts::ARCH }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The client maps exactly these names (`noticeAudience.ts`); anything else
    // reads as "unknown" there and matches no notice that names a platform or
    // an architecture. A new target has to be added on both sides.
    #[test]
    fn the_names_are_ones_the_client_knows() {
        let target = app_build_target();
        assert!(["windows", "macos", "linux"].contains(&target.os), "os: {}", target.os);
        assert!(["x86_64", "aarch64"].contains(&target.arch), "arch: {}", target.arch);
    }

    #[test]
    fn it_is_sent_as_os_and_arch() {
        let json = serde_json::to_value(app_build_target()).unwrap();
        assert_eq!(json["os"], std::env::consts::OS);
        assert_eq!(json["arch"], std::env::consts::ARCH);
        assert_eq!(json.as_object().unwrap().len(), 2);
    }
}
