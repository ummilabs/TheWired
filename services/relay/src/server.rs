use axum::{
    extract::{connect_info::ConnectInfo, FromRequest, Request, State, WebSocketUpgrade},
    http::{header, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast;
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::config::Config;
use crate::connection;
use crate::db::Db;
use crate::protocol::conn_slots::ConnSlot;
use crate::protocol::live::LiveSender;
use crate::protocol::runtime::Runtime;
use crate::relay_identity::RelayIdentity;

pub struct AppState {
    pub pool: Db,
    pub config: Config,
    pub broadcast_tx: LiveSender,
    pub relay_identity: RelayIdentity,
    /// Open sockets (`protocol::conn_slots`), capped by `RELAY_MAX_CONNECTIONS`.
    pub active_connections: AtomicUsize,
    /// The relay's canonical WebSocket URL (logs, NIP-11).
    pub relay_url: String,
    /// NIP-42 allow-set: every address a kind-22242 `relay` tag may name —
    /// `relay_url` plus any extra configured URL; for the embedded relay its
    /// loopback, LAN and (added at runtime) tunnel addresses. Compared after
    /// `nip42::normalize_relay_url`. SECURITY (audit 2026-10): the check is
    /// applied in every deployment mode; an "accept any relay tag" mode let a
    /// hostile relay forward our challenge and authenticate with a 22242 the
    /// user signed for it.
    pub auth_relay_urls: std::sync::RwLock<Vec<String>>,
    /// SECURITY: when true (the embedded relay, which can be publicly tunneled),
    /// only accept events destined for groups this relay actually hosts, and
    /// only let `owner_pubkey` create groups — so a stranger can't turn a
    /// personal relay into an open relay (disk-fill / spam DoS). The production
    /// relay (behind the rate-limiting gateway) leaves this false.
    pub hosted_only: bool,
    /// In `hosted_only` mode, the only pubkey allowed to create groups (9007).
    pub owner_pubkey: Option<String>,
    /// Live connections per client address (`conn_slots::client_key`: IPv6 by
    /// the /64), capped by `RELAY_MAX_CONNS_PER_IP`.
    pub ip_conns: std::sync::Mutex<HashMap<IpAddr, usize>>,
    /// Last connect time per client address, for the rate limiter's cold-start
    /// allowance: granted only to the first connection an IP opens within a
    /// rate window, so a reconnect loop cannot mint a fresh allowance per
    /// socket. Entries older than a window are pruned on every connect.
    pub ip_last_connect: std::sync::Mutex<HashMap<IpAddr, std::time::Instant>>,
    /// Counters surfaced in logs and `/health`: connections whose broadcast
    /// receiver lagged, live events skipped by lag (then resynced from
    /// storage), and frames refused by the per-connection rate limiter.
    pub metrics: Metrics,
    /// Currently shadowed pubkeys (`relay.suspended_pubkeys.mode = 'shadowed'`,
    /// migration 008): the live-broadcast filter's copy of what the stored
    /// query path reads from the table. Refreshed every
    /// [`SHADOW_REFRESH_INTERVAL`] and primed on the EVENT path, so a lift
    /// takes at most one interval to reach live subscribers.
    pub shadowed: std::sync::RwLock<std::collections::HashSet<String>>,
    /// Direct messages dropped for shadowed sessions (`nostr::moderation_gate`).
    pub dropped_wraps: std::sync::Mutex<crate::nostr::moderation_gate::DroppedWraps>,
    /// Community authors (`db::community`), the live fan-out's copy of what
    /// the stored query joins (`relay.community_authors`). `None` means no
    /// community — everyone: the embedded relay, or a Postgres relay before
    /// its first successful refresh. Refreshed every
    /// [`COMMUNITY_REFRESH_INTERVAL`] while the policy is `community`,
    /// primed at boot; a failed refresh keeps the previous set.
    pub community: std::sync::RwLock<Option<std::collections::HashSet<String>>>,
    /// Per-pubkey budgets and the stop signal.
    pub runtime: Runtime,
}

impl AppState {
    /// Does a firehose subscription of a reader authenticated as `authed`
    /// receive `author`'s notes under the configured policy? Always for the
    /// author's own, always under policy `all`, otherwise only for a
    /// community author.
    pub fn firehose_serves(&self, author: &str, authed: Option<&str>) -> bool {
        self.firehose_serves_under(self.config.firehose_policy, author, authed)
    }

    /// [`firehose_serves`](Self::firehose_serves) for a connection's read
    /// context, whose policy may be `all` where the configured one is
    /// `community` (the ingest role, `protocol::handler::read_ctx`).
    pub fn firehose_serves_ctx(&self, author: &str, ctx: &crate::nostr::wrap_gate::ReadCtx<'_>) -> bool {
        self.firehose_serves_under(ctx.firehose_policy, author, ctx.authed)
    }

    fn firehose_serves_under(&self, policy: crate::nostr::firehose::FirehosePolicy, author: &str, authed: Option<&str>) -> bool {
        if policy == crate::nostr::firehose::FirehosePolicy::All || authed == Some(author) {
            return true;
        }
        match self.community.read() {
            Ok(guard) => guard.as_ref().is_none_or(|set| set.contains(author)),
            Err(_) => true,
        }
    }

    /// Every address this relay answers to, for recognising itself in a
    /// stored relay list: the NIP-42 allow-set plus `PUBLIC_RELAY_URL`.
    pub(crate) fn own_relay_urls(&self) -> Vec<String> {
        let mut urls = self.auth_relay_urls.read().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(public) = &self.config.public_relay_url {
            urls.push(public.clone());
        }
        urls
    }

    /// Recompute the community author set and mirror it into the table. A
    /// failure (a transient DB error) is logged and leaves the previous set
    /// in place, in memory and in the table.
    pub async fn refresh_community(&self) {
        let start = std::time::Instant::now();
        let own = self.own_relay_urls();
        match self.pool.refresh_community_authors(&own, &self.relay_identity.pubkey).await {
            Ok(Some(set)) => {
                tracing::debug!(
                    community = set.len(),
                    elapsed_ms = start.elapsed().as_millis() as u64,
                    "Community author set refreshed"
                );
                if let Ok(mut c) = self.community.write() {
                    *c = Some(set);
                }
            }
            Ok(None) => {}
            Err(e) => tracing::warn!(error = %e, "Community author refresh failed; keeping the previous set"),
        }
    }
    /// Is `author` shadowed for a reader authenticated as `authed`? The author
    /// always sees its own events.
    pub fn is_shadowed_for(&self, author: &str, authed: Option<&str>) -> bool {
        if authed == Some(author) {
            return false;
        }
        self.shadowed.read().map(|s| s.contains(author)).unwrap_or(false)
    }

    /// Record a pubkey the EVENT path just learned is shadowed.
    pub fn note_shadowed(&self, pubkey: &str) {
        if let Ok(mut s) = self.shadowed.write() {
            s.insert(pubkey.to_string());
        }
    }

    /// Reload the shadowed set from the database.
    pub async fn refresh_shadowed(&self) {
        match self.pool.shadowed_pubkeys().await {
            Ok(set) => {
                if let Ok(mut s) = self.shadowed.write() {
                    *s = set;
                }
            }
            Err(e) => tracing::warn!(error = %e, "Shadowed-pubkey refresh failed"),
        }
    }
}

/// Process-wide counters for the paths that used to drop silently.
#[derive(Default)]
pub struct Metrics {
    pub broadcast_lagged_connections: AtomicU64,
    pub broadcast_skipped_events: AtomicU64,
    pub rate_limited_frames: AtomicU64,
    /// Kind-1059 wraps the intake gate refused (`enforce`).
    pub wrap_intake_refused: AtomicU64,
    /// Kind-1059 wraps stored under `warn` that `enforce` would have refused.
    pub wrap_intake_would_refuse: AtomicU64,
    /// Live kind-1059 wraps sent under the read gate's `warn` to a connection
    /// `enforce` would not have served them to.
    pub wrap_gate_would_deny: AtomicU64,
    /// Anonymous REQs for kind 1059 answered under `warn` (`enforce` closes them).
    pub wrap_gate_would_deny_reqs: AtomicU64,
    /// Events from clients refused because their kind is in `RELAY_BLOCKED_KINDS`.
    pub blocked_kind_refused: AtomicU64,
    /// Events refused because their key was over `RELAY_PUBKEY_RATE_MAX_EVENTS`.
    pub pubkey_rate_limited: AtomicU64,
    /// REQs refused because their connection holds all it may
    /// (`protocol::subscription::Allowance`).
    pub subscription_refused: AtomicU64,
    /// Upgrades refused because the relay holds `RELAY_MAX_CONNECTIONS` sockets.
    pub connections_refused: AtomicU64,
    /// Sockets refused because their address holds `RELAY_MAX_CONNS_PER_IP`.
    pub ip_connections_refused: AtomicU64,
    /// Connections dropped because the client stopped reading.
    pub send_timeouts: AtomicU64,
}

/// NIP-40 sweep cadence.
const SWEEP_INTERVAL: Duration = Duration::from_secs(300);
/// How often the live-broadcast filter reloads the shadowed set.
const SHADOW_REFRESH_INTERVAL: Duration = Duration::from_secs(30);
/// How often the community author set is recomputed (`RELAY_FIREHOSE_POLICY=community`).
const COMMUNITY_REFRESH_INTERVAL: Duration = Duration::from_secs(30);

/// Background task: keep [`AppState::community`] and `relay.community_authors`
/// in step with the account tables and the stored relay lists. The caller
/// primes the set before spawning; the first tick here runs right away too.
pub fn spawn_community_refresh(state: Arc<AppState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(COMMUNITY_REFRESH_INTERVAL);
        loop {
            interval.tick().await;
            state.refresh_community().await;
        }
    })
}

