//! Production asset server on `http://localhost:14420`.
//!
//! Replaces `tauri-plugin-localhost`. The plugin bound its port on a
//! background thread and `expect`ed success, so if another local process
//! already held the port the thread died silently while the main window was
//! still navigated to that URL — i.e. whatever squatted the port was loaded
//! inside the privileged webview, with full IPC. Here the listeners are bound
//! FIRST, on the main thread, and the app refuses to start (with a native
//! error) if the loopback port is not ours.
//!
//! The port is often busy only for a moment: after an update the installer
//! starts the new version while the old one, or the installer itself, is
//! still letting go of it, and the same happens on a quick quit and reopen.
//! So a busy port is waited for (no window is on screen yet) before anyone is
//! asked anything, and the question offers Try Again.
//!
//! Serving semantics are otherwise identical to the plugin: assets from the
//! Tauri asset resolver, with Content-Type, the configured CSP and
//! `Cache-Control: no-cache`.

use std::io::{self, ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Runtime};

pub const PORT: u16 = 14420;

/// How long a busy port is waited for before anyone is asked anything.
pub const PATIENCE: Duration = Duration::from_secs(10);
/// How long Try Again waits.
const RETRY_PATIENCE: Duration = Duration::from_secs(3);
/// How long to wait when the port is clearly not coming free: another
/// program answers on it, or the system refuses it.
const SHORT_GRACE: Duration = Duration::from_secs(1);
const RETRY_EVERY: Duration = Duration::from_millis(250);
const PROBE_TIMEOUT: Duration = Duration::from_millis(800);
/// The title of the app's own page (`client/index.html`), which is how a copy
/// of The Wired is told apart from another program on the port.
const OWN_TITLE: &[u8] = b"<title>The Wired</title>";

#[derive(Debug)]
pub struct BindError {
    pub addr: &'static str,
    pub port: u16,
    pub source: io::Error,
}

impl BindError {
    /// The system refused the port outright (on Windows: a reserved range),
    /// as opposed to something else holding it. Waiting does not help.
    pub fn blocked(&self) -> bool {
        self.source.kind() == ErrorKind::PermissionDenied
    }
}

impl std::fmt::Display for BindError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{} is not available: {}", self.addr, self.port, self.source)
    }
}

/// Bind both loopback addresses up-front. `127.0.0.1` is required. `::1` is
/// required too when the host has IPv6 loopback (a browser resolving
/// `localhost` may try it first), but a host without IPv6 is fine.
fn bind_port(port: u16) -> Result<Vec<TcpListener>, BindError> {
    let v4 = TcpListener::bind(("127.0.0.1", port))
        .map_err(|source| BindError { addr: "127.0.0.1", port, source })?;
    let mut listeners = vec![v4];
    match TcpListener::bind(("::1", port)) {
        Ok(v6) => listeners.push(v6),
        Err(source) if source.kind() == ErrorKind::AddrInUse => {
            return Err(BindError { addr: "[::1]", port, source });
        }
        Err(e) => log::warn!("IPv6 loopback unavailable, serving on IPv4 only: {e}"),
    }
    Ok(listeners)
}

/// What is holding the port, as far as can be told from outside.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Holder {
    /// Another copy of The Wired: it serves the app's own page.
    TheWired,
    /// Something answers, and it is not The Wired.
    OtherProgram,
    /// Nothing answered in time (a process on its way out, or a port the
    /// system refuses).
    Unknown,
}

/// Ask whatever listens on `port` for its front page.
fn holder_of(port: u16, timeout: Duration) -> Holder {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return Holder::Unknown;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    if stream
        .write_all(b"GET / HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return Holder::Unknown;
    }
    // A read that times out still leaves what arrived before it in `page`.
    let mut page = Vec::new();
    let _ = (&mut stream).take(256 * 1024).read_to_end(&mut page);
    if page.is_empty() {
        Holder::Unknown
    } else if page.windows(OWN_TITLE.len()).any(|w| w == OWN_TITLE) {
        Holder::TheWired
    } else {
        Holder::OtherProgram
    }
}

