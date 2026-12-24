//! The tray icon: where a window closed to the background is found again on
//! Windows and Linux, and where the app is quit from. It exists only while
//! "keep running in the background" is on.
//!
//! It also shows what waits in the bell, for a window that is out of sight:
//! a red dot for notifications that count (replies, mentions, messages), a
//! dot in the app's colour when only quiet ones wait (reactions, posts of
//! people subscribed to), and the count in its tooltip.

use tauri::image::Image;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Runtime};

const TRAY_ID: &str = "background";
const OPEN: &str = "background-open";
const QUIT: &str = "background-quit";

/// The dot for notifications that count.
const LOUD_DOT: [u8; 4] = [229, 72, 77, 255];
/// The dot when only quiet notifications wait: the app's primary colour.
const QUIET_DOT: [u8; 4] = [102, 110, 219, 255];

/// What waits in the bell, as the page last reported it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Unread {
    /// Notifications that count, each event of a group included.
    pub count: u32,
    /// Quiet notifications wait too.
    pub quiet: bool,
}

impl Unread {
    /// The dot's colour, or None for no dot.
    pub fn dot(self) -> Option<[u8; 4]> {
        if self.count > 0 {
            Some(LOUD_DOT)
        } else if self.quiet {
            Some(QUIET_DOT)
        } else {
            None
        }
    }

    pub fn tooltip(self) -> String {
        match self.count {
            0 if self.quiet => "The Wired: new activity".to_string(),
            0 => "The Wired".to_string(),
            n if n > 99 => "The Wired: 99+ unread".to_string(),
            n => format!("The Wired: {n} unread"),
        }
    }
}

/// The icon's pixels (RGBA, row by row) with a round dot in the bottom-right
/// corner, cut out from the icon by a transparent ring so it reads on a
/// light or a dark taskbar. Pure: the tests draw with it directly.
pub fn with_dot(rgba: &[u8], width: u32, height: u32, color: [u8; 4]) -> Vec<u8> {
    let mut out = rgba.to_vec();
    if width == 0 || height == 0 || out.len() < (width * height * 4) as usize {
        return out;
    }
    let size = width.min(height) as f32;
    let radius = size * 0.24;
    let ring = (size * 0.06).max(1.0);
    let cx = width as f32 - radius - ring;
    let cy = height as f32 - radius - ring;
    for y in 0..height {
        for x in 0..width {
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let d = (dx * dx + dy * dy).sqrt();
            if d > radius + ring + 0.5 {
                continue;
            }
            let i = ((y * width + x) * 4) as usize;
            // How much of the pixel the dot covers (smooths its edge).
            let cover = (radius + 0.5 - d).clamp(0.0, 1.0);
            // The ring clears what is under it; its outer edge fades back.
            let keep = (d - radius - ring + 0.5).clamp(0.0, 1.0);
            let under_alpha = out[i + 3] as f32 * keep * (1.0 - cover);
            let alpha = color[3] as f32 * cover + under_alpha;
            for c in 0..3 {
                let under = out[i + c] as f32 * under_alpha;
                let dot = color[c] as f32 * color[3] as f32 * cover;
                out[i + c] = if alpha > 0.0 { ((under + dot) / alpha).round() as u8 } else { 0 };
            }
            out[i + 3] = alpha.round().min(255.0) as u8;
        }
    }
    out
}

/// The tray icon for `unread`: the app's icon, with a dot when one is due.
fn icon_for<R: Runtime>(app: &AppHandle<R>, unread: Unread) -> Option<Image<'static>> {
    let base = app.default_window_icon()?;
    Some(match unread.dot() {
        Some(color) => Image::new_owned(
            with_dot(base.rgba(), base.width(), base.height(), color),
            base.width(),
            base.height(),
        ),
        None => base.clone().to_owned(),
    })
}

/// Show `next` on the tray icon, if there is one. `prev` is what it showed:
/// the icon is redrawn only when the dot changes (Linux writes every new icon
/// to a file), the tooltip only when its words do.
pub fn show_unread<R: Runtime>(app: &AppHandle<R>, prev: Unread, next: Unread) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    apply(app, &tray, Some(prev), next);
}

