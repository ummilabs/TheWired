//! A real relay on a loopback port and a WebSocket client for it.

use futures::stream::{SplitSink, SplitStream};
use futures::{SinkExt, StreamExt};
use serde_json::Value;
use std::time::Duration;
use thewired_relay::config::Config;
use thewired_relay::db::Db;
use thewired_relay::nostr::event::Event;
use thewired_relay::server;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout, Instant};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{Error, Message};
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

use super::{sign_event, TestIdentity};

pub fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64
}

pub fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

/// Wait until something accepts TCP connections on `port`. Plain TCP: a
/// WebSocket probe would take one of the connection slots under test.
pub async fn wait_for_port(port: u16) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_err() {
        assert!(Instant::now() < deadline, "nothing listens on {port}");
        sleep(Duration::from_millis(20)).await;
    }
}

/// `server::run_until`, stopped by [`TestRelay::stop`].
pub struct TestRelay {
    pub port: u16,
    stop: Option<oneshot::Sender<()>>,
    pub task: JoinHandle<anyhow::Result<()>>,
}

impl TestRelay {
    pub async fn start(pool: sqlx::PgPool, tweak: impl FnOnce(&mut Config)) -> Self {
        let port = free_port();
        let mut config =
            Config { port, database_url: super::test_db_url(), rust_env: "test".to_string(), ..Config::default() };
        tweak(&mut config);
        let (stop, stopped) = oneshot::channel::<()>();
        let task = tokio::spawn(server::run_until(config, Db::Pg(pool), async move {
            let _ = stopped.await;
        }));
        wait_for_port(port).await;
        Self { port, stop: Some(stop), task }
    }

    pub fn url(&self) -> String {
        format!("ws://127.0.0.1:{}", self.port)
    }

    pub fn stop(&mut self) {
        let _ = self.stop.take().expect("already stopped").send(());
    }

    /// One counter of `GET /metrics`.
    pub async fn metric(&self, name: &str) -> u64 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", self.port)).await.unwrap();
        tcp.write_all(b"GET /metrics HTTP/1.1\r\nHost: relay\r\nConnection: close\r\n\r\n").await.unwrap();
        let mut body = String::new();
        tcp.read_to_string(&mut body).await.unwrap();
        let line = body.lines().find(|l| l.split(' ').next() == Some(name)).expect(name);
        line.rsplit(' ').next().unwrap().trim().parse().unwrap()
    }
}

/// How a client's socket ended.
#[derive(Debug)]
pub enum End {
    Close(Option<CloseFrame>),
    /// No close frame: the TCP stream ended or was reset.
    Dropped,
}

pub struct Client {
    pub tx: SplitSink<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>, Message>,
    pub rx: SplitStream<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>>,
    url: String,
    /// The challenge the relay greeted with, once a frame was read.
    challenge: Option<String>,
}

impl Client {
    pub async fn connect(url: &str) -> Self {
        Self::try_connect(url, None).await.expect("connect")
    }

    /// Connect, optionally as the proxied client `forwarded_for`.
    pub async fn try_connect(url: &str, forwarded_for: Option<&str>) -> Result<Self, Error> {
        let mut request = url.into_client_request()?;
        if let Some(ip) = forwarded_for {
            request.headers_mut().insert("x-forwarded-for", ip.parse().unwrap());
        }
        let (ws, _) = connect_async(request).await?;
        let (tx, rx) = ws.split();
        Ok(Self { tx, rx, url: url.to_string(), challenge: None })
    }

    pub async fn send(&mut self, frame: String) {
        self.tx.send(Message::Text(frame.into())).await.expect("send");
    }

    pub async fn req(&mut self, sub: &str, filters: &str) {
        self.send(format!(r#"["REQ","{sub}",{filters}]"#)).await;
    }

    /// The next text frame, or how the socket ended.
    pub async fn next(&mut self) -> Result<Value, End> {
        loop {
            let got = timeout(Duration::from_secs(20), self.rx.next()).await.expect("no frame for 20 s");
            match got {
                Some(Ok(Message::Text(t))) => {
                    let frame: Value = serde_json::from_str(&t).expect("JSON frame");
                    if frame[0] == "AUTH" {
                        self.challenge = frame[1].as_str().map(str::to_string);
                    }
                    return Ok(frame);
                }
                Some(Ok(Message::Close(frame))) => return Err(End::Close(frame)),
                Some(Ok(_)) => {}
                Some(Err(_)) | None => return Err(End::Dropped),
            }
        }
    }

    /// Frames up to and including the first of type `last`.
    pub async fn until(&mut self, last: &str) -> Vec<Value> {
        let mut frames = Vec::new();
        loop {
            let frame = self.next().await.unwrap_or_else(|end| panic!("socket ended ({end:?}) before {last}: {frames:?}"));
            let done = frame[0] == last;
            frames.push(frame);
            if done {
                return frames;
            }
        }
    }

    /// The answer to a REQ: its frames up to EOSE or CLOSED for `sub`.
    pub async fn answer(&mut self, sub: &str) -> Vec<Value> {
        let mut frames = Vec::new();
        loop {
            let frame = self.next().await.expect("socket ended before the answer");
            if frame[1] != sub {
                continue;
            }
            let done = frame[0] == "EOSE" || frame[0] == "CLOSED";
            frames.push(frame);
            if done {
                return frames;
            }
        }
    }

    /// Read on until the socket ends.
    pub async fn end(&mut self) -> End {
        loop {
            if let Err(end) = self.next().await {
                return end;
            }
        }
    }

    /// Publish `event`; its OK as `(accepted, message)`.
    pub async fn publish(&mut self, event: &Event) -> (bool, String) {
        self.send(format!(r#"["EVENT",{}]"#, serde_json::to_string(event).unwrap())).await;
        let ok = self.until("OK").await.pop().unwrap();
        assert_eq!(ok[1], event.id.as_str(), "OK for another event");
        (ok[2].as_bool().unwrap(), ok[3].as_str().unwrap().to_string())
    }

    /// Answer the challenge the relay greets with, as `who`.
    pub async fn auth(&mut self, who: &TestIdentity) {
        if self.challenge.is_none() {
            self.until("AUTH").await;
        }
        let challenge = self.challenge.clone().unwrap();
        let tags = vec![vec!["relay".to_string(), self.url.clone()], vec!["challenge".to_string(), challenge]];
        let event = sign_event(who, 22242, tags, "", now());
        self.send(format!(r#"["AUTH",{}]"#, serde_json::to_string(&event).unwrap())).await;
        let ok = self.until("OK").await.pop().unwrap();
        assert_eq!(ok[2], true, "AUTH refused: {ok}");
    }
}

/// The ids of the EVENT frames in `frames`, in order.
pub fn event_ids(frames: &[Value]) -> Vec<String> {
    frames.iter().filter(|f| f[0] == "EVENT").map(|f| f[2]["id"].as_str().unwrap().to_string()).collect()
}

pub fn note(who: &TestIdentity, content: &str, created_at: i64) -> Event {
    sign_event(who, 1, vec![], content, created_at)
}

pub const BACKLOG: usize = 160;

/// Store [`BACKLOG`] notes, 16 MB in all: more than the socket buffers of both
/// ends hold, so a client that asks for them and does not read blocks the
/// relay's write.
pub async fn store_backlog(pool: &sqlx::PgPool) {
    let author = TestIdentity::from_seed(1);
    let content = "x".repeat(100_000);
    let db = Db::Pg(pool.clone());
    let start = now() - 10_000;
    for i in 0..BACKLOG as i64 {
        assert!(db.store_event(&note(&author, &content, start + i)).await.unwrap());
    }
}