/// Background task: keep [`AppState::shadowed`] in step with the table. The
/// first load runs at boot.
pub fn spawn_shadow_refresh(state: Arc<AppState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(SHADOW_REFRESH_INTERVAL);
        loop {
            interval.tick().await;
            state.refresh_shadowed().await;
        }
    })
}

/// Background task: bring what is stored up to the rules of this version once,
/// then delete expired events every [`SWEEP_INTERVAL`] and apply the gift-wrap
/// retention policy (`RELAY_WRAP_RETENTION_DAYS`). The first sweep runs at
/// boot.
pub fn spawn_sweeper(state: Arc<AppState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        crate::nostr::vanish::honour_stored(&state).await;
        crate::nostr::nip29::metadata::repair_stored_lists(&state).await;
        let mut interval = tokio::time::interval(SWEEP_INTERVAL);
        loop {
            interval.tick().await;
            let now = crate::nostr::wrap_gate::unix_now();
            match state.pool.delete_expired(now).await {
                Ok(n) if n > 0 => tracing::info!(removed = n, "Swept expired events (NIP-40)"),
                Ok(_) => {}
                Err(e) => tracing::warn!(error = %e, "Expiration sweep failed"),
            }
            if let Err(e) = state.pool.prune_slow_mode().await {
                tracing::warn!(error = %e, "Slow mode sweep failed");
            }
            let days = state.config.wrap_retention_days;
            if days > 0 {
                match state.pool.delete_wraps_older_than_days(days).await {
                    Ok(n) if n > 0 => tracing::info!(removed = n, days, "Applied gift-wrap retention"),
                    Ok(_) => {}
                    Err(e) => tracing::warn!(error = %e, "Gift-wrap retention sweep failed"),
                }
            }
        }
    })
}