/// Whether a busy port is worth waiting for any longer. A copy of The Wired
/// that is closing lets go within a second or two; another program that
/// answers on the port, or a port the system refuses, does not.
fn keep_waiting(waited: Duration, patience: Duration, error: &BindError, holder: Option<Holder>) -> bool {
    if waited >= patience {
        return false;
    }
    if error.blocked() || holder == Some(Holder::OtherProgram) {
        return waited < SHORT_GRACE;
    }
    true
}

/// Bind `port`, waiting up to `patience` for it to come free. On failure,
/// also says who seems to hold it.
fn bind_waiting(port: u16, patience: Duration) -> Result<Vec<TcpListener>, (BindError, Holder)> {
    let start = Instant::now();
    let mut holder: Option<Holder> = None;
    loop {
        let error = match bind_port(port) {
            Ok(listeners) => return Ok(listeners),
            Err(error) => error,
        };
        let waited = start.elapsed();
        if holder.is_none() && !error.blocked() && waited >= SHORT_GRACE {
            holder = Some(holder_of(port, PROBE_TIMEOUT));
        }
        if !keep_waiting(start.elapsed(), patience, &error, holder) {
            let holder = match holder {
                Some(holder) => holder,
                None if error.blocked() => Holder::Unknown,
                None => holder_of(port, PROBE_TIMEOUT),
            };
            return Err((error, holder));
        }
        std::thread::sleep(RETRY_EVERY);
    }
}

/// (title, message) for the question shown when the port stays busy.
fn explain(error: &BindError, holder: Holder) -> (&'static str, String) {
    let port = error.port;
    if error.blocked() {
        return (
            "The Wired can't start",
            format!(
                "Your system is not letting The Wired use local port {port}, which it needs to show its interface safely. On Windows this can happen when the port falls in a range the system has reserved; restarting the computer usually frees it.\n\nDetails: {error}"
            ),
        );
    }
    match holder {
        Holder::TheWired => (
            "The Wired is still closing",
            format!(
                "A previous copy of The Wired is still using local port {port}. Wait for it to finish closing, or quit it, then choose Try Again.\n\nDetails: {error}"
            ),
        ),
        Holder::OtherProgram | Holder::Unknown => (
            "The Wired can't start",
            format!(
                "Another program is using local port {port}, which The Wired needs to show its interface safely. Close that program, then choose Try Again.\n\nDetails: {error}"
            ),
        ),
    }
}

/// How many times Try Again is offered before giving up.
const MAX_ASKS: u32 = 20;

/// The port, waited for and, if it stays busy, asked about. Called before the
/// app's window exists. Ends the process when the person chooses Quit.
pub fn acquire() -> Vec<TcpListener> {
    let mut patience = PATIENCE;
    for _ in 0..MAX_ASKS {
        let (error, holder) = match bind_waiting(PORT, patience) {
            Ok(listeners) => return listeners,
            Err(failure) => failure,
        };
        log::error!("asset port busy ({holder:?}): {error}");
        let (title, message) = explain(&error, holder);
        let answer = rfd::MessageDialog::new()
            .set_level(rfd::MessageLevel::Error)
            .set_title(title)
            .set_description(message)
            .set_buttons(rfd::MessageButtons::OkCancelCustom("Try Again".into(), "Quit".into()))
            .show();
        let again = matches!(&answer, rfd::MessageDialogResult::Ok)
            || matches!(&answer, rfd::MessageDialogResult::Custom(label) if label == "Try Again");
        if !again {
            break;
        }
        patience = RETRY_PATIENCE;
    }
    std::process::exit(1);
}

