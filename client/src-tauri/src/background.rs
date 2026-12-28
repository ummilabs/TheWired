//! Keeps the app running after its window is closed, for people who have
//! that on: notifications, calls, music and a self-hosted space carry on, and
//! quitting stays an explicit act.
//!
//! - **macOS**: the window is hidden and the Dock icon brings it back
//!   (`RunEvent::Reopen`). Quit with Cmd+Q, the app menu or the Dock menu.
//!   macOS 14 and later only: before that a hidden window's page stops
//!   running after a few minutes (see `backgroundThrottling` in
//!   `tauri.conf.json`), and an app that looks open but hears nothing is
//!   worse than one that is closed. While the window is hidden the app also
//!   keeps macOS from napping its process (`awake.rs`).
//! - **Windows and Linux**: the window is hidden behind a tray icon with Open
//!   and Quit (`tray.rs`). Only while that icon exists: with no way back, the
//!   window closes and the app ends, as it always did.
//! - **Everywhere**: starting the app a second time brings the window back
//!   (`tauri-plugin-single-instance`, registered in `lib.rs`).
//!
//! The decision is made here, in the native close handler, and never in a
//! JavaScript one: a page that has hung could otherwise leave a window that
//! cannot be closed. The page only reports two facts, the person's setting
//! (`background_set_keep_running`) and whether a call or voice channel is
//! live (`background_set_live_session`). Until it has reported the setting,
//! closing the window ends the app.
//!
//! A live microphone with no window on screen is the risk in all this, so a
//! close during a call asks first, in a native dialog.

#[cfg(target_os = "macos")]
mod awake;
mod tray;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, RunEvent, Runtime, Window, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};
use tauri_plugin_notification::NotificationExt;

pub(crate) const MAIN_WINDOW: &str = "main";

/// Sent to the page when the person chose to end the call before the window
/// goes. The page ends it and reports the session over; only then is the
/// window hidden (`client/src/features/settings/backgroundMode.ts`).
const END_LIVE_SESSION_EVENT: &str = "background:end-live-session";

/// How long the page gets to end a call. Past it the window stays on screen:
/// better a visible window than a hidden one with a live microphone.
const END_LIVE_SESSION_TIMEOUT: Duration = Duration::from_secs(8);

/// Whether the tray icon is this platform's way back to a hidden window.
/// macOS has the Dock instead.
const USES_TRAY: bool = cfg!(not(target_os = "macos"));

/// The first macOS on which a hidden window's page can be kept running.
const FIRST_MACOS_AWAKE_WHILE_HIDDEN: u32 = 14;

/// Whether a window hidden on this macOS keeps receiving messages. An
/// unreadable version counts as current: only a known old one turns this off.
fn macos_stays_awake_while_hidden(os_version: Option<&str>) -> bool {
    let major = os_version
        .and_then(|v| v.split('.').next())
        .and_then(|major| major.trim().parse::<u32>().ok());
    major.is_none_or(|major| major >= FIRST_MACOS_AWAKE_WHILE_HIDDEN)
}

/// What the page last said is live: a 1:1 call, or a voice / video channel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
enum LiveSession {
    None = 0,
    Call = 1,
    Voice = 2,
}

impl LiveSession {
    fn parse(kind: Option<&str>) -> Self {
        match kind {
            Some("call") => Self::Call,
            Some("voice") => Self::Voice,
            _ => Self::None,
        }
    }

    fn from_u8(value: u8) -> Self {
        match value {
            1 => Self::Call,
            2 => Self::Voice,
            _ => Self::None,
        }
    }

    /// (question, keep button, end button)
    fn wording(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Voice => (
                "You're in a voice channel. The Wired keeps running after its window is closed, so you would stay connected with no window on screen.",
                "Stay Connected",
                "Leave Channel",
            ),
            _ => (
                "You're in a call. The Wired keeps running after its window is closed, so the call would carry on with no window on screen.",
                "Keep Call Running",
                "End Call",
            ),
        }
    }
}