/// Resolves when the process is asked to stop: SIGTERM (what an orchestrator
/// sends before it kills) or Ctrl-C.
pub async fn shutdown_signal() {
    let ctrl_c = async {
        if tokio::signal::ctrl_c().await.is_err() {
            // No handler could be installed: this one never fires.
            std::future::pending::<()>().await;
        }
    };
    #[cfg(unix)]
    let term = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(e) => {
                tracing::error!(error = %e, "Cannot listen for SIGTERM; it will end the relay without a graceful stop");
                std::future::pending::<()>().await;
            }
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = term => {}
    }
}

/// How long a stop waits for the database pool after the sockets are gone.
const POOL_CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

/// How often a stop looks whether the last connection has ended.
const DRAIN_POLL: Duration = Duration::from_millis(20);

/// Serve `listener` until `shutdown` resolves, then stop: no new connections,
/// a close frame on every open socket, and at most `deadline` for all of it.
/// axum's own graceful shutdown does not know upgraded sockets, so those are
/// told through [`Runtime::stopping`] and waited for by count.
async fn serve_until(
    state: Arc<AppState>,
    listener: tokio::net::TcpListener,
    shutdown: impl Future<Output = ()> + Send + 'static,
    deadline: Duration,
) -> std::io::Result<()> {
    let stopping = state.runtime.stopping.clone();
    let mut stopped = stopping.subscribe();
    let service = build_app(state.clone()).into_make_service_with_connect_info::<SocketAddr>();
    let server = axum::serve(listener, service).with_graceful_shutdown(async move {
        shutdown.await;
        stopping.send_replace(true);
    });
    let served = async {
        server.await?;
        while state.active_connections.load(Ordering::Relaxed) > 0 {
            tokio::time::sleep(DRAIN_POLL).await;
        }
        Ok(())
    };
    let out_of_time = async {
        let _ = stopped.wait_for(|s| *s).await;
        tokio::time::sleep(deadline).await;
    };
    tokio::select! {
        result = served => result,
        _ = out_of_time => {
            tracing::warn!(
                connections = state.active_connections.load(Ordering::Relaxed),
                "Shutdown deadline reached with connections still open"
            );
            Ok(())
        }
    }
}

/// Run the relay until the process ends.
pub async fn run(config: Config, pool: Db) -> anyhow::Result<()> {
    run_until(config, pool, std::future::pending()).await
}