/// Serve the bundled frontend on each listener (one thread per listener).
pub fn serve<R: Runtime>(app: &AppHandle<R>, listeners: Vec<TcpListener>) {
    for listener in listeners {
        let resolver = app.asset_resolver();
        std::thread::spawn(move || {
            let server = match tiny_http::Server::from_listener(listener, None) {
                Ok(s) => s,
                Err(e) => {
                    log::error!("localhost asset server failed to start: {e}");
                    return;
                }
            };
            for req in server.incoming_requests() {
                let path = req
                    .url()
                    .parse::<http::Uri>()
                    .map(|uri| uri.path().to_string())
                    .unwrap_or_else(|_| req.url().to_string());

                let Some(asset) = resolver.get(path) else {
                    let _ = req.respond(tiny_http::Response::empty(404));
                    continue;
                };

                let mut resp = tiny_http::Response::from_data(asset.bytes);
                let mut headers: Vec<(&str, String)> = vec![
                    ("Content-Type", asset.mime_type),
                    ("Cache-Control", "no-cache".to_string()),
                ];
                if let Some(csp) = asset.csp_header {
                    headers.push(("Content-Security-Policy", csp));
                }
                for (name, value) in headers {
                    if let Ok(h) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()) {
                        resp.add_header(h);
                    }
                }
                if let Err(e) = req.respond(resp) {
                    log::warn!("localhost asset response failed: {e}");
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bind_refuses_when_ipv4_port_is_taken() {
        // Hold the port ourselves, then confirm bind() reports it as taken
        // instead of silently continuing.
        let _squatter = match TcpListener::bind(("127.0.0.1", PORT)) {
            Ok(l) => l,
            Err(_) => return, // port busy on this machine (e.g. the app is running) — can't assert
        };
        let err = bind_port(PORT).expect_err("bind must fail while the port is held");
        assert!(err.to_string().contains(&PORT.to_string()), "error should name the port: {err}");
        assert!(!err.blocked());
    }

    #[test]
    fn bind_succeeds_when_port_is_free_and_holds_both_loopbacks() {
        let listeners = match bind_port(PORT) {
            Ok(l) => l,
            Err(_) => return, // port busy on this machine — can't assert
        };
        assert!(!listeners.is_empty());
        // While held, a second bind must fail.
        assert!(TcpListener::bind(("127.0.0.1", PORT)).is_err());
        drop(listeners);
        assert!(TcpListener::bind(("127.0.0.1", PORT)).is_ok());
    }

    /// A listener on a free port, and that port.
    fn take_a_port() -> (TcpListener, u16) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        (listener, port)
    }

    /// Answer every connection on `listener` with `body`, until the test ends.
    fn answer_with(listener: TcpListener, body: &'static str) {
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request);
                let _ = write!(
                    stream,
                    "HTTP/1.0 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
            }
        });
    }

    #[test]
    fn the_app_s_own_page_carries_the_title_used_to_recognise_it() {
        let page = include_str!("../../index.html");
        assert!(page.contains(std::str::from_utf8(OWN_TITLE).unwrap()));
    }

    #[test]
    fn recognises_a_copy_of_the_wired_on_the_port() {
        let (listener, port) = take_a_port();
        answer_with(listener, "<!doctype html><html><head><title>The Wired</title></head></html>");
        assert_eq!(holder_of(port, Duration::from_secs(2)), Holder::TheWired);
    }

    #[test]
    fn recognises_another_program_on_the_port() {
        let (listener, port) = take_a_port();
        answer_with(listener, "<html><title>Something Else</title></html>");
        assert_eq!(holder_of(port, Duration::from_secs(2)), Holder::OtherProgram);
    }

    #[test]
    fn a_holder_that_never_answers_is_unknown() {
        // Bound and listening, but nothing ever accepts or replies.
        let (_listener, port) = take_a_port();
        let started = Instant::now();
        assert_eq!(holder_of(port, Duration::from_millis(300)), Holder::Unknown);
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn a_port_with_nothing_on_it_is_unknown() {
        let (listener, port) = take_a_port();
        drop(listener);
        assert_eq!(holder_of(port, Duration::from_millis(300)), Holder::Unknown);
    }

    #[test]
    fn takes_the_port_as_soon_as_the_previous_holder_lets_go() {
        // Like an old copy of the app finishing its exit after an update.
        let (listener, port) = take_a_port();
        let released = Instant::now() + Duration::from_millis(700);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(700));
            drop(listener);
        });

        let listeners = bind_waiting(port, Duration::from_secs(5)).expect("the port came free");
        assert!(Instant::now() >= released);
        assert!(Instant::now() < released + Duration::from_secs(2));
        assert_eq!(listeners[0].local_addr().unwrap().port(), port);
    }

    #[test]
    fn gives_up_quickly_when_another_program_holds_the_port() {
        let (listener, port) = take_a_port();
        answer_with(listener, "<html>not the wired</html>");
        let started = Instant::now();

        let (_, holder) = bind_waiting(port, Duration::from_secs(10)).expect_err("the port stays busy");

        assert_eq!(holder, Holder::OtherProgram);
        assert!(started.elapsed() < Duration::from_secs(4), "waited {:?}", started.elapsed());
    }

    #[test]
    fn waits_the_whole_time_for_a_copy_of_the_wired_that_is_closing() {
        let (listener, port) = take_a_port();
        answer_with(listener, "<title>The Wired</title>");
        let started = Instant::now();

        let (_, holder) = bind_waiting(port, Duration::from_millis(1800)).expect_err("the port stays busy");

        assert_eq!(holder, Holder::TheWired);
        assert!(started.elapsed() >= Duration::from_millis(1800));
    }

    fn error(kind: ErrorKind) -> BindError {
        BindError { addr: "127.0.0.1", port: PORT, source: io::Error::from(kind) }
    }

    #[test]
    fn a_port_the_system_refuses_is_not_waited_for() {
        let blocked = error(ErrorKind::PermissionDenied);
        assert!(blocked.blocked());
        assert!(keep_waiting(Duration::from_millis(200), PATIENCE, &blocked, None));
        assert!(!keep_waiting(SHORT_GRACE, PATIENCE, &blocked, None));
    }

    #[test]
    fn nobody_waits_longer_than_the_patience() {
        let busy = error(ErrorKind::AddrInUse);
        assert!(keep_waiting(Duration::from_secs(5), PATIENCE, &busy, Some(Holder::TheWired)));
        assert!(keep_waiting(Duration::from_secs(5), PATIENCE, &busy, Some(Holder::Unknown)));
        assert!(!keep_waiting(PATIENCE, PATIENCE, &busy, Some(Holder::TheWired)));
        assert!(!keep_waiting(SHORT_GRACE, PATIENCE, &busy, Some(Holder::OtherProgram)));
    }

    #[test]
    fn the_question_says_who_holds_the_port_and_what_to_do() {
        let busy = error(ErrorKind::AddrInUse);

        let (title, text) = explain(&busy, Holder::TheWired);
        assert_eq!(title, "The Wired is still closing");
        assert!(text.contains("previous copy of The Wired"));

        for holder in [Holder::OtherProgram, Holder::Unknown] {
            let (title, text) = explain(&busy, holder);
            assert_eq!(title, "The Wired can't start");
            assert!(text.contains("Another program"));
        }

        let (_, text) = explain(&error(ErrorKind::PermissionDenied), Holder::Unknown);
        assert!(text.contains("not letting The Wired use"));
        assert!(text.contains("restarting the computer"));

        for holder in [Holder::TheWired, Holder::OtherProgram, Holder::Unknown] {
            let (_, text) = explain(&busy, holder);
            assert!(text.contains(&PORT.to_string()));
            assert!(text.contains("Try Again"));
        }
    }
}
