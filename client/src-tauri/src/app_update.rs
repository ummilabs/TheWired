//! Installing an update, which the client asks for once one is found.
//!
//! The updater plugin's own install, on Windows, puts the app away as if it
//! had already gone before it starts the installer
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
//! So the client installs through this command instead. It builds the same
//! updater (endpoints and key from `tauri.conf.json`) with nothing done before
//! the installer starts. If the installer starts, the process ends right after
//! and the system lets go of the window, the lock and the port; if it does
//! not, the app is as it was and the error goes back to the page.

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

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

/// Find, download and install the update. Answers the version installed, or
/// `None` when there is no update. On Windows a successful install ends the
/// process here (the installer starts the new version), so on Windows this
/// answers only when there is no update or the install failed.
#[tauri::command]
pub async fn app_update_install(app: AppHandle, on_event: Channel<InstallEvent>) -> Result<Option<String>, String> {
    let updater = app
        .updater_builder()
        // Replaces the plugin's `cleanup_before_exit`: see the module docs.
        .on_before_exit(|| {})
        .build()
        .map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let mut started = false;
    update
        .download_and_install(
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
            log::error!("update install failed: {e}");
            e.to_string()
        })?;
    Ok(Some(update.version.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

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

    /// The page can check for an update but not install one through the
    /// plugin, whose install hides the app before it knows the installer runs.
    #[test]
    fn the_page_may_only_check_through_the_updater_plugin() {
        for file in ["capabilities/default.json", "capabilities/localhost.json"] {
            let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(file);
            let text = std::fs::read_to_string(&path).unwrap();
            let caps: serde_json::Value = serde_json::from_str(&text).unwrap();
            let updater: Vec<&str> = caps["permissions"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|p| p.as_str())
                .filter(|p| p.starts_with("updater:"))
                .collect();
            assert_eq!(updater, ["updater:allow-check"], "{file}");
        }
    }
}
