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
        if holder.is_none() && waited >= SHORT_GRACE {
            holder = Some(holder_of(port, PROBE_TIMEOUT));
        }
        if !keep_waiting(start.elapsed(), patience, &error, holder) {
            let holder = holder.unwrap_or_else(|| holder_of(port, PROBE_TIMEOUT));
            return Err((error, holder));
        }
        std::thread::sleep(RETRY_EVERY);
    }
}

/// How to end a copy of the app that has no window left to quit it from. An
/// update that could not start its installer used to leave one behind,
/// serving the page on the port with nothing on screen (`app_update.rs`); a
/// copy stuck while closing looks the same, except that nothing answers.
#[cfg(target_os = "windows")]
const END_A_HIDDEN_COPY: &str = "end it in Task Manager (Details: the-wired.exe) or restart the computer";
#[cfg(target_os = "macos")]
const END_A_HIDDEN_COPY: &str = "quit it in Activity Monitor or restart the computer";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const END_A_HIDDEN_COPY: &str = "end it in your system monitor or restart the computer";

/// (title, message) for the question shown when the port stays busy.
fn explain(error: &BindError, holder: Holder) -> (&'static str, String) {
    let port = error.port;
    match holder {
        Holder::TheWired => (
            "The Wired is still closing",
            format!(
                "A previous copy of The Wired is still using local port {port}. Wait for it to finish closing, or quit it, then choose Try Again. If no window of The Wired is open, {END_A_HIDDEN_COPY}.\n\nDetails: {error}"
            ),
        ),
        // Refused, and nothing answers on the port to say whose it is.
        Holder::Unknown if error.blocked() => (
            "The Wired can't start",
            format!(
                "Your system is not letting The Wired use local port {port}, which it needs to show its interface safely. Another program may be holding it, or the system may have reserved it; restarting the computer usually frees it. Then choose Try Again.\n\nDetails: {error}"
            ),
        ),
        Holder::OtherProgram => (
            "The Wired can't start",
            format!(
                "Another program is using local port {port}, which The Wired needs to show its interface safely. Close that program, then choose Try Again.\n\nDetails: {error}"
            ),
        ),
        // Nothing answered: a program on its way out, or a copy of The Wired
        // stuck while closing.
        Holder::Unknown => (
            "The Wired can't start",
            format!(
                "Another program is using local port {port}, which The Wired needs to show its interface safely. Close that program, then choose Try Again. If it is The Wired itself with no window open, {END_A_HIDDEN_COPY}.\n\nDetails: {error}"
            ),
        ),
    }
}

/// How many times Try Again is offered before giving up.
const MAX_ASKS: u32 = 20;

const TRY_AGAIN: &str = "Try Again";
const QUIT: &str = "Quit";

/// What the person chose in the question.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Answer {
    TryAgain,
    Quit,
}

/// Reads the dialog's result. Anything but Try Again (closing the dialog
/// included) means Quit.
fn answer_from(result: &rfd::MessageDialogResult) -> Answer {
    match result {
        rfd::MessageDialogResult::Ok => Answer::TryAgain,
        rfd::MessageDialogResult::Custom(label) if label == TRY_AGAIN => Answer::TryAgain,
        _ => Answer::Quit,
    }
}

fn ask_with_dialog(title: &str, message: &str) -> Answer {
    let result = rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title(title)
        .set_description(message)
        .set_buttons(rfd::MessageButtons::OkCancelCustom(TRY_AGAIN.into(), QUIT.into()))
        .show();
    answer_from(&result)
}

/// `port`, waited for and, while it stays busy, asked about through `ask`.
/// `None` when the person chose Quit, or after `MAX_ASKS` questions.
fn acquire_port(
    port: u16,
    first_patience: Duration,
    retry_patience: Duration,
    mut ask: impl FnMut(&str, &str) -> Answer,
) -> Option<Vec<TcpListener>> {
    let mut patience = first_patience;
    for _ in 0..MAX_ASKS {
        let (error, holder) = match bind_waiting(port, patience) {
            Ok(listeners) => return Some(listeners),
            Err(failure) => failure,
        };
        log::error!("asset port busy ({holder:?}): {error}");
        let (title, message) = explain(&error, holder);
        if ask(title, &message) == Answer::Quit {
            return None;
        }
        patience = retry_patience;
    }
    None
}

