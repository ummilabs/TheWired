//! Keeps the app running after its window is closed, for people who have
//! that on: notifications, calls and a self-hosted space carry on, and
//! quitting stays an explicit act (Cmd+Q, the app menu, the Dock menu).
//!
//! The decision is made here, in the native close handler, and never in a
//! JavaScript one: a page that has hung could otherwise leave a window that
//! cannot be closed. The page only tells this module what the person chose
//! (`background_set_keep_running`); until it has, closing the window ends the
//! app exactly as before.
//!
//! macOS only for now. There the Dock icon brings the window back
//! (`RunEvent::Reopen`). Windows and Linux have no such place to click, so
//! they keep closing until they get a tray icon.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager, RunEvent, Runtime, Window, WindowEvent};

const MAIN_WINDOW: &str = "main";

/// Whether this platform has a way back to a window that was hidden.
const SUPPORTED: bool = cfg!(target_os = "macos");

#[derive(Default)]
pub struct BackgroundState {
    /// The person's setting, as last pushed by the page.
    keep_running: AtomicBool,
    /// The window was closed while full screen: it is on its way out of full
    /// screen and gets hidden once it is.
    hide_after_fullscreen: AtomicBool,
}

/// Set from Settings → App, and once at startup with the stored value.
#[tauri::command]
pub fn background_set_keep_running(state: tauri::State<'_, BackgroundState>, enabled: bool) {
    state.keep_running.store(enabled, Ordering::Relaxed);
}

#[derive(Debug, PartialEq, Eq)]
enum CloseAction {
    /// Let the window close, which ends the app.
    Close,
    Hide,
    /// Hiding a full screen window leaves its empty Space behind on macOS, so
    /// leave full screen first and hide when that has finished.
    LeaveFullscreenThenHide,
}

fn close_action(supported: bool, keep_running: bool, label: &str, fullscreen: bool) -> CloseAction {
    if !supported || !keep_running || label != MAIN_WINDOW {
        CloseAction::Close
    } else if fullscreen {
        CloseAction::LeaveFullscreenThenHide
    } else {
        CloseAction::Hide
    }
}

/// Registered with `Builder::on_window_event`.
pub fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    let Some(state) = window.try_state::<BackgroundState>() else { return };
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            let action = close_action(
                SUPPORTED,
                state.keep_running.load(Ordering::Relaxed),
                window.label(),
                window.is_fullscreen().unwrap_or(false),
            );
            // The close is only called off once the window is on its way out
            // of sight: if that fails, closing must still work.
            match action {
                CloseAction::Close => {}
                CloseAction::Hide => {
                    if window.hide().is_ok() {
                        api.prevent_close();
                    }
                }
                CloseAction::LeaveFullscreenThenHide => {
                    if window.set_fullscreen(false).is_ok() {
                        state.hide_after_fullscreen.store(true, Ordering::Relaxed);
                        api.prevent_close();
                    }
                }
            }
        }
        // The last resize of the full screen exit arrives when it is over.
        WindowEvent::Resized(_)
            if window.label() == MAIN_WINDOW
                && state.hide_after_fullscreen.load(Ordering::Relaxed)
                && !window.is_fullscreen().unwrap_or(true) =>
        {
            state.hide_after_fullscreen.store(false, Ordering::Relaxed);
            let _ = window.hide();
        }
        _ => {}
    }
}

/// Called from the app's run loop for every event.
pub fn on_run_event<R: Runtime>(app: &AppHandle<R>, event: &RunEvent) {
    // A click on the Dock icon (or opening the app again) with no window on
    // screen. tao answers AppKit "not handled" in that case, so nothing else
    // brings a hidden or minimised window back.
    #[cfg(target_os = "macos")]
    if let RunEvent::Reopen { has_visible_windows: false, .. } = event {
        show_main_window(app);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, event);
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else { return };
    if let Some(state) = app.try_state::<BackgroundState>() {
        state.hide_after_fullscreen.store(false, Ordering::Relaxed);
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closing_ends_the_app_unless_the_person_asked_to_keep_it_running() {
        assert_eq!(close_action(true, false, MAIN_WINDOW, false), CloseAction::Close);
        assert_eq!(close_action(true, false, MAIN_WINDOW, true), CloseAction::Close);
    }

    #[test]
    fn closing_hides_the_main_window_when_keep_running_is_on() {
        assert_eq!(close_action(true, true, MAIN_WINDOW, false), CloseAction::Hide);
    }

    #[test]
    fn a_full_screen_window_leaves_full_screen_before_it_is_hidden() {
        assert_eq!(
            close_action(true, true, MAIN_WINDOW, true),
            CloseAction::LeaveFullscreenThenHide
        );
    }

    #[test]
    fn a_platform_with_no_way_back_to_the_window_always_closes() {
        assert_eq!(close_action(false, true, MAIN_WINDOW, false), CloseAction::Close);
        assert_eq!(close_action(false, true, MAIN_WINDOW, true), CloseAction::Close);
    }

    #[test]
    fn only_the_main_window_is_kept() {
        assert_eq!(close_action(true, true, "other", false), CloseAction::Close);
    }

    #[test]
    fn nothing_is_kept_running_until_the_page_says_so() {
        let state = BackgroundState::default();
        assert!(!state.keep_running.load(Ordering::Relaxed));
        assert!(!state.hide_after_fullscreen.load(Ordering::Relaxed));
    }

    /// The window is declared in `tauri.conf.json` with no label, which makes
    /// it "main". A label there that this module does not know would turn the
    /// setting into a no-op.
    #[test]
    fn the_configured_window_is_the_one_this_module_keeps() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json is valid JSON");
        let windows = config["app"]["windows"].as_array().expect("app.windows is a list");
        assert_eq!(windows.len(), 1);
        let label = windows[0].get("label").and_then(|l| l.as_str()).unwrap_or("main");
        assert_eq!(label, MAIN_WINDOW);
    }
}
