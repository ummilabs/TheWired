//! Links that open the app: `thewired:…` and `nostr:…`, clicked in a browser
//! or in another program.
//!
//! **Anybody can write a link, and any web page can have one opened.** So
//! nothing here acts on it. Its shape is checked, it is kept until the page
//! asks for it, and the window comes forward. The page knows which places a
//! link may lead to, and can do nothing with it but go there
//! (`client/src/features/links/linkRoute.ts`).
//!
//! - **macOS** hands a link to the running app, and also to one it has just
//!   started for it (`RunEvent::Opened`).
//! - **Windows and Linux** start the app with the link as its only argument.
//!   If it is running already, the single-instance plugin passes that on.
//!
//! The installers register the schemes, from `plugins.deep-link` in
//! `tauri.conf.json`. The Tauri CLI reads that setting by itself; the plugin of
//! the same name is left out, because it would send every link to the page as
//! it came.

use std::sync::{Mutex, MutexGuard};

use tauri::{AppHandle, Emitter, Manager, State};

use crate::background::MAIN_WINDOW;

/// The schemes in `tauri.conf.json`. A test compares the two.
const SCHEMES: &[&str] = &["thewired", "nostr"];

/// Far more than an address with its relay hints takes.
const MAX_LENGTH: usize = 2048;

/// Tells the page that a link is waiting. It carries nothing: the page asks for
/// the link, as it does when it has just started (`openedLinks.ts`).
const LINK_WAITING_EVENT: &str = "link:waiting";

/// The latest link that came in and has not been asked for yet.
#[derive(Default)]
pub struct WaitingLink(Mutex<Option<String>>);

impl WaitingLink {
    fn slot(&self) -> MutexGuard<'_, Option<String>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Whether `link` is one of ours, short enough and plain visible ASCII.
fn is_acceptable(link: &str) -> bool {
    let Some((scheme, rest)) = link.split_once(':') else { return false };
    SCHEMES.iter().any(|known| scheme.eq_ignore_ascii_case(known))
        && !rest.is_empty()
        && link.len() <= MAX_LENGTH
        && link.bytes().all(|byte| byte.is_ascii_graphic())
}

/// The link in a program's arguments, the first of which is its own name. An
/// installer registers the app with the link as the only argument, so anything
/// else is not a link that was clicked.
fn link_in(arguments: impl IntoIterator<Item = String>) -> Option<String> {
    let mut arguments = arguments.into_iter().skip(1);
    let only = arguments.next()?;
    (arguments.next().is_none() && is_acceptable(&only)).then_some(only)
}

fn keep(app: &AppHandle, link: String) {
    *app.state::<WaitingLink>().slot() = Some(link);
    let _ = app.emit_to(MAIN_WINDOW, LINK_WAITING_EVENT, ());
}

/// The link this copy of the app was started with. Called from `setup`, which
/// shows the window anyway. A restart after an update passes the arguments on,
/// so the link can come a second time. It only navigates, so that does no harm.
pub fn on_start(app: &AppHandle) {
    let arguments = std::env::args_os().map(|argument| argument.to_string_lossy().into_owned());
    if let Some(link) = link_in(arguments) {
        keep(app, link);
    }
}

/// The app was started again while it was running, by a link or by hand.
/// Either way its window comes forward.
#[cfg(not(dev))]
pub fn on_second_start(app: &AppHandle, arguments: Vec<String>) {
    if let Some(link) = link_in(arguments) {
        keep(app, link);
    }
    crate::background::show_main_window(app);
}

pub fn on_run_event(app: &AppHandle, event: &tauri::RunEvent) {
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Opened { urls } = event {
        if let Some(link) = urls.iter().map(|url| url.as_str()).rfind(|url| is_acceptable(url)) {
            keep(app, link.to_owned());
        }
        // Does nothing while the app is still starting: `setup` shows the
        // window once it is in its place.
        crate::background::show_main_window(app);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, event);
}

/// Hands the waiting link to the page and forgets it.
#[tauri::command]
pub fn link_take(waiting: State<'_, WaitingLink>) -> Option<String> {
    waiting.slot().take()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn started_with(arguments: &[&str]) -> Option<String> {
        link_in(arguments.iter().map(|argument| argument.to_string()))
    }

    #[test]
    fn only_our_own_schemes_are_taken() {
        for link in [
            "nostr:npub1sn0wdenkukak0d9dfczzeacvhkrgz92ak56egt7vdgzn8pv2wfqqhrjdv9",
            "thewired:note/0f3b",
            "thewired://invite/abc/def",
            "NOSTR:NEVENT1QQS",
        ] {
            assert!(is_acceptable(link), "{link}");
        }
        for link in [
            "https://thewired.app/note/0f3b",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "nostrich:npub1",
            "web+nostr:npub1",
            " nostr:npub1",
            "nostr",
            "nostr:",
            "",
        ] {
            assert!(!is_acceptable(link), "{link}");
        }
    }

    #[test]
    fn a_link_with_anything_but_visible_ascii_or_without_end_is_not_taken() {
        for link in ["nostr:npub1 --flag", "thewired:note/\u{202e}abc", "thewired:a\nb", "thewired:a\0b", "thewired:é"] {
            assert!(!is_acceptable(link), "{link:?}");
        }
        assert!(is_acceptable(&format!("nostr:{}", "q".repeat(MAX_LENGTH - 6))));
        assert!(!is_acceptable(&format!("nostr:{}", "q".repeat(MAX_LENGTH - 5))));
    }

    #[test]
    fn a_link_counts_only_as_the_one_argument_the_app_was_started_with() {
        assert_eq!(started_with(&["the-wired", "thewired:note/0f3b"]), Some("thewired:note/0f3b".into()));
        assert_eq!(started_with(&["the-wired"]), None);
        assert_eq!(started_with(&["thewired:note/0f3b"]), None, "that is the program's own name");
        assert_eq!(started_with(&[]), None);
        assert_eq!(started_with(&["the-wired", "--flag", "thewired:note/0f3b"]), None);
        assert_eq!(started_with(&["the-wired", "thewired:note/0f3b", "--flag"]), None);
        assert_eq!(started_with(&["the-wired", "/home/me/a.png"]), None);
    }

    #[test]
    fn the_latest_link_waits_and_is_forgotten_once_it_is_taken() {
        let waiting = WaitingLink::default();
        assert_eq!(waiting.slot().take(), None);
        *waiting.slot() = Some("nostr:npub1a".into());
        *waiting.slot() = Some("nostr:npub1b".into());
        assert_eq!(waiting.slot().take().as_deref(), Some("nostr:npub1b"));
        assert_eq!(waiting.slot().take(), None);
    }

    #[test]
    fn the_installers_register_exactly_the_schemes_that_are_taken() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["plugins"]["deep-link"]["desktop"]["schemes"], serde_json::json!(SCHEMES));
    }
}