/// Run the relay until `shutdown` resolves, then stop within
/// `RELAY_SHUTDOWN_TIMEOUT_SECS`.
pub async fn run_until(
    config: Config,
    pool: Db,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> anyhow::Result<()> {
    let port = config.port;

    let (broadcast_tx, _) = broadcast::channel(config.broadcast_capacity.max(1));

    let relay_identity = RelayIdentity::new(config.relay_secret_key.clone(), &config.rust_env);

    let relay_url = match std::env::var("RELAY_URL") {
        Ok(u) => u,
        Err(_) => {
            let fallback = format!("ws://localhost:{}", port);
            if config.rust_env == "production" {
                // Strict NIP-42 relay-tag matching is on in production; without
                // the public URL every client AUTH fails (`relay.thewired.app`
                // vs `127.0.0.1:7777`) and the DM inbox stays empty.
                tracing::error!(
                    fallback,
                    "RELAY_URL is not set — NIP-42 AUTH will reject every client; set it to the public wss:// URL"
                );
            }
            fallback
        }
    };
    if !config.ingest_pubkeys.is_empty() {
        tracing::info!(count = config.ingest_pubkeys.len(), "Ingest-role pubkeys configured");
    } else if crate::nostr::wrap_gate::ingest_role_missing(config.wrap_auth_gate, &config.ingest_pubkeys) {
        // The backend reads kind-1059 wraps (for the content-free DM push) and
        // kind-1984 reports only as the ingest role. Without a listed pubkey
        // its authenticated socket is an ordinary user and sees nothing — the
        // push queue silently gets no `dm` rows. Dev stacks hit this when
        // RELAY_INGEST_PUBKEYS is missing from .env.
        tracing::warn!(
            "RELAY_INGEST_PUBKEYS is empty while the gift-wrap gate is on: the backend ingester will see no wraps, so there will be no DM pushes (set it to the pubkey of the backend INGEST_SECRET_KEY)"
        );
    }
    tracing::info!(gate = ?config.wrap_auth_gate, "Gift-wrap AUTH gate mode");
    if !config.blocked_kinds.is_empty() {
        tracing::info!(kinds = ?config.blocked_kinds, "Refusing events of blocked kinds from clients");
        for kind in config.ineffective_blocked_kinds() {
            tracing::warn!(
                kind,
                "RELAY_BLOCKED_KINDS lists a relay-generated kind: clients can never publish it and the relay still writes its own"
            );
        }
    }

    let mut auth_relay_urls = vec![relay_url.clone()];
    auth_relay_urls.extend(config.auth_relay_urls.iter().cloned());

    let state = Arc::new(AppState {
        pool,
        config,
        broadcast_tx,
        relay_identity,
        active_connections: AtomicUsize::new(0),
        relay_url,
        auth_relay_urls: std::sync::RwLock::new(auth_relay_urls),
        // Production is a multi-tenant relay; rate limits live in connection.rs.
        hosted_only: false,
        owner_pubkey: None,
        ip_conns: std::sync::Mutex::new(HashMap::new()),
        ip_last_connect: std::sync::Mutex::new(HashMap::new()),
        metrics: Metrics::default(),
        shadowed: std::sync::RwLock::new(Default::default()),
        dropped_wraps: Default::default(),
        community: std::sync::RwLock::new(None),
        runtime: Runtime::default(),
    });

    let mut background = vec![spawn_sweeper(state.clone()), spawn_shadow_refresh(state.clone())];
    tracing::info!(policy = ?state.config.firehose_policy, "Firehose policy");
    if state.config.firehose_policy == crate::nostr::firehose::FirehosePolicy::Community {
        // Primed before the first REQ so the firehose is never empty for
        // want of a set; the table keeps the previous run's set across a
        // restart either way.
        state.refresh_community().await;
        background.push(spawn_community_refresh(state.clone()));
    }

    let listener = tokio::net::TcpListener::bind(format!("0.0.0.0:{}", port)).await?;
    tracing::info!("Relay listening on 0.0.0.0:{}", port);
    let deadline = Duration::from_secs(state.config.shutdown_timeout_secs);
    let served = serve_until(state.clone(), listener, shutdown, deadline).await;
    for task in background {
        task.abort();
    }
    match &state.pool {
        // Let running statements finish, so the server sees a clean goodbye.
        Db::Pg(pool) => {
            let _ = tokio::time::timeout(POOL_CLOSE_TIMEOUT, pool.close()).await;
        }
        #[cfg(feature = "embedded")]
        Db::Sqlite(_) => {}
    }
    served?;
    tracing::info!("Relay stopped");
    Ok(())
}

/// Build the axum router (NIP-11 / WebSocket / health) for a given state.
/// Shared by the production server ([`run`]) and the embedded relay
/// ([`run_embedded`]).
fn build_app(state: Arc<AppState>) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::any())
        .allow_methods([Method::GET, Method::OPTIONS])
        .allow_headers([header::ACCEPT, header::CONTENT_TYPE]);

    Router::new()
        .route("/", get(root_handler))
        .route("/health", get(health))
        .route("/metrics", get(metrics))
        .layer(cors)
        .with_state(state)
}

