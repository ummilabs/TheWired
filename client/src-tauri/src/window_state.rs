//! Brings the window back where it was.
//!
//! Its place is written down once it has come to rest after a move or a resize,
//! and put back at the next start while it is still hidden: the window is
//! created with `visible: false` (`tauri.conf.json`), and [`restore`] shows it
//! whatever could not be read or set before that. The page has no part in it.
//!
//! - **On screen, always.** With the same screens the window goes back to
//!   exactly where it was, if its title bar can be reached there. With other
//!   screens (one unplugged, another resolution) it is moved, and made smaller
//!   if it has to be, until all of it is on one of them.
//! - **Maximised** comes back maximised, on the same screen. **Full screen**
//!   does not come back: the window returns to its place from before.
//! - **Units.** Tauri reports physical pixels, counted with the scale of the
//!   screen the window is on. Windows lays its desktop out in those, macOS and
//!   GTK in logical units, so there every number is divided by the scale it came
//!   with. Kept as reported, a window on a second screen with another scale
//!   would come back in another place and another size.
//! - **Wayland** neither tells a window where it is nor lets it choose, so only
//!   the size comes back there.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, LogicalSize, Manager, Monitor, WebviewWindow, Window, WindowEvent};

use crate::background::MAIN_WINDOW;

/// How long the window has to lie still before its place is written down.
const AT_REST: Duration = Duration::from_millis(500);

/// The height of a title bar, in logical pixels. It differs a little between
/// systems; this is only used to tell what fits.
const TITLE_BAR: f64 = 30.0;

/// How much of the title bar has to be on a screen to take hold of the window.
const HANDLE: f64 = 120.0;

/// A smaller size than this was never a window of ours: the file is damaged.
const SMALLEST: f64 = 200.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    /// Width and height of the part that lies on `other`.
    fn overlap(&self, other: &Rect) -> (f64, f64) {
        let width = (self.x + self.width).min(other.x + other.width) - self.x.max(other.x);
        let height = (self.y + self.height).min(other.y + other.height) - self.y.max(other.y);
        (width.max(0.0), height.max(0.0))
    }

    fn matches(&self, other: &Rect) -> bool {
        let same = |a: f64, b: f64| (a - b).abs() < 1.0;
        same(self.x, other.x)
            && same(self.y, other.y)
            && same(self.width, other.width)
            && same(self.height, other.height)
    }
}

/// A screen, in the units the system lays its desktop out in.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Screen {
    frame: Rect,
    /// What the menu bar, the Dock or the taskbar leave free.
    free: Rect,
    /// One logical pixel in those units.
    pixel: f64,
}

/// What is kept in the file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Saved {
    /// The window's corner in the desktop's units, and its size in logical
    /// pixels without a title bar, which is what `set_size` takes. For a
    /// maximised window, the place it goes back to.
    place: Rect,
    maximized: bool,
    /// The screens there were.
    screens: Vec<Rect>,
}

#[derive(Default)]
pub struct WindowState {
    last: Mutex<Option<Saved>>,
    changes: AtomicU32,
    /// Something is already waiting for the window to come to rest.
    waiting: AtomicBool,
}

// ── deciding ───────────────────────────────────────────────────────────────

/// How much of a window's title bar shows on `screen`, in logical pixels.
fn title_bar_on(place: &Rect, screen: &Screen) -> f64 {
    let bar = Rect { width: place.width * screen.pixel, height: TITLE_BAR * screen.pixel, ..*place };
    let (width, height) = bar.overlap(&screen.free);
    if height >= bar.height / 2.0 {
        width / screen.pixel
    } else {
        0.0
    }
}

/// `place` moved, and made smaller if it has to be, until it is all on `screen`.
fn moved_onto(place: &Rect, screen: &Screen) -> Rect {
    let Screen { free, pixel, .. } = screen;
    let width = place.width.min(free.width / pixel);
    let height = place.height.min(free.height / pixel - TITLE_BAR);
    let right_most = free.x + free.width - width * pixel;
    let lowest = free.y + free.height - (height + TITLE_BAR) * pixel;
    Rect { x: place.x.min(right_most).max(free.x), y: place.y.min(lowest).max(free.y), width, height }
}