#[derive(Default)]
pub struct BackgroundState {
    /// The person's setting, as last pushed by the page, and only while there
    /// is a way back to a hidden window.
    keep_running: AtomicBool,
    /// A `LiveSession`, as last pushed by the page.
    live_session: AtomicU8,
    /// The window was closed while full screen: it is on its way out of full
    /// screen and gets hidden once it is.
    hide_after_fullscreen: AtomicBool,
    /// The "you're in a call" question is on screen.
    asking: AtomicBool,
    /// The person chose to end the call: hide the window once the page says
    /// the session is over. Holds the number of that request, 0 for none.
    hide_when_session_ends: AtomicU32,
    end_requests: AtomicU32,
    /// The first-close hint needs no more thought in this run.
    hint_settled: AtomicBool,
    /// What waits in the bell, for the tray icon.
    unread: std::sync::Mutex<tray::Unread>,
    /// Keeps macOS from napping the app while the window is hidden.
    #[cfg(target_os = "macos")]
    awake: awake::Awake,
}

/// Set from Settings → App, and once at startup with the stored value.
/// Answers whether closing the window will now keep the app running: false
/// when it was turned off, when this desktop has no tray to come back from,
/// and on a macOS too old to keep a hidden window awake.
///
/// Not `async` on purpose: Tauri runs it on the main thread, where the tray
/// icon has to be created.
#[tauri::command]
pub fn background_set_keep_running(
    app: AppHandle,
    state: tauri::State<'_, BackgroundState>,
    enabled: bool,
) -> bool {
    let active = if !USES_TRAY {
        enabled && macos_stays_awake_while_hidden(sysinfo::System::os_version().as_deref())
    } else if enabled {
        tray::ensure(&app, current_unread(&state))
    } else {
        tray::remove(&app);
        false
    };
    state.keep_running.store(active, Ordering::Relaxed);
    settle_awake(&app);
    active
}

/// Takes the tray icon out of sight while an update hands over to its
/// installer, and brings it back when the installer did not start
/// (`app_update.rs`). The icon stays in place either way, so the setting and
/// what closing the window does are unchanged; a second start of the app
/// still brings the window back in the moment between the two.
pub fn set_tray_visible<R: Runtime>(app: &AppHandle<R>, visible: bool) {
    tray::set_visible(app, visible);
}

fn current_unread(state: &BackgroundState) -> tray::Unread {
    state.unread.lock().map(|u| *u).unwrap_or_default()
}

/// What waits in the bell (the page's count of notifications that count, and
/// whether quiet ones wait), shown on the tray icon where there is one. Kept
/// when there is none, for the icon made when "keep running" is turned on.
///
/// Not `async` on purpose: Tauri runs it on the main thread, where the tray
/// icon has to be changed.
#[tauri::command]
pub fn background_set_unread(app: AppHandle, state: tauri::State<'_, BackgroundState>, count: u32, quiet: bool) {
    let next = tray::Unread { count, quiet };
    let prev = match state.unread.lock() {
        Ok(mut unread) => std::mem::replace(&mut *unread, next),
        Err(_) => return,
    };
    if prev != next {
        tray::show_unread(&app, prev, next);
    }
}