/// A running embedded relay (Decentralized Spaces M6) — an in-process axum
/// server bound to loopback, backed by SQLite. Lives inside the Tauri client so
/// a user can host their own space relay. Call [`EmbeddedRelay::stop`] to shut
/// it down gracefully.
#[cfg(feature = "embedded")]
pub struct EmbeddedRelay {
    /// The actual bound address (read this when `port = 0` was requested).
    pub addr: SocketAddr,
    /// The relay's NIP-29 signing pubkey (clients pin it as the 39xxx author).
    pub pubkey: String,
    /// `ws://<lan-ip>:<port>` when bound to the LAN (`0.0.0.0`), else None.
    pub lan_url: Option<String>,
    /// Shared with the server task; holds the NIP-42 allow-set.
    state: Arc<AppState>,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    join: tokio::task::JoinHandle<()>,
    sweeper: tokio::task::JoinHandle<()>,
}

#[cfg(feature = "embedded")]
impl EmbeddedRelay {
    /// Register a public address this relay is now reachable under (a tunnel
    /// hostname or a user-supplied public URL) so AUTH events whose `relay`
    /// tag names it are accepted. Any `ws(s)://` or `https://` spelling works;
    /// only the host[:port] is compared. Idempotent.
    pub fn add_auth_relay_url(&self, url: &str) {
        let normalized = crate::protocol::nip42::normalize_relay_url(url);
        if normalized.is_empty() {
            return;
        }
        let mut set = self.state.auth_relay_urls.write().unwrap_or_else(|e| e.into_inner());
        if !set.iter().any(|u| crate::protocol::nip42::normalize_relay_url(u) == normalized) {
            set.push(url.trim().to_string());
        }
    }

    /// Forget a public address (the tunnel went down / the custom URL was
    /// replaced) so a 22242 naming it is rejected again.
    pub fn remove_auth_relay_url(&self, url: &str) {
        let normalized = crate::protocol::nip42::normalize_relay_url(url);
        let mut set = self.state.auth_relay_urls.write().unwrap_or_else(|e| e.into_inner());
        set.retain(|u| crate::protocol::nip42::normalize_relay_url(u) != normalized);
    }

    /// The current NIP-42 allow-set (loopback, LAN, tunnel), as configured.
    pub fn auth_relay_urls(&self) -> Vec<String> {
        self.state.auth_relay_urls.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// The `ws://` URL a local client uses to connect. When the relay is bound to
    /// `0.0.0.0`/`::` (LAN mode), the unspecified bind address isn't a connectable
    /// target — report loopback for local clients; the LAN address is surfaced
    /// separately via `lan_url`.
    pub fn ws_url(&self) -> String {
        let ip = if self.addr.ip().is_unspecified() {
            std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)
        } else {
            self.addr.ip()
        };
        format!("ws://{}", std::net::SocketAddr::new(ip, self.addr.port()))
    }

    /// Close every open socket and await the server task
    /// ([`EMBEDDED_SHUTDOWN_TIMEOUT`] at most).
    pub async fn stop(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        self.sweeper.abort();
        let _ = self.join.await;
    }
}

/// How long [`EmbeddedRelay::stop`] waits for open sockets: the app is
/// closing, or the person pressed Stop.
#[cfg(feature = "embedded")]
const EMBEDDED_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