/// `place` in the middle of `screen`.
fn centred_on(place: &Rect, screen: &Screen) -> Rect {
    let Screen { free, pixel, .. } = screen;
    let fitted = moved_onto(place, screen);
    Rect {
        x: free.x + (free.width - fitted.width * pixel) / 2.0,
        y: free.y + (free.height - (fitted.height + TITLE_BAR) * pixel) / 2.0,
        ..fitted
    }
}

/// Where a window goes on `screens` (the main one first), given where it was.
fn place_on(saved: &Saved, screens: &[Screen]) -> Option<Rect> {
    let place = &saved.place;
    let sound = [place.x, place.y, place.width, place.height].iter().all(|n| n.is_finite())
        && place.width >= SMALLEST
        && place.height >= SMALLEST;
    if !sound {
        return None;
    }

    let main = screens.first()?;
    let best = screens.iter().max_by(|a, b| title_bar_on(place, a).total_cmp(&title_bar_on(place, b)))?;
    let reach = title_bar_on(place, best);
    if reach == 0.0 {
        return Some(centred_on(place, main));
    }
    let same_screens = saved.screens.len() == screens.len()
        && saved.screens.iter().all(|then| screens.iter().any(|now| now.frame.matches(then)));
    Some(if same_screens && reach >= HANDLE { *place } else { moved_onto(place, best) })
}

/// The place a maximised window goes back to: the last one it had, or the size
/// it starts with, on the screen it is maximised on now.
fn under_maximized(last: Option<Rect>, start: Rect, here: &Screen) -> Rect {
    match last {
        Some(last) if title_bar_on(&last, here) >= HANDLE => last,
        last => centred_on(&last.unwrap_or(start), here),
    }
}

// ── reading and moving the window ──────────────────────────────────────────

/// `n` physical pixels, reported at `scale`, in the desktop's units.
fn desktop_units(n: f64, scale: f64) -> f64 {
    if cfg!(windows) {
        n
    } else {
        n / scale
    }
}

fn screen_of(monitor: &Monitor) -> Screen {
    let scale = monitor.scale_factor();
    let rect = |x: i32, y: i32, width: u32, height: u32| Rect {
        x: desktop_units(x.into(), scale),
        y: desktop_units(y.into(), scale),
        width: desktop_units(width.into(), scale),
        height: desktop_units(height.into(), scale),
    };
    let (at, size, free) = (monitor.position(), monitor.size(), monitor.work_area());
    Screen {
        frame: rect(at.x, at.y, size.width, size.height),
        free: rect(free.position.x, free.position.y, free.size.width, free.size.height),
        pixel: desktop_units(scale, scale),
    }
}

/// The screens there are, the main one first.
fn screens_for(window: &WebviewWindow) -> tauri::Result<Vec<Screen>> {
    let main = window.primary_monitor()?.map(|m| screen_of(&m));
    let mut screens: Vec<Screen> = window.available_monitors()?.iter().map(screen_of).collect();
    screens.sort_by_key(|screen| Some(*screen) != main);
    Ok(screens)
}

/// The size `set_size` would have to be given to get the window as it is.
fn content_size(window: &WebviewWindow) -> tauri::Result<LogicalSize<f64>> {
    let scale = window.scale_factor()?;
    // The page reaches up behind the title bar, so its size is the window's,
    // and `set_size` adds the title bar to what it is given.
    #[cfg(target_os = "macos")]
    let size = {
        let outer = window.outer_size()?.to_logical::<f64>(scale);
        let title_bar = window.inner_position()?.y - window.outer_position()?.y;
        LogicalSize::new(outer.width, outer.height - f64::from(title_bar) / scale)
    };
    #[cfg(windows)]
    let size = window.inner_size()?.to_logical(scale);
    // On Wayland `inner_size` counts the frame and the shadow the app draws
    // itself, and a window restored with it would grow at every start.
    #[cfg(not(any(target_os = "macos", windows)))]
    let size = {
        let page: &tauri::Webview = window.as_ref();
        page.size()?.to_logical(scale)
    };
    Ok(size)
}