/// `kind` is "call", "voice", or null when nothing is live.
#[tauri::command]
pub fn background_set_live_session(
    app: AppHandle,
    state: tauri::State<'_, BackgroundState>,
    kind: Option<String>,
) {
    let session = LiveSession::parse(kind.as_deref());
    state.live_session.store(session as u8, Ordering::Relaxed);
    // The call the person asked to end is over: now the window can go.
    if session == LiveSession::None && state.hide_when_session_ends.swap(0, Ordering::Relaxed) != 0 {
        if let Some(window) = main_window(&app) {
            send_to_background(&window, &state);
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum CloseAction {
    /// Let the window close, which ends the app.
    Close,
    Hide,
    /// A call or voice channel is live: ask before the window goes.
    Ask,
    /// The question is already on screen: nothing more to do.
    Ignore,
}

fn close_action(keep_running: bool, label: &str, session: LiveSession, asking: bool) -> CloseAction {
    if !keep_running || label != MAIN_WINDOW {
        CloseAction::Close
    } else if asking {
        CloseAction::Ignore
    } else if session != LiveSession::None {
        CloseAction::Ask
    } else {
        CloseAction::Hide
    }
}

/// What the person answered to the question about a live call.
#[derive(Debug, PartialEq, Eq)]
enum Answer {
    Keep,
    End,
    Cancel,
}

/// The dialog reports a custom button by its label on every platform; the
/// plain variants are accepted too in case one maps them back.
fn answer(result: &MessageDialogResult, keep: &str, end: &str) -> Answer {
    match result {
        MessageDialogResult::Custom(label) if label == keep => Answer::Keep,
        MessageDialogResult::Custom(label) if label == end => Answer::End,
        MessageDialogResult::Yes | MessageDialogResult::Ok => Answer::Keep,
        MessageDialogResult::No => Answer::End,
        _ => Answer::Cancel,
    }
}

/// Registered with `Builder::on_window_event`.
pub fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    let Some(state) = window.try_state::<BackgroundState>() else { return };
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            let session = LiveSession::from_u8(state.live_session.load(Ordering::Relaxed));
            match close_action(
                state.keep_running.load(Ordering::Relaxed),
                window.label(),
                session,
                state.asking.load(Ordering::Relaxed),
            ) {
                CloseAction::Close => {}
                CloseAction::Ignore => api.prevent_close(),
                // The close is only called off once the window is on its way
                // out of sight: if that fails, closing must still work.
                CloseAction::Hide => {
                    if send_to_background(window, &state) {
                        api.prevent_close();
                    }
                }
                CloseAction::Ask => {
                    api.prevent_close();
                    ask_about_live_session(window, &state, session);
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
            settle_awake(window.app_handle());
        }
        // Back in front, by whichever way. The page brings the window back
        // itself after a click on a notification, without asking here.
        WindowEvent::Focused(true) if window.label() == MAIN_WINDOW => settle_awake(window.app_handle()),
        _ => {}
    }
}

fn main_window<R: Runtime>(app: &AppHandle<R>) -> Option<Window<R>> {
    app.get_webview_window(MAIN_WINDOW).map(|w| w.as_ref().window())
}

/// Hides the window, leaving the app running. Answers whether it is on its
/// way out of sight.
fn send_to_background<R: Runtime>(window: &Window<R>, state: &BackgroundState) -> bool {
    // Hiding a full screen window leaves its empty Space behind on macOS, so
    // leave full screen first and hide when that has finished (`Resized`).
    let going = if window.is_fullscreen().unwrap_or(false) {
        let leaving = window.set_fullscreen(false).is_ok();
        state.hide_after_fullscreen.store(leaving, Ordering::Relaxed);
        leaving
    } else {
        window.hide().is_ok()
    };
    settle_awake(window.app_handle());
    if going {
        hint_on_first_close(window.app_handle(), state);
    }
    going
}

fn ask_about_live_session<R: Runtime>(window: &Window<R>, state: &BackgroundState, session: LiveSession) {
    state.asking.store(true, Ordering::Relaxed);
    let (question, keep, end) = session.wording();
    let app = window.app_handle().clone();
    app.dialog()
        .message(question)
        .title("The Wired")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::YesNoCancelCustom(
            keep.to_string(),
            end.to_string(),
            "Cancel".to_string(),
        ))
        .parent(window)
        .show_with_result({
            let app = app.clone();
            move |result| on_answer(&app, answer(&result, keep, end))
        });
}

fn on_answer<R: Runtime>(app: &AppHandle<R>, answer: Answer) {
    let Some(state) = app.try_state::<BackgroundState>() else { return };
    state.asking.store(false, Ordering::Relaxed);
    let Some(window) = main_window(app) else { return };
    match answer {
        Answer::Cancel => {}
        Answer::Keep => {
            send_to_background(&window, &state);
        }
        Answer::End => {
            // It may have ended while the question was up.
            if LiveSession::from_u8(state.live_session.load(Ordering::Relaxed)) == LiveSession::None {
                send_to_background(&window, &state);
                return;
            }
            let request = state.end_requests.fetch_add(1, Ordering::Relaxed).wrapping_add(1).max(1);
            state.hide_when_session_ends.store(request, Ordering::Relaxed);
            let _ = app.emit(END_LIVE_SESSION_EVENT, ());
            // A page that never answers (it has hung) must not leave the
            // window to be hidden by some later, unrelated report.
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(END_LIVE_SESSION_TIMEOUT);
                if let Some(state) = app.try_state::<BackgroundState>() {
                    let _ = state.hide_when_session_ends.compare_exchange(
                        request,
                        0,
                        Ordering::Relaxed,
                        Ordering::Relaxed,
                    );
                }
            });
        }
    }
}

