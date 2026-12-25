//! Engines the person runs themselves (Ollama, LM Studio, any other
//! OpenAI-compatible server on this computer), asked on the webview's behalf.
//!
//! A packaged app's HTTP permission covers `https` only, so the HTTP plugin
//! refuses a server on loopback. Widening that permission would hand every
//! script in the page the whole of loopback: any port, path, method and header,
//! and every answer. Here the page names a port and one of three fixed
//! questions, and this module decides the rest: the address (loopback, never
//! looked up), what a chat request may hold, that an answer cannot send the
//! request elsewhere, how long and how large an answer may be, and that only an
//! engine's answer is passed back.
//!
//! What a script in the page could still do with this is written down in
//! docs/AI_ENGINE.md, "Local engines over IPC". Keep the two in step.

use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::Duration;

use reqwest::header::CONTENT_TYPE;
use reqwest::Method;
use tauri::ipc::Channel;
use tauri::State;
use tokio::sync::watch;

use super::{
    cancelled, lock, relay_answer, request_cancelled, ErrorCode, Inner, LlmError, LlmState, ProxyEvent, RequestGuard,
    MAX_REQUEST_BODY_BYTES,
};

/// The host in every URL built here. [`client`] itself answers where it is.
const HOST: &str = "localhost";

/// How many different ports may be asked in one run of the app. A person has a
/// few engines; a script looking for whatever listens on this computer would
/// need thousands.
const MAX_PORTS: usize = 16;

const MIB: usize = 1024 * 1024;

/// What one answer may cost.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Limits {
    bytes: usize,
    /// Without a single byte. A model that is not in memory yet is loaded
    /// before its first word, which can take minutes.
    silence: Duration,
    /// From connecting to the last byte. A chat nobody stops (the page was
    /// reloaded) ends here at the latest.
    total: Duration,
}

const LIST: Limits =
    Limits { bytes: 4 * MIB, silence: Duration::from_secs(10), total: Duration::from_secs(10) };
const CHAT: Limits =
    Limits { bytes: 64 * MIB, silence: Duration::from_secs(10 * 60), total: Duration::from_secs(2 * 60 * 60) };

#[derive(Debug, PartialEq, Eq)]
struct Question {
    method: Method,
    path: &'static str,
    limits: Limits,
}

/// Everything the webview may ask. A fixed table, not a prefix: nothing of the
/// page's own path reaches the URL.
fn question(method: &str, path: &str) -> Option<Question> {
    let (method, path, limits) = match (method, path) {
        // Ollama's own list, which is how Ollama is recognised.
        ("GET", "/api/tags") => (Method::GET, "/api/tags", LIST),
        ("GET", "/v1/models") => (Method::GET, "/v1/models", LIST),
        ("POST", "/v1/chat/completions") => (Method::POST, "/v1/chat/completions", CHAT),
        _ => return None,
    };
    Some(Question { method, path, limits })
}

/// A chat request, field by field as the app writes it (`openaiCompat.ts`). Both
/// sides are tested against the same example, `__tests__/chatRequest.json`.
#[allow(dead_code)] // nobody reads the values: a body fits, or it does not
mod chat {
    use serde::de::IgnoredAny;
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct Request {
        model: String,
        messages: Vec<Message>,
        stream: Option<bool>,
        stream_options: Option<IgnoredAny>,
        tools: Option<Vec<Tool>>,
        temperature: Option<f64>,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Message {
        role: String,
        /// Text, not a list of parts.
        content: Option<String>,
        name: Option<String>,
        tool_call_id: Option<String>,
        tool_calls: Option<Vec<Tool>>,
    }

    /// What the model may call, or a call of it, which has an id.
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Tool {
        id: Option<String>,
        r#type: ToolType,
        function: IgnoredAny,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "lowercase")]
    enum ToolType {
        Function,
    }
}

/// Only a chat request is sent to an engine, on one line. That also keeps the
/// page from slipping commands to a program that is no web server and reads its
/// input line by line (a cache, a mail server).
fn is_chat_request(body: &str) -> bool {
    body.starts_with('{') && !body.contains(['\r', '\n']) && serde_json::from_str::<chat::Request>(body).is_ok()
}