/// Where the window is, or `None` while that is not its place: hidden,
/// minimised or full screen, or no screen is on (macOS lists none while the
/// displays sleep).
fn look(window: &WebviewWindow, last: Option<&Saved>) -> tauri::Result<Option<Saved>> {
    if !window.is_visible()? || window.is_minimized()? || window.is_fullscreen()? {
        return Ok(None);
    }
    let screens = screens_for(window)?;
    if screens.is_empty() {
        return Ok(None);
    }
    let maximized = window.is_maximized()?;
    let place = if maximized {
        let here = window.current_monitor()?.map(|m| screen_of(&m)).or(screens.first().copied());
        let (Some(here), Some(start)) = (here, window.config().app.windows.first()) else {
            return Ok(None);
        };
        let start = Rect { x: 0.0, y: 0.0, width: start.width, height: start.height };
        under_maximized(last.map(|last| last.place), start, &here)
    } else {
        let scale = window.scale_factor()?;
        let corner = window.outer_position()?;
        let size = content_size(window)?;
        Rect {
            x: desktop_units(corner.x.into(), scale),
            y: desktop_units(corner.y.into(), scale),
            width: size.width,
            height: size.height,
        }
    };
    Ok(Some(Saved { place, maximized, screens: screens.iter().map(|screen| screen.frame).collect() }))
}

fn put_back(window: &WebviewWindow, saved: &Saved) -> tauri::Result<()> {
    let Some(place) = place_on(saved, &screens_for(window)?) else { return Ok(()) };
    #[cfg(windows)]
    let corner = tauri::PhysicalPosition::new(place.x.round() as i32, place.y.round() as i32);
    #[cfg(not(windows))]
    let corner = tauri::LogicalPosition::new(place.x, place.y);
    // The size is counted with the scale of the screen the window is on, so it
    // goes there first; and setting the size may move the corner again.
    window.set_position(corner)?;
    window.set_size(LogicalSize::new(place.width, place.height))?;
    window.set_position(corner)?;
    if saved.maximized {
        maximize(window)?;
    }
    Ok(())
}

/// Maximises the window while it is still hidden.
fn maximize(window: &WebviewWindow) -> tauri::Result<()> {
    // Tauri's `maximize` puts this off until after `setup` on macOS: the window
    // would show in its smaller place first, and then grow.
    #[cfg(target_os = "macos")]
    {
        use objc2::{msg_send, runtime::AnyObject};
        // `zoom:` goes back and forth between the two.
        if !window.is_maximized()? {
            let ns_window = window.ns_window()?.cast::<AnyObject>();
            // SAFETY: the main window's own NSWindow, on the main thread.
            let _: () = unsafe { msg_send![ns_window, zoom: std::ptr::null_mut::<AnyObject>()] };
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    window.maximize()
}

// ── the file ───────────────────────────────────────────────────────────────

fn file_for(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_local_data_dir().ok()?;
    Some(dir.join(format!("window_state{}.json", crate::keystore::instance_suffix())))
}

/// A file that is missing, damaged or from another version is no file.
fn read(path: &Path) -> Option<Saved> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn write(path: &Path, saved: &Saved) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(path, serde_json::to_vec(saved)?)
}

// ── what the app calls ─────────────────────────────────────────────────────

/// Puts the window back where it was, then shows it. Called once, from `setup`,
/// which runs on the main thread.
pub fn restore(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else { return };
    if let Some(saved) = file_for(app).and_then(|path| read(&path)) {
        if let Err(e) = put_back(&window, &saved) {
            log::warn!("the window could not be put back where it was: {e}");
        }
        if let Some(state) = app.try_state::<WindowState>() {
            *state.last.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(saved);
        }
    }
    crate::background::show_main_window(app);
}

/// Writes down where the window is, if that has changed. On the main thread.
pub fn remember(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else { return };
    let Some(state) = app.try_state::<WindowState>() else { return };
    let mut last = state.last.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Ok(Some(now)) = look(&window, last.as_ref()) else { return };
    if last.as_ref() == Some(&now) {
        return;
    }
    if let Some(Err(e)) = file_for(app).map(|path| write(&path, &now)) {
        log::warn!("the window's place could not be saved: {e}");
    }
    *last = Some(now);
}

fn remember_at_rest(app: &AppHandle) {
    let state = app.state::<WindowState>();
    state.changes.fetch_add(1, Ordering::SeqCst);
    if state.waiting.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<WindowState>();
        loop {
            let seen = state.changes.load(Ordering::SeqCst);
            tokio::time::sleep(AT_REST).await;
            if state.changes.load(Ordering::SeqCst) == seen {
                break;
            }
        }
        // Before looking: a move from here on waits for itself.
        state.waiting.store(false, Ordering::SeqCst);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || remember(&handle));
    });
}