/// Called from the app's run loop for every event.
pub fn on_run_event<R: Runtime>(app: &AppHandle<R>, event: &RunEvent) {
    #[cfg(target_os = "macos")]
    match event {
        // A click on the Dock icon with no window on screen. tao answers
        // AppKit "not handled" in that case, so nothing else brings a hidden
        // or minimised window back.
        RunEvent::Reopen { has_visible_windows: false, .. } => show_main_window(app),
        // Quit from the background: nothing is left to stay awake for.
        RunEvent::Exit => {
            if let Some(state) = app.try_state::<BackgroundState>() {
                state.awake.set(false);
            }
        }
        _ => {}
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, event);
}

/// The way back: the Dock icon, the tray icon, or starting the app again.
pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else { return };
    if let Some(state) = app.try_state::<BackgroundState>() {
        state.hide_after_fullscreen.store(false, Ordering::Relaxed);
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    settle_awake(app);
}

// ── awake while hidden (macOS) ─────────────────────────────────────────────

/// Whether macOS is to be kept from napping the app (`awake.rs`): while the
/// window is closed to the background, which only happens with keep-running
/// on. A minimised window also reports that it is not visible, and is left to
/// macOS like one behind other windows. A window that cannot be read counts
/// as on screen.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn held_awake(keep_running: bool, visible: Option<bool>, minimized: Option<bool>) -> bool {
    keep_running && visible == Some(false) && minimized == Some(false)
}

/// Holds the nap off or lets go, by where the window is now. Called after
/// anything that may have taken it off screen or brought it back. It reads
/// the window instead of being told: a hide asked for from another thread has
/// not happened yet when that call returns. Run on the main thread for the
/// same reason, where it waits in line behind that hide.
fn settle_awake<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let Some(state) = handle.try_state::<BackgroundState>() else { return };
            let window = main_window(&handle);
            let visible = window.as_ref().and_then(|window| window.is_visible().ok());
            let minimized = window.as_ref().and_then(|window| window.is_minimized().ok());
            state.awake.set(held_awake(state.keep_running.load(Ordering::Relaxed), visible, minimized));
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

// ── first-close hint ───────────────────────────────────────────────────────

const HINT_TITLE: &str = "The Wired is still running";

fn hint_body() -> &'static str {
    if cfg!(target_os = "macos") {
        "Closing the window keeps it in the background, so notifications and calls still reach you. Quit with ⌘Q. You can change this in Settings → App."
    } else {
        "Closing the window keeps it in the background, so notifications and calls still reach you. Quit from its tray icon. You can change this in Settings → App."
    }
}

fn hint_marker<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    let dir = app.path().app_local_data_dir().ok()?;
    Some(dir.join(format!("background_hint_shown{}", crate::keystore::instance_suffix())))
}