/// Engines answer in JSON or as an event stream. Anything else is some other
/// program that happens to listen on the port, and its answer is not passed on.
fn is_engine_answer(content_type: &str) -> bool {
    let kind = content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    kind == "application/json"
        || kind == "text/event-stream"
        || (kind.starts_with("application/") && kind.ends_with("+json"))
}

fn not_allowed(message: &str) -> LlmError {
    LlmError::new(ErrorCode::NotAllowed, message)
}

fn nothing_on(port: u16) -> LlmError {
    LlmError::new(ErrorCode::Network, format!("Nothing answers on port {port}. Is the engine running?"))
}

fn client(limits: Limits) -> Result<reqwest::Client, LlmError> {
    reqwest::Client::builder()
        // Both loopback addresses, since some servers listen on only one of
        // them. Answered here, so neither DNS nor a hosts file has a say.
        .resolve_to_addrs(HOST, &[(Ipv4Addr::LOCALHOST, 0).into(), (Ipv6Addr::LOCALHOST, 0).into()])
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(Duration::from_secs(5))
        .read_timeout(limits.silence)
        .timeout(limits.total)
        .build()
        .map_err(|e| LlmError::new(ErrorCode::Io, format!("http client: {e}")))
}

/// Ask whatever listens on `port` and pass an engine's answer to `on_event`.
async fn ask(
    port: u16,
    question: Question,
    body: Option<String>,
    cancel: &mut watch::Receiver<bool>,
    on_event: &mut (dyn FnMut(ProxyEvent) + Send),
) -> Result<(), LlmError> {
    let failed = move |e: reqwest::Error| {
        if e.is_connect() {
            nothing_on(port)
        } else if e.is_timeout() {
            LlmError::new(ErrorCode::Network, format!("The engine on port {port} took too long to answer."))
        } else {
            LlmError::new(ErrorCode::Network, format!("The connection to the engine on port {port} broke off."))
        }
    };
    let url = format!("http://{HOST}:{port}{}", question.path);
    // No header comes from the page.
    let mut request = client(question.limits)?.request(question.method, url);
    if let Some(body) = body {
        request = request.header(CONTENT_TYPE, "application/json").body(body);
    }
    let response = tokio::select! {
        r = request.send() => r.map_err(failed)?,
        _ = request_cancelled(cancel) => return Err(cancelled()),
    };
    let content_type = response.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default();
    if !is_engine_answer(content_type) {
        let status = response.status().as_u16();
        return Err(LlmError::new(
            ErrorCode::UnexpectedResponse,
            format!("The program on port {port} does not answer like an AI engine (status {status})."),
        ));
    }
    relay_answer(response, question.limits.bytes, &failed, cancel, on_event).await
}

impl Inner {
    /// Whether the webview may ask this port at all.
    fn admit_port(&self, port: u16) -> Result<(), LlmError> {
        {
            let mut asked = lock(&self.local_ports);
            if !asked.contains(&port) && asked.len() >= MAX_PORTS {
                return Err(not_allowed(
                    "Too many different ports were tried since the app started. Restart the app to try another one.",
                ));
            }
            asked.insert(port);
        }
        // The built-in engine is asked through `llm_request`, which knows its
        // key. Its port is no business of the page's, so it looks closed here.
        if lock(&self.lifecycle).port() == Some(port) {
            return Err(nothing_on(port));
        }
        Ok(())
    }
}

/// One request from the webview, from checking it to the last piece of the answer.
async fn request(
    inner: &Inner,
    id: String,
    port: u16,
    method: &str,
    path: &str,
    body: Option<String>,
    on_event: &mut (dyn FnMut(ProxyEvent) + Send),
) -> Result<(), LlmError> {
    let question = question(method, path).ok_or_else(|| {
        not_allowed("The address of an engine is its port and /v1, for example http://localhost:11434/v1.")
    })?;
    match &body {
        Some(body) if question.method == Method::POST => {
            if body.len() > MAX_REQUEST_BODY_BYTES {
                return Err(not_allowed("That request is too large."));
            }
            if !is_chat_request(body) {
                return Err(not_allowed("That is not a chat request."));
            }
        }
        None if question.method == Method::GET => {}
        _ => return Err(not_allowed("That is not a request an engine is sent.")),
    }
    inner.admit_port(port)?;
    let mut cancel = inner.register_request(&id)?;
    let _guard = RequestGuard { inner, id };
    ask(port, question, body, &mut cancel, on_event).await
}