fn apply<R: Runtime>(app: &AppHandle<R>, tray: &TrayIcon<R>, prev: Option<Unread>, next: Unread) {
    if prev.map(Unread::dot) != Some(next.dot()) {
        if let Some(icon) = icon_for(app, next) {
            let _ = tray.set_icon(Some(icon));
        }
    }
    if prev.map(Unread::tooltip) != Some(next.tooltip()) {
        let _ = tray.set_tooltip(Some(next.tooltip()));
    }
}

/// Makes sure the tray icon is there, showing `unread`. False when it could
/// not be created: the caller then leaves closing the window as it was,
/// since a hidden app with no icon could be neither reached nor quit.
pub fn ensure<R: Runtime>(app: &AppHandle<R>, unread: Unread) -> bool {
    if app.tray_by_id(TRAY_ID).is_some() {
        return true;
    }
    // On Linux the indicator library is loaded on first use, and the loader
    // panics when the system has none.
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| build(app, unread))) {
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

/// Takes the icon out of sight, or brings it back, without removing it: its
/// picture, tooltip and menu stay as they are. For the moment an update hands
/// over to its installer (`app_update.rs`), where the process ends without
/// its usual shutdown and Windows would keep showing the icon of a program
/// that is gone.
pub fn set_visible<R: Runtime>(app: &AppHandle<R>, visible: bool) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    if let Err(e) = tray.set_visible(visible) {
        log::warn!("could not {} the tray icon: {e}", if visible { "show" } else { "hide" });
    }
}

fn build<R: Runtime>(app: &AppHandle<R>, unread: Unread) -> tauri::Result<()> {
    let open = MenuItemBuilder::with_id(OPEN, "Open The Wired").build(app)?;
    let quit = MenuItemBuilder::with_id(QUIT, "Quit The Wired").build(app)?;
    let menu = MenuBuilder::new(app).item(&open).separator().item(&quit).build()?;

    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(unread.tooltip())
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
    if let Some(icon) = icon_for(app, unread) {
        tray = tray.icon(icon);
    }
    tray.build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pixel(rgba: &[u8], width: u32, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * width + x) * 4) as usize;
        [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]
    }

    #[test]
    fn a_dot_only_when_something_waits() {
        assert_eq!(Unread::default().dot(), None);
        assert_eq!(Unread { count: 0, quiet: true }.dot(), Some(QUIET_DOT));
        assert_eq!(Unread { count: 2, quiet: true }.dot(), Some(LOUD_DOT));
    }

    #[test]
    fn the_tooltip_counts_what_counts() {
        assert_eq!(Unread::default().tooltip(), "The Wired");
        assert_eq!(Unread { count: 0, quiet: true }.tooltip(), "The Wired: new activity");
        assert_eq!(Unread { count: 3, quiet: true }.tooltip(), "The Wired: 3 unread");
        assert_eq!(Unread { count: 250, quiet: false }.tooltip(), "The Wired: 99+ unread");
    }

    #[test]
    fn the_dot_sits_in_the_bottom_right_corner_and_leaves_the_rest() {
        let (w, h) = (32u32, 32u32);
        let icon = [10u8, 20, 30, 255].repeat((w * h) as usize);
        let out = with_dot(&icon, w, h, LOUD_DOT);
        assert_eq!(out.len(), icon.len());
        // Top-left and the middle are the icon, untouched.
        assert_eq!(pixel(&out, w, 0, 0), [10, 20, 30, 255]);
        assert_eq!(pixel(&out, w, 12, 12), [10, 20, 30, 255]);
        // The dot's centre is the dot's colour.
        let r = 32.0 * 0.24;
        let ring = 32.0 * 0.06;
        let c = (32.0 - r - ring) as u32;
        assert_eq!(pixel(&out, w, c, c), LOUD_DOT);
        // Just outside the dot, the ring is cut out of the icon.
        let ring_x = (32.0 - ring - r - r - ring * 0.5) as u32;
        assert_eq!(pixel(&out, w, ring_x, c)[3], 0);
    }

    #[test]
    fn a_short_or_empty_buffer_is_returned_as_it_was() {
        assert_eq!(with_dot(&[1, 2, 3, 4], 2, 2, LOUD_DOT), vec![1, 2, 3, 4]);
        assert_eq!(with_dot(&[], 0, 0, LOUD_DOT), Vec::<u8>::new());
    }
}