/// Start an embedded relay bound to **loopback only** (`127.0.0.1`), backed by
/// `db` (a `Db::Sqlite`). `port = 0` lets the OS choose a free port — read it
/// back from [`EmbeddedRelay::addr`]. `relay_secret_key` should be a persisted
/// 32-byte hex key so the relay's 39xxx signatures stay stable across restarts;
/// `None` generates an ephemeral key (fine for tests / first run).
///
/// Returns once the listener is bound, so the caller can immediately hand out
/// the `ws_url()`.
#[cfg(feature = "embedded")]
pub async fn run_embedded(
    db: Db,
    port: u16,
    relay_name: String,
    relay_secret_key: Option<String>,
    owner_pubkey: Option<String>,
    bind_lan: bool,
) -> anyhow::Result<EmbeddedRelay> {
    let (broadcast_tx, _) = broadcast::channel(Config::default().broadcast_capacity);
    let relay_identity = RelayIdentity::new(relay_secret_key, "development");
    let pubkey = relay_identity.pubkey.clone();

    // Loopback by default; `bind_lan` exposes the relay on the local network
    // (`0.0.0.0`) for same-network testing/hosting. Writes are still locked to
    // hosted groups + the owner (`hosted_only`), so LAN exposure is bounded.
    let bind_ip = if bind_lan {
        std::net::Ipv4Addr::UNSPECIFIED
    } else {
        std::net::Ipv4Addr::LOCALHOST
    };
    // Prefer the requested (stable) port; if it's already taken, fall back to an
    // OS-assigned one so the relay still starts rather than failing outright.
    let listener = match tokio::net::TcpListener::bind((bind_ip, port)).await {
        Ok(l) => l,
        Err(_) if port != 0 => {
            tracing::warn!(port, "embedded relay port in use; falling back to an ephemeral port");
            tokio::net::TcpListener::bind((bind_ip, 0)).await?
        }
        Err(e) => return Err(e.into()),
    };
    let addr = listener.local_addr()?;
    // Local clients dial loopback (never the unspecified bind address).
    let relay_url = format!("ws://127.0.0.1:{}", addr.port());
    let lan_url = if bind_lan {
        local_lan_ip().map(|ip| format!("ws://{}:{}", ip, addr.port()))
    } else {
        None
    };
    // NIP-42 allow-set: loopback (localhost/[::1] normalize to it) and the LAN
    // address. Tunnel hostnames are added later via `add_auth_relay_url`.
    let mut auth_relay_urls = vec![relay_url.clone()];
    auth_relay_urls.extend(lan_url.iter().cloned());

    let config = Config {
        database_url: String::new(),
        port: addr.port(),
        relay_name,
        relay_description: "Embedded NIP-29 relay".to_string(),
        relay_secret_key: None,
        rust_env: "development".to_string(),
        ..Config::default()
    };

    let state = Arc::new(AppState {
        pool: db,
        config,
        broadcast_tx,
        relay_identity,
        active_connections: AtomicUsize::new(0),
        relay_url,
        auth_relay_urls: std::sync::RwLock::new(auth_relay_urls),
        // Personal relay (possibly publicly tunneled): only host its own groups,
        // and only the owner may create them.
        hosted_only: true,
        owner_pubkey,
        ip_conns: std::sync::Mutex::new(HashMap::new()),
        ip_last_connect: std::sync::Mutex::new(HashMap::new()),
        metrics: Metrics::default(),
        shadowed: std::sync::RwLock::new(Default::default()),
        dropped_wraps: Default::default(),
        community: std::sync::RwLock::new(None),
        runtime: Runtime::default(),
    });

    let sweeper = spawn_sweeper(state.clone());
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let server_state = state.clone();
    let join = tokio::spawn(async move {
        let stop = async move {
            let _ = shutdown_rx.await;
        };
        if let Err(e) = serve_until(server_state, listener, stop, EMBEDDED_SHUTDOWN_TIMEOUT).await {
            tracing::error!(error = %e, "Embedded relay server error");
        }
    });

    tracing::info!(%addr, lan = bind_lan, "Embedded relay listening");
    Ok(EmbeddedRelay {
        addr,
        pubkey,
        lan_url,
        state,
        shutdown: Some(shutdown_tx),
        join,
        sweeper,
    })
}

/// Best-effort local LAN IPv4 for the invite address.
///
/// We enumerate interfaces and prefer a **physical-LAN** private address
/// (Wi-Fi/Ethernet — `en*`/`eth*`/`wl*`) over a **tunnel** interface
/// (`utun*`/`tun*`/`wg*`/`ppp*`). The naive "connect a UDP socket to 8.8.8.8 and
/// read the source IP" trick returns whatever owns the *default route* — which,
/// under a full-tunnel VPN, is the VPN's address (e.g. `10.150.x.x`), unreachable
/// by other devices on the actual Wi-Fi. A tunnel address is used only as a
/// fallback (e.g. Tailscale/WireGuard used *as* the LAN, when no physical LAN
/// exists).
#[cfg(feature = "embedded")]
fn local_lan_ip() -> Option<std::net::IpAddr> {
    let ifaces = if_addrs::get_if_addrs().ok()?;
    pick_lan_ipv4(
        ifaces
            .into_iter()
            .filter(|i| !i.is_loopback())
            .map(|i| {
                let ip = i.ip();
                (i.name, ip)
            }),
    )
}