fn hint_was_shown(marker: &Path) -> bool {
    marker.exists()
}

fn record_hint_shown(marker: &Path) {
    if let Some(dir) = marker.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(marker, b"");
}

/// The first time a window is closed to the background, one OS notification
/// says the app is still running and how to quit. Once per install: an empty
/// file records it. This is the one OS notification that does not come from
/// the page (see "OS Notifications" in CLAUDE.md): it must not depend on it.
fn hint_on_first_close<R: Runtime>(app: &AppHandle<R>, state: &BackgroundState) {
    if state.hint_settled.swap(true, Ordering::Relaxed) {
        return;
    }
    let Some(marker) = hint_marker(app) else { return };
    if hint_was_shown(&marker) {
        return;
    }
    let shown = app.notification().builder().title(HINT_TITLE).body(hint_body()).show();
    match shown {
        Ok(()) => record_hint_shown(&marker),
        // Try again on the next run rather than never.
        Err(e) => log::warn!("could not show the background hint: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: LiveSession = LiveSession::None;

    #[test]
    fn closing_ends_the_app_unless_it_is_kept_running() {
        assert_eq!(close_action(false, MAIN_WINDOW, NONE, false), CloseAction::Close);
        // Not even a live call changes that: with nothing to come back
        // through, the window must close.
        assert_eq!(close_action(false, MAIN_WINDOW, LiveSession::Call, false), CloseAction::Close);
        assert_eq!(close_action(false, MAIN_WINDOW, LiveSession::Voice, true), CloseAction::Close);
    }

    #[test]
    fn closing_hides_the_main_window_when_keep_running_is_on() {
        assert_eq!(close_action(true, MAIN_WINDOW, NONE, false), CloseAction::Hide);
    }

    #[test]
    fn closing_during_a_call_or_in_a_voice_channel_asks_first() {
        assert_eq!(close_action(true, MAIN_WINDOW, LiveSession::Call, false), CloseAction::Ask);
        assert_eq!(close_action(true, MAIN_WINDOW, LiveSession::Voice, false), CloseAction::Ask);
    }

    #[test]
    fn closing_again_while_the_question_is_up_does_nothing() {
        assert_eq!(close_action(true, MAIN_WINDOW, LiveSession::Call, true), CloseAction::Ignore);
        assert_eq!(close_action(true, MAIN_WINDOW, NONE, true), CloseAction::Ignore);
    }

    #[test]
    fn only_the_main_window_is_kept() {
        assert_eq!(close_action(true, "other", NONE, false), CloseAction::Close);
        assert_eq!(close_action(true, "other", LiveSession::Call, false), CloseAction::Close);
    }

    #[test]
    fn nothing_is_kept_running_until_the_page_says_so() {
        let state = BackgroundState::default();
        assert!(!state.keep_running.load(Ordering::Relaxed));
        assert_eq!(LiveSession::from_u8(state.live_session.load(Ordering::Relaxed)), NONE);
        assert!(!state.asking.load(Ordering::Relaxed));
        assert_eq!(state.hide_when_session_ends.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn the_page_reports_a_call_a_voice_channel_or_nothing() {
        assert_eq!(LiveSession::parse(Some("call")), LiveSession::Call);
        assert_eq!(LiveSession::parse(Some("voice")), LiveSession::Voice);
        assert_eq!(LiveSession::parse(None), NONE);
        // Anything unknown counts as nothing live, never as a reason to ask.
        assert_eq!(LiveSession::parse(Some("")), NONE);
        assert_eq!(LiveSession::parse(Some("CALL")), NONE);
        for session in [NONE, LiveSession::Call, LiveSession::Voice] {
            assert_eq!(LiveSession::from_u8(session as u8), session);
        }
        assert_eq!(LiveSession::from_u8(200), NONE);
    }

    #[test]
    fn the_answer_is_read_from_the_button_that_was_pressed() {
        for session in [LiveSession::Call, LiveSession::Voice] {
            let (_, keep, end) = session.wording();
            assert_ne!(keep, end);
            let custom = |label: &str| MessageDialogResult::Custom(label.to_string());
            assert_eq!(answer(&custom(keep), keep, end), Answer::Keep);
            assert_eq!(answer(&custom(end), keep, end), Answer::End);
            assert_eq!(answer(&custom("Cancel"), keep, end), Answer::Cancel);
            // Anything unexpected leaves the window where it is.
            assert_eq!(answer(&custom("something else"), keep, end), Answer::Cancel);
            assert_eq!(answer(&MessageDialogResult::Cancel, keep, end), Answer::Cancel);
            assert_eq!(answer(&MessageDialogResult::Yes, keep, end), Answer::Keep);
            assert_eq!(answer(&MessageDialogResult::No, keep, end), Answer::End);
        }
    }

    #[test]
    fn the_question_says_what_is_live() {
        assert!(LiveSession::Call.wording().0.contains("in a call"));
        assert!(LiveSession::Voice.wording().0.contains("in a voice channel"));
    }

    #[test]
    fn the_first_close_hint_is_shown_once() {
        let dir = tempfile::tempdir().unwrap();
        // The data folder may not exist yet on a first run.
        let marker = dir.path().join("not-created-yet").join("background_hint_shown");
        assert!(!hint_was_shown(&marker));
        record_hint_shown(&marker);
        assert!(hint_was_shown(&marker));
    }

    #[test]
    fn the_hint_says_how_to_quit_on_this_platform() {
        let way_out = if cfg!(target_os = "macos") { "⌘Q" } else { "tray icon" };
        assert!(hint_body().contains(way_out), "{}", hint_body());
        assert!(hint_body().contains("Settings → App"));
    }

    #[test]
    fn a_macos_that_cannot_keep_a_hidden_window_awake_does_not_hide() {
        assert!(!macos_stays_awake_while_hidden(Some("13.6.1")));
        assert!(!macos_stays_awake_while_hidden(Some("12.7")));
        assert!(macos_stays_awake_while_hidden(Some("14.0")));
        assert!(macos_stays_awake_while_hidden(Some("15.3.1")));
        assert!(macos_stays_awake_while_hidden(Some("27.2")));
        // Only a known old version turns it off.
        assert!(macos_stays_awake_while_hidden(None));
        assert!(macos_stays_awake_while_hidden(Some("")));
        assert!(macos_stays_awake_while_hidden(Some("unknown")));
    }

    /// The version above is the one `backgroundThrottling` starts to work on,
    /// and it only matters while the app still installs on something older.
    #[test]
    fn the_hidden_window_setting_is_still_in_the_config() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json is valid JSON");
        assert_eq!(config["app"]["windows"][0]["backgroundThrottling"], "disabled");
    }

    #[test]
    fn the_nap_is_held_off_only_while_the_window_is_closed_to_the_background() {
        const HIDDEN: Option<bool> = Some(false);
        const IN_PLACE: Option<bool> = Some(false);
        assert!(held_awake(true, HIDDEN, IN_PLACE));
        // Back on screen: macOS decides again.
        assert!(!held_awake(true, Some(true), IN_PLACE));
        // Minimised, which macOS also reports as not visible.
        assert!(!held_awake(true, HIDDEN, Some(true)));
        // Not kept running: a window out of sight is not this module's doing.
        assert!(!held_awake(false, HIDDEN, IN_PLACE));
        assert!(!held_awake(false, Some(true), IN_PLACE));
        // No window, or one that cannot be read: nothing is held on a guess.
        assert!(!held_awake(true, None, None));
        assert!(!held_awake(true, HIDDEN, None));
        assert!(!held_awake(true, None, IN_PLACE));
    }

    #[test]
    fn only_macos_goes_without_a_tray_icon() {
        assert_eq!(USES_TRAY, !cfg!(target_os = "macos"));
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