/// Ask an engine the person runs on this computer and stream its answer back.
/// The webview supplies a port, one of the fixed questions and, for a chat, a
/// JSON body. Stopped with `llm_request_cancel`, like the built-in engine's.
#[tauri::command]
pub async fn llm_local_request(
    state: State<'_, LlmState>,
    request_id: String,
    port: u16,
    method: String,
    path: String,
    body: Option<String>,
    on_event: Channel<ProxyEvent>,
) -> Result<(), LlmError> {
    request(&state.0, request_id, port, &method, &path, body, &mut |event| {
        let _ = on_event.send(event);
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::super::supervisor::pick_free_port;
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};
    use std::time::Instant;

    const CHAT_BODY: &str = r#"{"model":"m","stream":true,"messages":[{"role":"user","content":"hi"}]}"#;

    /// Read one request, head and body, as text.
    fn read_request(stream: &mut TcpStream) -> String {
        let mut request = Vec::new();
        let mut byte = [0u8; 1];
        while !request.ends_with(b"\r\n\r\n") {
            match stream.read(&mut byte) {
                Ok(1) => request.push(byte[0]),
                _ => break,
            }
        }
        let head = String::from_utf8_lossy(&request).to_ascii_lowercase();
        let length = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .and_then(|n| n.trim().parse::<usize>().ok())
            .unwrap_or(0);
        let mut body = vec![0u8; length];
        let _ = stream.read_exact(&mut body);
        request.extend(body);
        String::from_utf8_lossy(&request).into_owned()
    }

    /// A stand-in engine: `serve` answers each connection, and every request is
    /// kept.
    fn server(
        listener: TcpListener,
        serve: impl Fn(&mut TcpStream) + Send + 'static,
    ) -> (u16, Arc<Mutex<Vec<String>>>) {
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let request = read_request(&mut stream);
                log.lock().unwrap().push(request);
                serve(&mut stream);
            }
        });
        (port, seen)
    }

    fn loopback() -> TcpListener {
        TcpListener::bind("127.0.0.1:0").unwrap()
    }

    /// A stand-in engine that gives the same answer to everything.
    fn answering(answer: impl Into<String>) -> (u16, Arc<Mutex<Vec<String>>>) {
        let answer = answer.into();
        server(loopback(), move |stream| {
            let _ = stream.write_all(answer.as_bytes());
        })
    }

    fn response(status: &str, content_type: &str, body: &str) -> String {
        format!("HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nConnection: close\r\n\r\n{body}")
    }

    /// Run one request the way the command does, keeping what the page gets.
    async fn run(
        inner: &Inner,
        port: u16,
        method: &str,
        path: &str,
        body: Option<&str>,
    ) -> (Result<(), LlmError>, Vec<ProxyEvent>) {
        let mut events = Vec::new();
        let result =
            request(inner, "r".into(), port, method, path, body.map(str::to_owned), &mut |e| events.push(e)).await;
        (result, events)
    }

    fn text_of(events: &[ProxyEvent]) -> String {
        events
            .iter()
            .filter_map(|e| match e {
                ProxyEvent::Chunk { text } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn three_questions_exist_and_nothing_else() {
        assert_eq!(question("GET", "/api/tags").unwrap().path, "/api/tags");
        assert_eq!(question("GET", "/v1/models").unwrap().path, "/v1/models");
        assert_eq!(question("POST", "/v1/chat/completions").unwrap().path, "/v1/chat/completions");
        for (method, path) in [
            ("POST", "/api/tags"),
            // Ollama's own routes that change things or fetch from elsewhere.
            ("POST", "/api/pull"),
            ("POST", "/api/create"),
            ("POST", "/api/push"),
            ("DELETE", "/api/delete"),
            ("POST", "/api/generate"),
            ("POST", "/v1/models"),
            ("POST", "/v1/completions"),
            ("POST", "/v1/embeddings"),
            ("GET", "/v1/chat/completions"),
            ("GET", "/"),
            ("GET", ""),
            ("get", "/v1/models"),
            ("GET", "/v1/models/"),
            ("GET", "/v1/models?x=1"),
            ("GET", "/v1/models#x"),
            ("GET", "/v1/../v1/models"),
            ("GET", "@evil.example/v1/models"),
            ("GET", ".evil.example/v1/models"),
            ("GET", "0/v1/models"),
            ("GET", "//evil.example/v1/models"),
            ("GET", "http://evil.example/v1/models"),
            ("GET", "/v1/models HTTP/1.1\r\nX: y"),
        ] {
            assert_eq!(question(method, path), None, "{method} {path:?}");
        }
    }

    #[test]
    fn the_apps_own_chat_request_is_passed_on() {
        // Everything the app ever puts into one. The client's tests hold it to
        // the same file (`providers.test.ts`).
        let full: serde_json::Value =
            serde_json::from_str(include_str!("../../../src/features/ai/__tests__/chatRequest.json")).unwrap();
        for body in [
            CHAT_BODY,
            &full.to_string(),
            r#"{"model":"m","messages":[{"role":"user","content":"line one\nline two"}]}"#,
            r#"{"model":"m","messages":[{"role":"assistant","content":null}]}"#,
        ] {
            assert!(is_chat_request(body), "{body}");
        }
    }

    #[test]
    fn a_chat_request_is_one_line_of_json() {
        for body in [
            "",
            "set key 0 0 5",
            r#""text""#,
            r#"["m",[["user","hi"]]]"#,
            r#" {"model":"m","messages":[]}"#,
            r#"{"model":"m","messages":[]"#,
            r#"{"model":"m","messages":[]} trailing"#,
            "{\"model\":\"m\",\n\"messages\":[]}",
            "{\"model\":\"m\",\"messages\":[]}\r\nFLUSHALL\r\n",
            // Half an emoji. The client sends none (`requestJSON`).
            r#"{"model":"m","messages":[{"role":"user","content":"\ud83d"}]}"#,
        ] {
            assert!(!is_chat_request(body), "{body:?}");
        }
    }

    #[test]
    fn a_chat_request_holds_nothing_the_app_does_not_send() {
        let request = |extra: &str| format!(r#"{{"model":"m","messages":[]{extra}}}"#);
        let message = |fields: &str| format!(r#"{{"model":"m","messages":[{{"role":"user",{fields}}}]}}"#);
        let tool = |fields: &str| request(&format!(r#","tools":[{{{fields}}}]"#));
        for (fits, does_not) in [
            // Another field, the same one twice, one in other letters.
            (request(""), request(r#","options":{}"#)),
            (request(""), request(r#","messages":[]"#)),
            (request(""), request(r#","Messages":[]"#)),
            (message(r#""content":"x""#), message(r#""content":"x","images":["x"]"#)),
            (message(r#""content":"x""#), message(r#""content":"x","content":"x""#)),
            (message(r#""content":"x""#), message(r#""content":"x","Content":"x""#)),
            // Content that is not text.
            (message(r#""content":"x""#), message(r#""content":[{"type":"text","text":"x"}]"#)),
            (message(r#""content":"x""#), message(r#""content":{"text":"x"}"#)),
            // A tool that is no function, offered or called.
            (tool(r#""type":"function","function":{}"#), tool(r#""type":"other","function":{}"#)),
            (tool(r#""type":"function","function":{}"#), tool(r#""type":"function","function":{},"url":"x""#)),
            (
                message(r#""tool_calls":[{"id":"1","type":"function","function":{}}]"#),
                message(r#""tool_calls":[{"id":"1","type":"other","function":{}}]"#),
            ),
            // Not a chat at all.
            (request(""), r#"{"model":"m"}"#.into()),
            (request(""), "{}".into()),
        ] {
            assert!(is_chat_request(&fits), "{fits}");
            assert!(!is_chat_request(&does_not), "{does_not}");
        }
    }

    #[test]
    fn only_json_and_event_streams_count_as_an_engines_answer() {
        for kind in [
            "application/json",
            "application/json; charset=utf-8",
            "Application/JSON",
            "text/event-stream",
            "text/event-stream; charset=utf-8",
            "application/problem+json",
        ] {
            assert!(is_engine_answer(kind), "{kind}");
        }
        for kind in ["", "text/html", "text/html; x=application/json", "text/plain", "application/javascript", "image/svg+xml"]
        {
            assert!(!is_engine_answer(kind), "{kind}");
        }
    }

    #[tokio::test]
    async fn a_chat_reaches_the_engine_and_its_answer_streams_back() {
        let answer = "data: {\"a\":\"café\"}\n\ndata: [DONE]\n\n";
        let (port, seen) = answering(response("200 OK", "text/event-stream", answer));
        let state = LlmState::default();
        let (result, events) = run(&state.0, port, "POST", "/v1/chat/completions", Some(CHAT_BODY)).await;
        result.unwrap();
        assert_eq!(events.first(), Some(&ProxyEvent::Head { status: 200 }));
        assert_eq!(events.last(), Some(&ProxyEvent::End));
        assert_eq!(text_of(&events), answer);

        // What the engine was sent: the fixed route, the page's JSON, and no
        // header that says who is asking or carries anything of the page's.
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert!(seen[0].starts_with("POST /v1/chat/completions HTTP/1.1\r\n"), "{}", seen[0]);
        assert!(seen[0].ends_with(CHAT_BODY));
        let head = seen[0].to_ascii_lowercase();
        assert!(head.contains(&format!("host: localhost:{port}\r\n")));
        for header in ["authorization:", "cookie:", "origin:", "referer:", "user-agent:"] {
            assert!(!head.contains(header), "{header} was sent");
        }
        // The request is over, so its id is free again.
        assert!(lock(&state.0.requests).is_empty());
    }

    #[tokio::test]
    async fn a_model_list_is_asked_for_without_a_body() {
        let list = r#"{"models":[{"name":"llama3.2"}]}"#;
        let (port, seen) = answering(response("200 OK", "application/json; charset=utf-8", list));
        let state = LlmState::default();
        let (result, events) = run(&state.0, port, "GET", "/api/tags", None).await;
        result.unwrap();
        assert_eq!(text_of(&events), list);
        assert!(seen.lock().unwrap()[0].starts_with("GET /api/tags HTTP/1.1\r\n"));
    }

    #[tokio::test]
    async fn a_refused_request_never_leaves_the_app() {
        let (port, seen) = answering(response("200 OK", "application/json", "{}"));
        let state = LlmState::default();
        let too_large = CHAT_BODY.replace("hi", &"x".repeat(MAX_REQUEST_BODY_BYTES));
        for (method, path, body) in [
            ("POST", "/api/pull", Some(CHAT_BODY)),
            ("GET", "/v1/models", Some(CHAT_BODY)),
            ("POST", "/v1/chat/completions", None),
            ("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[],"options":{}}"#)),
            ("POST", "/v1/chat/completions", Some(&too_large)),
        ] {
            let (result, events) = run(&state.0, port, method, path, body).await;
            let sent = body.map(|b| &b[..b.len().min(20)]);
            assert_eq!(result.unwrap_err().code, ErrorCode::NotAllowed, "{method} {path} {sent:?}");
            assert!(events.is_empty());
        }
        assert!(seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_server_that_listens_on_ipv6_loopback_only_is_reached() {
        let Ok(listener) = TcpListener::bind("[::1]:0") else {
            eprintln!("skip: this machine has no IPv6 loopback");
            return;
        };
        let answer = response("200 OK", "application/json", r#"{"data":[]}"#);
        let (port, _seen) = server(listener, move |stream| {
            let _ = stream.write_all(answer.as_bytes());
        });
        let (result, events) = run(&LlmState::default().0, port, "GET", "/v1/models", None).await;
        result.unwrap();
        assert_eq!(text_of(&events), r#"{"data":[]}"#);
    }

    #[tokio::test]
    async fn an_engines_refusal_is_passed_on_with_its_reason() {
        let reason = r#"{"error":{"message":"m does not support tools"}}"#;
        let (port, _seen) = answering(response("400 Bad Request", "application/json", reason));
        let (result, events) = run(&LlmState::default().0, port, "POST", "/v1/chat/completions", Some(CHAT_BODY)).await;
        result.unwrap();
        assert_eq!(events[0], ProxyEvent::Head { status: 400 });
        assert_eq!(text_of(&events), reason);
    }

    #[tokio::test]
    async fn a_redirect_goes_nowhere() {
        let (elsewhere, reached) = answering(response("200 OK", "application/json", r#"{"secret":1}"#));
        for status in ["301 Moved Permanently", "302 Found", "307 Temporary Redirect", "308 Permanent Redirect"] {
            let (port, _seen) = answering(format!(
                "HTTP/1.1 {status}\r\nLocation: http://127.0.0.1:{elsewhere}/v1/models\r\n\
                 Content-Length: 0\r\nConnection: close\r\n\r\n"
            ));
            let (result, events) = run(&LlmState::default().0, port, "GET", "/v1/models", None).await;
            let error = result.unwrap_err();
            assert_eq!(error.code, ErrorCode::UnexpectedResponse, "{status}");
            assert!(error.message.contains(&status[..3]), "{}", error.message);
            assert!(events.is_empty());
        }
        assert!(reached.lock().unwrap().is_empty(), "a redirect was followed");
    }

    #[test]
    fn a_proxy_is_not_asked() {
        // Proxy settings come from the environment, which all tests share. So
        // a request is made in a process of its own that has them.
        let proxy = loopback();
        let address = format!("http://{}", proxy.local_addr().unwrap());
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "llm::local::tests::a_model_list_is_asked_for_without_a_body"])
            .env("http_proxy", &address)
            .env("all_proxy", &address)
            .env_remove("no_proxy")
            .env_remove("NO_PROXY")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&output.stdout);
        assert!(output.status.success() && said.contains("1 passed"), "{said}");
        proxy.set_nonblocking(true).unwrap();
        assert!(proxy.accept().is_err(), "the proxy was asked");
    }

    #[tokio::test]
    async fn another_programs_answer_is_not_passed_on() {
        for (status, kind) in [("200 OK", "text/html"), ("404 Not Found", "text/plain"), ("200 OK", "")] {
            let (port, _seen) = answering(response(status, kind, "PRIVATE PAGE"));
            let (result, events) = run(&LlmState::default().0, port, "GET", "/v1/models", None).await;
            let error = result.unwrap_err();
            assert_eq!(error.code, ErrorCode::UnexpectedResponse, "{status} {kind}");
            assert!(events.is_empty());
            assert!(!error.message.contains("PRIVATE"), "{}", error.message);
        }
        // Something that does not speak HTTP at all.
        let (port, _seen) = answering("-ERR unknown command PRIVATE\r\n");
        let (result, events) = run(&LlmState::default().0, port, "GET", "/v1/models", None).await;
        let error = result.unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        assert!(!error.message.contains("PRIVATE"), "{}", error.message);
        assert!(events.is_empty());
    }

    /// A stand-in engine that sends `piece` over and over until the app hangs
    /// up, which it records.
    fn endless(piece: &'static str, pause: Duration) -> (u16, Arc<Mutex<Option<Instant>>>) {
        let hung_up = Arc::new(Mutex::new(None));
        let noted = hung_up.clone();
        let (port, _seen) = server(loopback(), move |stream| {
            let _ = stream.write_all(response("200 OK", "text/event-stream", "").as_bytes());
            while stream.write_all(piece.as_bytes()).is_ok() {
                std::thread::sleep(pause);
            }
            *noted.lock().unwrap() = Some(Instant::now());
        });
        (port, hung_up)
    }

    async fn hang_up_seen(hung_up: &Mutex<Option<Instant>>) -> bool {
        for _ in 0..200 {
            if hung_up.lock().unwrap().is_some() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    /// Ask with other limits than the real ones, to reach them quickly.
    async fn ask_within(port: u16, limits: Limits) -> (Result<(), LlmError>, usize) {
        let (_tx, mut cancel) = watch::channel(false);
        let mut received = 0usize;
        let question = Question { limits, ..question("POST", "/v1/chat/completions").unwrap() };
        let mut count = |e| {
            if let ProxyEvent::Chunk { text } = e {
                received += text.len();
            }
        };
        let asked = ask(port, question, Some(CHAT_BODY.into()), &mut cancel, &mut count);
        let result = tokio::time::timeout(Duration::from_secs(10), asked).await.expect("no limit ended the request");
        (result, received)
    }

    #[tokio::test]
    async fn an_answer_cannot_grow_without_end() {
        let (port, hung_up) = endless("data: xxxxxxxxxxxxxxxxxxxxxxxx\n\n", Duration::ZERO);
        let (result, received) = ask_within(port, Limits { bytes: 100_000, ..CHAT }).await;
        assert_eq!(result.unwrap_err().code, ErrorCode::UnexpectedResponse);
        assert!(received <= 100_000, "{received} bytes were passed on");
        assert!(hang_up_seen(&hung_up).await, "the connection stayed open");
    }

    #[tokio::test]
    async fn an_answer_cannot_go_on_for_ever() {
        let (port, hung_up) = endless(": still here\n\n", Duration::from_millis(20));
        let started = Instant::now();
        let (result, received) =
            ask_within(port, Limits { total: Duration::from_millis(400), ..CHAT }).await;
        let error = result.unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        assert!(error.message.contains("too long"), "{}", error.message);
        assert!(received > 0, "it did answer, just without end");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(hang_up_seen(&hung_up).await, "the connection stayed open");
    }

    #[tokio::test]
    async fn a_server_that_takes_the_request_and_says_nothing_is_given_up_on() {
        let (port, _seen) = server(loopback(), |stream| {
            // Hold the connection open until the app lets go of it.
            let _ = stream.read(&mut [0u8; 1]);
        });
        let started = Instant::now();
        let (result, _) = ask_within(port, Limits { silence: Duration::from_millis(300), ..CHAT }).await;
        let error = result.unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        assert!(error.message.contains("too long"), "{}", error.message);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn stop_ends_the_answer_and_hangs_up_on_the_engine() {
        // Hanging up is what makes the engine stop computing.
        let (port, hung_up) = endless("data: 1\n\n", Duration::from_millis(20));
        let state = LlmState::default();
        let inner = &state.0;
        let mut pieces = 0usize;
        let started = Instant::now();
        let result =
            request(inner, "stop-me".into(), port, "POST", "/v1/chat/completions", Some(CHAT_BODY.into()), &mut |e| {
                if matches!(e, ProxyEvent::Chunk { .. }) {
                    pieces += 1;
                    if pieces == 2 {
                        // What `llm_request_cancel` does.
                        let _ = lock(&inner.requests).get("stop-me").unwrap().send(true);
                    }
                }
            })
            .await;
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(hang_up_seen(&hung_up).await, "the engine was left computing");
        assert!(lock(&inner.requests).is_empty());
    }

    #[tokio::test]
    async fn stop_works_before_the_first_word() {
        let (port, seen) = server(loopback(), |stream| {
            let _ = stream.read(&mut [0u8; 1]);
        });
        let (tx, mut cancel) = watch::channel(false);
        let watching = seen.clone();
        tokio::spawn(async move {
            while watching.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let _ = tx.send(true);
            std::future::pending::<()>().await;
        });
        let question = question("POST", "/v1/chat/completions").unwrap();
        let started = Instant::now();
        let mut nothing = |_| {};
        let asked = ask(port, question, Some(CHAT_BODY.into()), &mut cancel, &mut nothing);
        let result = tokio::time::timeout(Duration::from_secs(10), asked).await.expect("the request went on");
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn the_built_in_engines_port_looks_like_a_closed_one() {
        let (port, seen) = answering(response("200 OK", "application/json", r#"{"data":[]}"#));
        let state = LlmState::default();
        let inner = &state.0;
        let generation = lock(&inner.lifecycle).begin_start("model-a").unwrap();
        assert!(lock(&inner.lifecycle).mark_running(generation, port));

        let (result, events) = run(inner, port, "GET", "/v1/models", None).await;
        let refused = result.unwrap_err();
        assert!(events.is_empty());
        assert!(seen.lock().unwrap().is_empty(), "the built-in engine was asked");

        let closed = pick_free_port().unwrap();
        let (result, _) = run(inner, closed, "GET", "/v1/models", None).await;
        let closed_error = result.unwrap_err();
        assert_eq!(closed_error.code, ErrorCode::Network);
        assert_eq!(refused.code, closed_error.code);
        assert_eq!(refused.message, closed_error.message.replace(&closed.to_string(), &port.to_string()));
    }

    #[test]
    fn only_a_few_ports_can_be_asked_in_one_run() {
        let state = LlmState::default();
        let inner = &state.0;
        for port in 1..=MAX_PORTS as u16 {
            inner.admit_port(port).unwrap();
        }
        assert_eq!(inner.admit_port(9999).unwrap_err().code, ErrorCode::NotAllowed);
        // The ones already in use go on working.
        inner.admit_port(1).unwrap();
    }
}