/// Choose the best LAN IPv4 from `(iface_name, ip)` pairs: prefer a physical-LAN
/// private address over a tunnel/VPN one; ignore public, non-IPv4, and
/// non-private addresses. Pure (no syscalls) so the heuristic is unit-tested.
#[cfg(feature = "embedded")]
fn pick_lan_ipv4(
    ifaces: impl Iterator<Item = (String, std::net::IpAddr)>,
) -> Option<std::net::IpAddr> {
    use std::net::{IpAddr, Ipv4Addr};

    fn is_lan_v4(ip: Ipv4Addr) -> bool {
        let [a, b, ..] = ip.octets();
        // RFC1918 private + RFC6598 CGNAT (100.64/10, used by Tailscale).
        // Excludes loopback, link-local (169.254), and public addresses.
        ip.is_private() || (a == 100 && (64..=127).contains(&b))
    }
    fn is_tunnel_iface(name: &str) -> bool {
        let n = name.to_lowercase();
        ["utun", "tun", "tap", "wg", "ppp", "ipsec"].iter().any(|p| n.starts_with(p))
    }

    let mut physical: Option<IpAddr> = None;
    let mut tunnel: Option<IpAddr> = None;
    for (name, ip) in ifaces {
        let IpAddr::V4(v4) = ip else { continue }; // IPv4 only for LAN sharing
        if !is_lan_v4(v4) {
            continue;
        }
        if is_tunnel_iface(&name) {
            tunnel.get_or_insert(IpAddr::V4(v4));
        } else {
            physical.get_or_insert(IpAddr::V4(v4));
        }
    }
    physical.or(tunnel)
}

#[cfg(all(test, feature = "embedded"))]
mod lan_pick_tests {
    use super::pick_lan_ipv4;
    use std::net::IpAddr;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn prefers_physical_lan_over_vpn_tunnel() {
        // The reported bug: en0 = Wi-Fi (192.168.x), utun0 = VPN (10.150.x).
        let got = pick_lan_ipv4(
            [
                ("utun0".to_string(), ip("10.150.208.12")),
                ("en0".to_string(), ip("192.168.86.202")),
            ]
            .into_iter(),
        );
        assert_eq!(got, Some(ip("192.168.86.202")));
    }

    #[test]
    fn falls_back_to_tunnel_when_no_physical_lan() {
        // Tailscale-as-LAN: only a CGNAT address on a tunnel interface.
        let got = pick_lan_ipv4([("utun3".to_string(), ip("100.96.1.2"))].into_iter());
        assert_eq!(got, Some(ip("100.96.1.2")));
    }

    #[test]
    fn ignores_public_and_link_local() {
        let got = pick_lan_ipv4(
            [
                ("en0".to_string(), ip("8.8.8.8")),     // public
                ("en1".to_string(), ip("169.254.1.1")), // link-local, not a real LAN
            ]
            .into_iter(),
        );
        assert_eq!(got, None);
    }
}

/// Handles GET / — serves NIP-11 relay info for plain HTTP requests,
/// upgrades to WebSocket for relay protocol connections.
async fn root_handler(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    req: Request,
) -> impl IntoResponse {
    // NIP-11: if the client sends Accept: application/nostr+json, return relay info
    let is_nip11 = req
        .headers()
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("application/nostr+json"));

    if is_nip11 {
        return nip11_response(&state).into_response();
    }

    // The client's IP for the per-IP connection cap and the connection log
    // lines: behind the Caddy proxy every socket arrives from the proxy, so
    // trust the first hop of X-Forwarded-For only when RELAY_TRUST_PROXY is set.
    let client_ip = client_ip_of(&req, addr, state.config.trust_proxy);
    // What the client says it is, for the same log lines (read before the
    // upgrade consumes the request).
    let client = connection::ClientHeaders::from_headers(req.headers());

    // Otherwise, attempt WebSocket upgrade
    match WebSocketUpgrade::from_request(req, &*state).await {
        Ok(ws) => {
            // The relay-wide cap, before the upgrade: a refusal costs one HTTP
            // answer and no socket.
            let Some(slot) = ConnSlot::reserve(&state, client_ip) else {
                return at_capacity(&state);
            };
            tracing::debug!(remote = %addr, "WebSocket upgrade");
            let resp: Response = ws
                // Cap what tungstenite will buffer for one message / one frame
                // at the advertised limit. Without this the library defaults
                // (64 MiB message, 16 MiB frame) applied and the 128 KiB check
                // in the connection loop ran only after the whole frame was in
                // memory (security audit 2026-10).
                .max_message_size(connection::MAX_MESSAGE_SIZE)
                .max_frame_size(connection::MAX_MESSAGE_SIZE)
                // Allocated per socket up front (the default is 128 KiB), and
                // most frames from a client are a few hundred bytes.
                .read_buffer_size(16 * 1024)
                .on_upgrade(move |socket| {
                    connection::handle_connection(socket, state, slot, addr, client_ip, client)
                })
                .into_response();
            resp
        }
        Err(_) => nip11_response(&state).into_response(),
    }
}

/// The answer to an upgrade when every place is taken (`RELAY_MAX_CONNECTIONS`).
fn at_capacity(state: &AppState) -> Response {
    state.metrics.connections_refused.fetch_add(1, Ordering::Relaxed);
    if state.runtime.should_log_refusal(std::time::Instant::now()) {
        tracing::warn!(max = state.config.max_connections, "Connection limit reached; refusing new connections");
    }
    (StatusCode::SERVICE_UNAVAILABLE, [(header::RETRY_AFTER, "30")], "relay is at capacity\n").into_response()
}

