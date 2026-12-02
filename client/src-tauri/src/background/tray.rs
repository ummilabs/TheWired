//! The tray icon: where a window closed to the background is found again on
//! Windows and Linux, and where the app is quit from. It exists only while
//! "keep running in the background" is on.

use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Runtime};

const TRAY_ID: &str = "background";
const OPEN: &str = "background-open";
const QUIT: &str = "background-quit";

/// Makes sure the tray icon is there. False when it could not be created:
/// the caller then leaves closing the window as it was, since a hidden app
/// with no icon could be neither reached nor quit.
pub fn ensure<R: Runtime>(app: &AppHandle<R>) -> bool {
    if app.tray_by_id(TRAY_ID).is_some() {
        return true;
    }
    // On Linux the indicator library is loaded on first use, and the loader
    // panics when the system has none.
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| build(app))) {
        Ok(Ok(())) => true,
        Ok(Err(e)) => {
            log::warn!("no tray icon, so closing the window will end the app: {e}");
            false
        }
        Err(_) => {
            log::warn!("no tray icon (the system has no indicator library), so closing the window will end the app");
            false
        }
    }
}

pub fn remove<R: Runtime>(app: &AppHandle<R>) {
    let _ = app.remove_tray_by_id(TRAY_ID);
}

fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let open = MenuItemBuilder::with_id(OPEN, "Open The Wired").build(app)?;
    let quit = MenuItemBuilder::with_id(QUIT, "Quit The Wired").build(app)?;
    let menu = MenuBuilder::new(app).item(&open).separator().item(&quit).build()?;

    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("The Wired")
        .menu(&menu)
        // A left click opens the window (Windows); the menu is on the right
        // button. Linux indicators report no clicks and always show the menu.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            OPEN => super::show_main_window(app),
            // Ends through the app's normal exit, which runs its shutdown.
            QUIT => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                super::show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}