/// The port, waited for and, if it stays busy, asked about. Called before the
/// app's window exists. Ends the process when the person chooses Quit.
pub fn acquire() -> Vec<TcpListener> {
    acquire_port(PORT, PATIENCE, RETRY_PATIENCE, ask_with_dialog).unwrap_or_else(|| std::process::exit(1))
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

    // Tests run in parallel, so each one takes a port of its own rather than
    // the app's: two of them on 14420 at once would trip over each other.

    #[test]
    fn bind_refuses_when_ipv4_port_is_taken() {
        // Hold the port ourselves, then confirm the bind reports it as taken
        // instead of silently continuing.
        let (_squatter, port) = take_a_port();
        let err = bind_port(port).expect_err("bind must fail while the port is held");
        assert!(err.to_string().contains(&port.to_string()), "error should name the port: {err}");
        assert!(!err.blocked());
    }

    #[test]
    fn bind_succeeds_when_port_is_free_and_holds_both_loopbacks() {
        let port = free_port();
        let listeners = bind_port_soon(port).expect("a free port can be bound");
        assert!(!listeners.is_empty());
        // While held, a second bind must fail.
        assert!(TcpListener::bind(("127.0.0.1", port)).is_err());
        drop(listeners);
        bind_port_soon(port).expect("the port can be taken again once let go");
    }

    /// `bind_port`, giving a port that was just let go a moment to come free.
    ///
    /// On macOS a port can be reported in use for a moment after the socket
    /// that held it has closed, with nothing holding it any more (`lsof`
    /// lists nobody), while other threads are busy on the network. The app
    /// waits that out (`bind_waiting`), and so do tests that let go of a port
    /// and take it straight back: for at most a second, which a port that is
    /// really still held, or one kept by connections in TIME_WAIT, does not
    /// get past.
    fn bind_port_soon(port: u16) -> Result<Vec<TcpListener>, BindError> {
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            match bind_port(port) {
                Err(e) if !e.blocked() && Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
                result => return result,
            }
        }
    }

    /// A listener on a port no other test is given, and that port.
    ///
    /// Several tests let go of their port and then take it again. A port the
    /// system picks (a bind to port 0) comes from its ephemeral range, which
    /// it also draws on for the local end of every outgoing connection, so in
    /// that moment another test running alongside could be handed the same
    /// port and the second bind fails. These ports come from below every
    /// system's ephemeral range (Linux starts at 32768, macOS and Windows at
    /// 49152), and each is handed out once per run.
    fn take_a_port() -> (TcpListener, u16) {
        use std::sync::atomic::{AtomicU32, Ordering};
        use std::sync::OnceLock;
        const FIRST: u32 = 20_000;
        const COUNT: u32 = 10_000;
        // Start somewhere else in each run, so two runs at once (two
        // checkouts) rarely reach for the same ports.
        static START: OnceLock<u32> = OnceLock::new();
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let start = *START.get_or_init(|| std::process::id().wrapping_mul(7919) % COUNT);
        for _ in 0..COUNT {
            let port = (FIRST + (start + NEXT.fetch_add(1, Ordering::Relaxed)) % COUNT) as u16;
            // Another program may hold it, or the system may have reserved
            // it (Windows): try the next one.
            let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) else { continue };
            // `bind_port` takes [::1] as well.
            if matches!(TcpListener::bind(("::1", port)), Err(e) if e.kind() == ErrorKind::AddrInUse) {
                continue;
            }
            return (listener, port);
        }
        panic!("no free port between {FIRST} and {}", FIRST + COUNT - 1);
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

    // ── the question ───────────────────────────────────────────────────────

    #[test]
    fn only_try_again_tries_again() {
        use rfd::MessageDialogResult as R;
        assert_eq!(answer_from(&R::Custom(TRY_AGAIN.into())), Answer::TryAgain);
        assert_eq!(answer_from(&R::Ok), Answer::TryAgain);
        assert_eq!(answer_from(&R::Custom(QUIT.into())), Answer::Quit);
        // Closing the dialog, or anything unexpected, quits.
        assert_eq!(answer_from(&R::Cancel), Answer::Quit);
        assert_eq!(answer_from(&R::No), Answer::Quit);
        assert_eq!(answer_from(&R::Custom("something else".into())), Answer::Quit);
    }

    #[test]
    fn a_free_port_is_taken_without_asking() {
        let (listener, port) = take_a_port();
        drop(listener);
        let mut asked = 0;
        let got = acquire_port(port, Duration::from_secs(1), Duration::from_secs(1), |_, _| {
            asked += 1;
            Answer::Quit
        });
        assert!(got.is_some());
        assert_eq!(asked, 0);
    }

    #[test]
    fn try_again_takes_the_port_once_the_other_program_has_closed() {
        let (listener, port) = take_a_port();
        let (stop, stopped) = std::sync::mpsc::channel::<()>();
        // Another program on the port, until told to close.
        std::thread::spawn(move || {
            listener.set_nonblocking(true).unwrap();
            loop {
                if stopped.try_recv().is_ok() {
                    return; // drops the listener: the port is free
                }
                if let Ok((mut stream, _)) = listener.accept() {
                    stream.set_nonblocking(false).unwrap();
                    let mut request = [0u8; 1024];
                    let _ = stream.read(&mut request);
                    let _ = stream.write_all(b"HTTP/1.0 200 OK\r\nContent-Length: 13\r\n\r\nnot the wired");
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        });

        let mut questions: Vec<(String, String)> = Vec::new();
        let got = acquire_port(port, Duration::from_secs(10), Duration::from_secs(3), |title, message| {
            questions.push((title.to_string(), message.to_string()));
            // The person closes the other program, then chooses Try Again.
            stop.send(()).unwrap();
            Answer::TryAgain
        });

        let listeners = got.expect("Try Again took the port");
        assert_eq!(listeners[0].local_addr().unwrap().port(), port);
        assert_eq!(questions.len(), 1);
        assert_eq!(questions[0].0, "The Wired can't start");
        assert!(questions[0].1.contains("Another program"), "{}", questions[0].1);
    }

    #[test]
    fn quit_gives_up_after_one_question() {
        let (listener, port) = take_a_port();
        answer_with(listener, "<html>not the wired</html>");
        let mut asked = 0;
        let got = acquire_port(port, Duration::from_millis(300), Duration::from_millis(300), |_, _| {
            asked += 1;
            Answer::Quit
        });
        assert!(got.is_none());
        assert_eq!(asked, 1);
    }

    #[test]
    fn try_again_is_not_offered_forever() {
        let (listener, port) = take_a_port();
        answer_with(listener, "<html>not the wired</html>");
        let mut asked = 0;
        let got = acquire_port(port, Duration::from_millis(50), Duration::from_millis(50), |_, _| {
            asked += 1;
            Answer::TryAgain
        });
        assert!(got.is_none());
        assert_eq!(asked, MAX_ASKS);
    }

    // ── another process on the port ────────────────────────────────────────
    //
    // The cases that matter happen across processes: an old copy of the app,
    // or the installer that started this one, letting go of the port. These
    // tests start this test binary again as that other process.

    const HOLD_PORT: &str = "WIRED_TEST_HOLD_PORT";
    const HOLD_MS: &str = "WIRED_TEST_HOLD_MS";
    const HOLD_PAGE: &str = "WIRED_TEST_HOLD_PAGE";
    const HOLD_READY: &str = "WIRED_TEST_HOLD_READY";

    /// Not a test of its own: the body of the other process. It holds the
    /// port, answers every connection with the page and closes it first (so
    /// the closed connections linger on its side), then exits.
    #[test]
    #[ignore = "run by the tests below as a separate process"]
    fn hold_port_in_another_process() {
        let Ok(port) = std::env::var(HOLD_PORT) else { return };
        let port: u16 = port.parse().unwrap();
        let hold = Duration::from_millis(std::env::var(HOLD_MS).unwrap().parse().unwrap());
        let page = std::env::var(HOLD_PAGE).unwrap_or_default();
        // The test that started this process has just let go of the port:
        // give it the same moment `bind_port_soon` does.
        let deadline = Instant::now() + Duration::from_secs(1);
        let listener = loop {
            match TcpListener::bind(("127.0.0.1", port)) {
                Ok(listener) => break listener,
                Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
                Err(e) => panic!("the holder could not take the port: {e}"),
            }
        };
        // Tell the test that started this process that the port is taken.
        std::fs::File::create(std::env::var(HOLD_READY).unwrap()).unwrap();
        listener.set_nonblocking(true).unwrap();
        let until = Instant::now() + hold;
        while Instant::now() < until {
            if let Ok((mut stream, _)) = listener.accept() {
                stream.set_nonblocking(false).unwrap();
                let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request);
                let _ = write!(
                    stream,
                    "HTTP/1.0 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{page}",
                    page.len()
                );
                drop(stream);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Start the other process holding `port` for `hold`, and wait until it has it.
    fn another_process_holds(port: u16, hold: Duration, page: &str) -> std::process::Child {
        // The other process says it has the port by creating this file.
        // Checking the port from here would disturb what is being tested: a
        // bind holds the port for a moment, so the other process's bind can
        // fail on it, or the check can land between that bind and its listen;
        // connecting instead made the timing of
        // `waits_for_another_copy_of_the_app_to_let_go_of_the_port` flaky on
        // macOS.
        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("ready");
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "localhost::tests::hold_port_in_another_process", "--test-threads=1"])
            .env(HOLD_PORT, port.to_string())
            .env(HOLD_MS, hold.as_millis().to_string())
            .env(HOLD_PAGE, page)
            .env(HOLD_READY, &ready)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        while !ready.exists() {
            if let Some(status) = child.try_wait().unwrap() {
                panic!("the other process ended before it took the port: {status}");
            }
            assert!(Instant::now() < deadline, "the other process never took the port");
            std::thread::sleep(Duration::from_millis(5));
        }
        child
    }

    /// A port no other test is given, with nothing on it.
    fn free_port() -> u16 {
        let (listener, port) = take_a_port();
        drop(listener);
        port
    }

    #[test]
    fn waits_for_another_copy_of_the_app_to_let_go_of_the_port() {
        let port = free_port();
        let mut old_copy = another_process_holds(port, Duration::from_millis(2500), "<title>The Wired</title>");
        let started = Instant::now();

        let listeners = bind_waiting(port, PATIENCE).expect("taken once the old copy exited");

        assert!(started.elapsed() >= Duration::from_millis(1500), "took it too early: {:?}", started.elapsed());
        assert!(started.elapsed() < PATIENCE);
        assert_eq!(listeners[0].local_addr().unwrap().port(), port);
        old_copy.wait().unwrap();
    }

    #[test]
    fn the_port_is_free_the_moment_the_previous_holder_has_exited() {
        // The previous holder served pages and closed those connections
        // itself, so they linger on its side for a while (TIME_WAIT). That
        // must not keep the port from being taken again: if it did, a few
        // seconds of waiting would not be enough.
        let port = free_port();
        let mut holder = another_process_holds(port, Duration::from_millis(1500), "<title>The Wired</title>");
        for _ in 0..3 {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            stream.write_all(b"GET / HTTP/1.0\r\n\r\n").unwrap();
            let mut page = Vec::new();
            let _ = stream.read_to_end(&mut page);
            assert!(!page.is_empty(), "the holder answered");
        }
        holder.wait().unwrap();

        let listeners = bind_port_soon(port).expect("the port is free once its holder has exited");
        assert_eq!(listeners[0].local_addr().unwrap().port(), port);
    }

    #[test]
    fn another_program_in_another_process_is_recognised_quickly() {
        let port = free_port();
        let mut program = another_process_holds(port, Duration::from_secs(8), "<html>some other server</html>");
        let started = Instant::now();

        let (_, holder) = bind_waiting(port, PATIENCE).expect_err("the port stays busy");

        assert_eq!(holder, Holder::OtherProgram);
        assert!(started.elapsed() < Duration::from_secs(4), "waited {:?}", started.elapsed());
        let _ = program.kill();
        let _ = program.wait();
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
        // A copy with no window cannot be quit from the app: say where to end it.
        assert!(text.contains(END_A_HIDDEN_COPY));
        assert!(explain(&busy, Holder::Unknown).1.contains(END_A_HIDDEN_COPY));
        assert!(!explain(&busy, Holder::OtherProgram).1.contains(END_A_HIDDEN_COPY));

        for holder in [Holder::OtherProgram, Holder::Unknown] {
            let (title, text) = explain(&busy, holder);
            assert_eq!(title, "The Wired can't start");
            assert!(text.contains("Another program"));
        }

        // Refused: worded for whoever answers on the port, if anyone does.
        let refused = error(ErrorKind::PermissionDenied);
        let (_, text) = explain(&refused, Holder::Unknown);
        assert!(text.contains("not letting The Wired use"));
        assert!(text.contains("restarting the computer"));
        assert_eq!(explain(&refused, Holder::TheWired).0, "The Wired is still closing");
        assert!(explain(&refused, Holder::OtherProgram).1.contains("Another program"));

        for holder in [Holder::TheWired, Holder::OtherProgram, Holder::Unknown] {
            let (_, text) = explain(&busy, holder);
            assert!(text.contains(&PORT.to_string()));
            assert!(text.contains("Try Again"));
        }
    }
}