/// Resolve the client IP: the peer address, or the first `X-Forwarded-For`
/// hop when the deployment trusts its proxy.
fn client_ip_of(req: &Request, addr: SocketAddr, trust_proxy: bool) -> IpAddr {
    if trust_proxy {
        if let Some(ip) = req
            .headers()
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(',').next())
            .and_then(|first| first.trim().parse::<IpAddr>().ok())
        {
            return ip;
        }
    }
    addr.ip()
}

fn nip11_response(state: &AppState) -> impl IntoResponse {
    let info = serde_json::json!({
        "name": state.config.relay_name,
        "description": state.config.relay_description,
        // The relay's master key that signs NIP-29 group state (39000/39001/39002).
        // Clients MUST pin this as the expected author when reading group metadata,
        // otherwise any pubkey can forge a group's admin/member lists.
        "pubkey": state.relay_identity.pubkey,
        // 17/44/59: NIP-17 DMs with the kind-1059 recipient gate (§7.1);
        // 40: expiration honoured + swept; 77: negentropy reconciliation.
        "supported_nips": [1, 2, 9, 11, 17, 29, 40, 42, 44, 50, 59, 62, 77],
        "software": "thewired-relay",
        "version": env!("CARGO_PKG_VERSION"),
        "limitation": {
            "max_subscriptions": 100,
            "max_subid_length": crate::protocol::handler::MAX_SUB_ID_LEN,
            // Must match the enforced cap in handler.rs (MAX_FILTERS) so clients
            // that respect NIP-11 don't build REQs the relay then rejects.
            "max_filters": 16,
            "max_limit": 500,
            // Enforced on EVENT (nostr::event::size_limit_violation).
            "max_event_tags": crate::nostr::event::MAX_EVENT_TAGS,
            "max_content_length": crate::nostr::event::MAX_CONTENT_LENGTH,
            "max_message_length": 131072,
            // AUTH is required for some reads (gift wraps, reports, spaces and
            // private groups) and to manage a group, not for the relay as a whole.
            "auth_required": false,
            "restricted_writes": state.hosted_only
        },
        "retention": [
            { "kinds": [1059], "time": if state.config.wrap_retention_days > 0 { serde_json::json!(state.config.wrap_retention_days as u64 * 86400) } else { serde_json::Value::Null } }
        ]
    });
    (
        [(header::CONTENT_TYPE, "application/nostr+json")],
        Json(info),
    )
}

async fn health() -> &'static str {
    "OK"
}

/// Plain-text counters (one `name value` per line) for the formerly-silent
/// paths, so an operator can see whether live fan-out is lagging or clients
/// are hitting the rate limiter without grepping logs.
async fn metrics(State(state): State<Arc<AppState>>) -> String {
    let m = &state.metrics;
    // Community size: 0 while no set is loaded (policy `all`, or not yet primed).
    let community = state.community.read().map(|c| c.as_ref().map_or(0, |s| s.len())).unwrap_or(0);
    format!(
        "relay_connections_active {}\nrelay_broadcast_lagged_connections_total {}\nrelay_broadcast_skipped_events_total {}\nrelay_rate_limited_frames_total {}\nrelay_wrap_intake_refused_total {}\nrelay_wrap_intake_would_refuse_total {}\nrelay_community_authors {}\nrelay_wrap_gate_would_deny_total {}\nrelay_wrap_gate_would_deny_reqs_total {}\nrelay_blocked_kind_refused_total {}\nrelay_pubkey_rate_limited_total {}\nrelay_connections_refused_total {}\nrelay_ip_connections_refused_total {}\nrelay_send_timeouts_total {}\nrelay_subscription_refused_total {}\n",
        state.active_connections.load(Ordering::Relaxed),
        m.broadcast_lagged_connections.load(Ordering::Relaxed),
        m.broadcast_skipped_events.load(Ordering::Relaxed),
        m.rate_limited_frames.load(Ordering::Relaxed),
        m.wrap_intake_refused.load(Ordering::Relaxed),
        m.wrap_intake_would_refuse.load(Ordering::Relaxed),
        community,
        m.wrap_gate_would_deny.load(Ordering::Relaxed),
        m.wrap_gate_would_deny_reqs.load(Ordering::Relaxed),
        m.blocked_kind_refused.load(Ordering::Relaxed),
        m.pubkey_rate_limited.load(Ordering::Relaxed),
        m.connections_refused.load(Ordering::Relaxed),
        m.ip_connections_refused.load(Ordering::Relaxed),
        m.send_timeouts.load(Ordering::Relaxed),
        m.subscription_refused.load(Ordering::Relaxed),
    )
}