/// Registered before `background::on_window_event`, which may hide the window
/// on a close: a hidden window has no place to write down.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != MAIN_WINDOW {
        return;
    }
    match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => remember_at_rest(window.app_handle()),
        WindowEvent::CloseRequested { .. } => remember(window.app_handle()),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect { x, y, width, height }
    }

    /// A laptop's own screen, with a menu bar on top.
    const LAPTOP: Screen = Screen {
        frame: rect(0.0, 0.0, 1512.0, 982.0),
        free: rect(0.0, 37.0, 1512.0, 945.0),
        pixel: 1.0,
    };
    /// A bigger one to its right.
    const DESK: Screen = Screen {
        frame: rect(1512.0, -200.0, 2560.0, 1440.0),
        free: rect(1512.0, -176.0, 2560.0, 1416.0),
        pixel: 1.0,
    };

    fn saved(place: Rect, screens: &[Screen]) -> Saved {
        Saved { place, maximized: false, screens: screens.iter().map(|s| s.frame).collect() }
    }

    fn is_all_on(place: &Rect, screen: &Screen) -> bool {
        let whole = Rect {
            width: place.width * screen.pixel,
            height: (place.height + TITLE_BAR) * screen.pixel,
            ..*place
        };
        let (width, height) = whole.overlap(&screen.free);
        (width - whole.width).abs() < 0.001 && (height - whole.height).abs() < 0.001
    }

    #[test]
    fn with_the_same_screens_the_window_goes_back_to_exactly_where_it_was() {
        for place in [
            rect(120.0, 90.0, 1280.0, 772.0),
            rect(1900.0, 0.0, 2000.0, 1100.0),
            // Pushed over an edge on purpose, title bar still at hand.
            rect(1512.0 + 2300.0, 40.0, 1280.0, 772.0),
            rect(-900.0, 300.0, 1100.0, 900.0),
        ] {
            assert_eq!(place_on(&saved(place, &[LAPTOP, DESK]), &[LAPTOP, DESK]), Some(place));
            // The system may name them in another order.
            assert_eq!(place_on(&saved(place, &[DESK, LAPTOP]), &[LAPTOP, DESK]), Some(place));
        }
    }

    #[test]
    fn a_window_from_a_screen_that_is_gone_comes_up_in_the_middle_of_the_main_one() {
        let place = place_on(&saved(rect(2200.0, 100.0, 1280.0, 772.0), &[LAPTOP, DESK]), &[LAPTOP]).unwrap();
        assert_eq!((place.width, place.height), (1280.0, 772.0));
        assert_eq!(place.x, (1512.0 - 1280.0) / 2.0);
        assert!(is_all_on(&place, &LAPTOP));
    }

    #[test]
    fn a_window_that_no_longer_fits_is_made_smaller() {
        let place = place_on(&saved(rect(2200.0, 100.0, 2400.0, 1300.0), &[LAPTOP, DESK]), &[LAPTOP]).unwrap();
        assert_eq!((place.width, place.height), (1512.0, 945.0 - TITLE_BAR));
        assert!(is_all_on(&place, &LAPTOP));
    }

    #[test]
    fn a_window_half_on_a_missing_screen_is_moved_in_whole() {
        let place = place_on(&saved(rect(1000.0, 90.0, 1280.0, 772.0), &[LAPTOP, DESK]), &[LAPTOP]).unwrap();
        assert_eq!(place, rect(1512.0 - 1280.0, 90.0, 1280.0, 772.0));
    }

    #[test]
    fn a_changed_resolution_moves_only_what_has_to_move() {
        let smaller = Screen { frame: rect(0.0, 0.0, 1352.0, 878.0), free: rect(0.0, 34.0, 1352.0, 844.0), pixel: 1.0 };
        let fits = rect(40.0, 60.0, 1000.0, 700.0);
        assert_eq!(place_on(&saved(fits, &[LAPTOP]), &[smaller]), Some(fits));
        let sticks_out = rect(400.0, 200.0, 1000.0, 700.0);
        let moved = place_on(&saved(sticks_out, &[LAPTOP]), &[smaller]).unwrap();
        assert_eq!((moved.width, moved.height), (1000.0, 700.0));
        assert!(is_all_on(&moved, &smaller));
    }

    #[test]
    fn a_title_bar_out_of_reach_is_brought_back_even_with_the_same_screens() {
        for place in [
            rect(1500.0, 300.0, 1280.0, 700.0),  // a corner of 12 px is all that shows
            rect(-1200.0, 300.0, 1280.0, 700.0), // 80 px
            rect(100.0, -60.0, 1280.0, 700.0),   // above the top: the page shows, no way to move it
            rect(100.0, 975.0, 1280.0, 700.0),   // under the bottom edge
            rect(9000.0, 9000.0, 1280.0, 700.0),
        ] {
            let back = place_on(&saved(place, &[LAPTOP]), &[LAPTOP]).unwrap();
            assert!(is_all_on(&back, &LAPTOP), "{place:?} came back at {back:?}");
            assert_eq!((back.width, back.height), (1280.0, 700.0));
        }
    }

    #[test]
    fn a_screen_with_another_scale_is_measured_with_its_own() {
        // Windows: one desktop in physical pixels, the second screen at 150 %.
        let first = Screen { frame: rect(0.0, 0.0, 1920.0, 1080.0), free: rect(0.0, 0.0, 1920.0, 1032.0), pixel: 1.0 };
        let second = Screen {
            frame: rect(1920.0, 0.0, 2880.0, 1800.0),
            free: rect(1920.0, 0.0, 2880.0, 1728.0),
            pixel: 1.5,
        };
        let place = rect(2100.0, 100.0, 1280.0, 800.0);
        assert_eq!(place_on(&saved(place, &[first, second]), &[first, second]), Some(place));

        // 1900 logical pixels are 2850 there, 30 less than the screen has.
        let wide = rect(2100.0, 100.0, 1900.0, 800.0);
        let moved = place_on(&saved(wide, &[second]), &[first, second]).unwrap();
        assert_eq!(moved, rect(1950.0, 100.0, 1900.0, 800.0));
        assert!(is_all_on(&moved, &second));
    }

    #[test]
    fn a_damaged_file_leaves_the_window_as_it_is_created() {
        for place in [
            rect(100.0, 100.0, 0.0, 0.0),
            rect(100.0, 100.0, -5.0, 700.0),
            rect(100.0, 100.0, 1280.0, 1.0),
            rect(f64::NAN, 100.0, 1280.0, 700.0),
            rect(100.0, 100.0, f64::INFINITY, 700.0),
        ] {
            assert_eq!(place_on(&saved(place, &[LAPTOP]), &[LAPTOP]), None, "{place:?}");
        }
        assert_eq!(place_on(&saved(rect(100.0, 100.0, 1280.0, 700.0), &[LAPTOP]), &[]), None);
    }

    #[test]
    fn a_maximised_window_keeps_the_place_it_goes_back_to_on_the_screen_it_is_on() {
        let start = rect(0.0, 0.0, 1280.0, 800.0);
        let last = rect(120.0, 90.0, 1000.0, 700.0);
        assert_eq!(under_maximized(Some(last), start, &LAPTOP), last);

        // Dragged to the other screen while maximised, so that is where it is next time.
        let other = under_maximized(Some(last), start, &DESK);
        assert_eq!((other.width, other.height), (1000.0, 700.0));
        assert!(is_all_on(&other, &DESK));

        // Maximised before it ever had another place.
        let first = under_maximized(None, start, &LAPTOP);
        assert_eq!((first.width, first.height), (1280.0, 800.0));
        assert!(is_all_on(&first, &LAPTOP));
    }

    #[test]
    fn the_file_is_read_back_as_written_and_anything_else_is_no_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("new folder").join("window_state.json");
        assert_eq!(read(&path), None);

        let state = Saved { maximized: true, ..saved(rect(120.5, -90.0, 1280.0, 772.0), &[LAPTOP, DESK]) };
        write(&path, &state).unwrap();
        assert_eq!(read(&path), Some(state));

        for damaged in ["", "{}", "null", "{\"place\":{\"x\":1", "[1,2,3]", "{\"maximized\":true}"] {
            std::fs::write(&path, damaged).unwrap();
            assert_eq!(read(&path), None, "{damaged:?}");
        }
    }

    #[test]
    fn the_window_starts_hidden_and_setup_shows_it() {
        // One without the other is an app with no window, or one that jumps.
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["app"]["windows"][0]["visible"], serde_json::Value::Bool(false));
        assert!(include_str!("lib.rs").contains("window_state::restore(app.handle());"));
    }
}
