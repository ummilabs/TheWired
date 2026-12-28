use std::collections::BTreeSet;

use crate::nostr::event::is_relay_generated_kind;
use crate::nostr::firehose::FirehosePolicy;
use crate::nostr::wrap_gate::{WrapAuthGate, WrapIntakeGate};

#[derive(Debug, Clone)]
pub struct Config {
    pub database_url: String,
    pub port: u16,
    pub relay_name: String,
    pub relay_description: String,
    pub relay_secret_key: Option<String>,
    pub rust_env: String,

    // ── DM wire contract (docs/DM_WIRE_CONTRACT.md §7) ──
    /// Pubkeys with the *ingest role*: after NIP-42 AUTH they may read every
    /// kind-1059 wrap (metadata only — the backend push planner).
    /// `RELAY_INGEST_PUBKEYS`, comma-separated hex.
    pub ingest_pubkeys: Vec<String>,
    /// `RELAY_WRAP_AUTH_GATE` = enforce (default) | warn | off.
    pub wrap_auth_gate: WrapAuthGate,
    /// Server-side retention for kind-1059 by `first_seen`, in days.
    /// `RELAY_WRAP_RETENTION_DAYS`; 0 = keep forever (default).
    pub wrap_retention_days: u32,
    /// Intake gate for kind-1059 (Postgres only; the embedded relay is a
    /// personal relay with its own write policy). A wrap is stored only when
    /// one of its `p`-tagged recipients has a relay list stored here that
    /// admits it — a kind-10050 DM relay list naming this relay (`RELAY_URL` /
    /// `RELAY_AUTH_RELAY_URLS`, compared like a NIP-42 `relay` tag), or a
    /// kind-10002 when no 10050 is stored here — or when the publishing socket
    /// is NIP-42 authenticated as a recipient. Otherwise `enforce` answers
    /// `OK false blocked:` and stores nothing; `warn` (default) stores it and
    /// logs + counts one line per wrap `enforce` would refuse, so the foreign
    /// share can be measured before flipping; `off` skips the check.
    /// `RELAY_WRAP_INTAKE_GATE` = enforce | warn (default) | off.
    pub wrap_intake_gate: WrapIntakeGate,
    /// Serve kind-1984 reports only to their author and the ingest role
    /// (`nostr::report_gate`). `RELAY_REPORT_READ_GATE` = on (default) | off;
    /// `off` is for local dev without an ingest key.
    pub report_read_gate: bool,

    // ── Firehose (`nostr::firehose`) ──
    /// What an untargeted kind-1 REQ shows (Postgres only; the embedded
    /// relay has no community and serves everyone). `all` is today's
    /// behaviour; `community` restricts firehose requests to community
    /// authors (`db::community`) while every targeted request is unchanged.
    /// `RELAY_FIREHOSE_POLICY` = all (default) | community.
    pub firehose_policy: FirehosePolicy,
    /// The relay's public address when it differs from `RELAY_URL` (a relay
    /// configured with its internal URL behind a proxy). Only used to
    /// recognise this relay in stored kind-10002/10050 lists for the
    /// community set. `PUBLIC_RELAY_URL`.
    pub public_relay_url: Option<String>,

    // ── Refused kinds ──
    /// Kinds this relay refuses from clients. An event of a listed kind that
    /// a client publishes is answered `OK false blocked:` and is neither
    /// stored nor broadcast; REQs are untouched. Events the relay signs
    /// itself are not affected, so listing one of their kinds changes
    /// nothing the relay carries ([`Config::ineffective_blocked_kinds`]).
    /// Empty (default) refuses nothing. `RELAY_BLOCKED_KINDS`,
    /// comma-separated integers.
    pub blocked_kinds: BTreeSet<i32>,

    // ── Rate limits (always on; the Caddy proxy routes the relay around the
    //    gateway, so nothing else limits WebSocket traffic) ──
    /// Messages per window per connection. `RELAY_RATE_MAX_MSGS` (300).
    pub rate_max_msgs: u32,
    /// Window length in seconds. `RELAY_RATE_WINDOW_SECS` (10).
    pub rate_window_secs: u64,
    /// Counted frames allowed during the FIRST window after connect, when the
    /// desktop client re-opens every subscription at once (a cold start is
    /// more than 100 REQs plus NEG chunk REQ/CLOSE pairs).
    /// `RELAY_RATE_COLD_START_MAX_MSGS` (900); never below `rate_max_msgs`.
    pub rate_cold_start_max_msgs: u32,
    /// Concurrent connections per client IP; an IPv6 client is counted by its
    /// /64 (`protocol::conn_slots`). `RELAY_MAX_CONNS_PER_IP` (32); 0 = off.
    pub max_conns_per_ip: usize,
    /// Concurrent connections in total. One over the cap is refused with HTTP
    /// 503 before the WebSocket upgrade; clients on the relay's own network
    /// have a few places more. `RELAY_MAX_CONNECTIONS` (5000); 0 = off.
    pub max_connections: usize,
    /// Events the relay accepts from one pubkey per window, over all its
    /// connections (`protocol::rate_limit`: what is counted, and why).
    /// `RELAY_PUBKEY_RATE_MAX_EVENTS` (1200); 0 = off.
    pub pubkey_rate_max_events: u32,
    /// `RELAY_PUBKEY_RATE_WINDOW_SECS` (60).
    pub pubkey_rate_window_secs: u64,
    /// Most `p` tags on an event of a kind whose `p` tags notify people
    /// (`nostr::event::p_tags_capped`). Follow lists, other lists, gift wraps
    /// and NIP-29 events are never capped. `RELAY_MAX_P_TAGS` (100); 0 = off.
    pub max_p_tags: usize,
    /// Trust `X-Forwarded-For` for the client IP (set behind Caddy).
    /// `RELAY_TRUST_PROXY` = 1|true.
    pub trust_proxy: bool,

    // ── NIP-42 ──
    /// Additional URLs a kind-22242 `relay` tag may name, besides `RELAY_URL`
    /// (e.g. a second public hostname during a DNS move). The relay accepts
    /// an AUTH only for an address in this allow-set; it is never skipped.
    /// `RELAY_AUTH_RELAY_URLS`, comma-separated.
    pub auth_relay_urls: Vec<String>,

    // ── WebSocket keepalive ──
    /// Seconds between server-initiated WebSocket pings. `RELAY_WS_PING_SECS`
    /// (30); 0 = never ping (and never drop idle sockets).
    pub ws_ping_interval_secs: u64,
    /// Drop a connection that has sent nothing (no frame, no pong) for this
    /// many seconds. Sockets a backgrounded phone silently loses otherwise
    /// linger — and keep counting toward `max_conns_per_ip` — until the TCP
    /// stack gives up. `RELAY_WS_IDLE_TIMEOUT_SECS` (90); 0 = never drop.
    pub ws_idle_timeout_secs: u64,

    // ── What one connection may hold in memory ──
    /// Drop a connection that takes longer than this to accept one frame: it
    /// stopped reading, and everything queued behind the frame stays in
    /// memory. `RELAY_WS_SEND_TIMEOUT_SECS` (15); 0 = wait forever.
    pub ws_send_timeout_secs: u64,
    /// Rows a REQ reads from the store at a time (1-500).
    /// `RELAY_REQ_PAGE_ROWS` (100).
    pub req_page_rows: i64,
    /// Bytes of a REQ's answer held before they are sent (`protocol::stored`).
    /// `RELAY_REQ_BUFFER_BYTES` (4 MiB).
    pub req_buffer_bytes: usize,

    // ── Shutdown ──
    /// On SIGTERM: how long to wait for connections to finish what they are
    /// doing and close. Keep it below the supervisor's own kill timeout
    /// (Docker: 10 s). `RELAY_SHUTDOWN_TIMEOUT_SECS` (8).
    pub shutdown_timeout_secs: u64,

    // ── Live fan-out ──
    /// Capacity of the global broadcast channel every connection reads live
    /// events from. A connection that falls further behind than this lags
    /// (`RecvError::Lagged`) and is resynced from storage.
    /// `RELAY_BROADCAST_CAPACITY` (4096).
    pub broadcast_capacity: usize,
    /// A connection that lags again within this many seconds of a resync is
    /// closed (1013) instead of resynced a second time.
    /// `RELAY_RESYNC_COOLDOWN_SECS` (10).
    pub resync_cooldown_secs: u64,

    // ── Postgres pool (`db::pool::PoolSettings`; ignored by the embedded relay) ──
    /// `RELAY_DB_MAX_CONNECTIONS` (20) / `RELAY_DB_MIN_CONNECTIONS` (2).
    pub db_max_connections: u32,
    pub db_min_connections: u32,
    /// Per-statement cap in ms, the session default of every pooled
    /// connection; 0 disables. `RELAY_DB_STATEMENT_TIMEOUT_MS` (10000).
    pub db_statement_timeout_ms: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            database_url: "postgres://thewired:thewired@localhost:5432/thewired".into(),
            port: 7777,
            relay_name: "The Wired Relay".into(),
            relay_description: "Custom NIP-29 relay for The Wired".into(),
            relay_secret_key: None,
            rust_env: "development".into(),
            ingest_pubkeys: Vec::new(),
            wrap_auth_gate: WrapAuthGate::Enforce,
            wrap_retention_days: 0,
            wrap_intake_gate: WrapIntakeGate::Warn,
            report_read_gate: true,
            firehose_policy: FirehosePolicy::All,
            public_relay_url: None,
            blocked_kinds: BTreeSet::new(),
            rate_max_msgs: 300,
            rate_window_secs: 10,
            rate_cold_start_max_msgs: 900,
            max_conns_per_ip: 32,
            max_connections: 5000,
            pubkey_rate_max_events: 1200,
            pubkey_rate_window_secs: 60,
            max_p_tags: 100,
            trust_proxy: false,
            auth_relay_urls: Vec::new(),
            ws_ping_interval_secs: 30,
            ws_idle_timeout_secs: 90,
            ws_send_timeout_secs: 15,
            req_page_rows: 100,
            req_buffer_bytes: 4 * 1024 * 1024,
            shutdown_timeout_secs: 8,
            broadcast_capacity: 4096,
            resync_cooldown_secs: 10,
            db_max_connections: 20,
            db_min_connections: 2,
            db_statement_timeout_ms: 10_000,
        }
    }
}

fn env_or<T: std::str::FromStr>(name: &str, default: T) -> T {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(default)
}

fn env_bool(name: &str) -> bool {
    matches!(
        std::env::var(name).unwrap_or_default().trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

/// Split a `RELAY_BLOCKED_KINDS` value into the kinds it names and the
/// entries that are not a kind. Spaces and empty items are skipped; a kind
/// listed twice counts once. An entry is a kind when it parses as the
/// integer type events carry (`Event::kind`), so anything the relay can
/// receive can be listed.
pub fn parse_blocked_kinds(raw: &str) -> (BTreeSet<i32>, Vec<String>) {
    let mut kinds = BTreeSet::new();
    let mut rejected = Vec::new();
    for entry in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        match entry.parse::<i32>() {
            Ok(kind) => {
                kinds.insert(kind);
            }
            Err(_) => rejected.push(entry.to_string()),
        }
    }
    (kinds, rejected)
}

/// `RELAY_BLOCKED_KINDS`, with one warning per entry that was ignored.
fn blocked_kinds_from_env() -> BTreeSet<i32> {
    let (kinds, rejected) = parse_blocked_kinds(&std::env::var("RELAY_BLOCKED_KINDS").unwrap_or_default());
    for entry in &rejected {
        tracing::warn!(entry = entry.as_str(), "RELAY_BLOCKED_KINDS: ignoring an entry that is not a kind");
    }
    kinds
}

impl Config {
    pub fn from_env() -> Self {
        let d = Config::default();
        Self {
            database_url: std::env::var("DATABASE_URL").unwrap_or(d.database_url),
            port: env_or("RELAY_PORT", d.port),
            relay_name: std::env::var("RELAY_NAME").unwrap_or(d.relay_name),
            relay_description: std::env::var("RELAY_DESCRIPTION").unwrap_or(d.relay_description),
            relay_secret_key: std::env::var("RELAY_SECRET_KEY").ok(),
            rust_env: std::env::var("RUST_ENV").unwrap_or(d.rust_env),
            ingest_pubkeys: std::env::var("RELAY_INGEST_PUBKEYS")
                .unwrap_or_default()
                .split(',')
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                .collect(),
            wrap_auth_gate: WrapAuthGate::parse(
                &std::env::var("RELAY_WRAP_AUTH_GATE").unwrap_or_else(|_| "enforce".into()),
            ),
            wrap_retention_days: env_or("RELAY_WRAP_RETENTION_DAYS", d.wrap_retention_days),
            wrap_intake_gate: WrapIntakeGate::parse(
                &std::env::var("RELAY_WRAP_INTAKE_GATE").unwrap_or_else(|_| "warn".into()),
            ),
            report_read_gate: !matches!(
                std::env::var("RELAY_REPORT_READ_GATE")
                    .unwrap_or_default()
                    .trim()
                    .to_ascii_lowercase()
                    .as_str(),
                "off" | "0" | "false"
            ),
            firehose_policy: FirehosePolicy::parse(&std::env::var("RELAY_FIREHOSE_POLICY").unwrap_or_default()),
            public_relay_url: std::env::var("PUBLIC_RELAY_URL")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            blocked_kinds: blocked_kinds_from_env(),
            rate_max_msgs: env_or("RELAY_RATE_MAX_MSGS", d.rate_max_msgs),
            rate_window_secs: env_or("RELAY_RATE_WINDOW_SECS", d.rate_window_secs),
            rate_cold_start_max_msgs: env_or("RELAY_RATE_COLD_START_MAX_MSGS", d.rate_cold_start_max_msgs),
            max_conns_per_ip: env_or("RELAY_MAX_CONNS_PER_IP", d.max_conns_per_ip),
            max_connections: env_or("RELAY_MAX_CONNECTIONS", d.max_connections),
            pubkey_rate_max_events: env_or("RELAY_PUBKEY_RATE_MAX_EVENTS", d.pubkey_rate_max_events),
            pubkey_rate_window_secs: env_or("RELAY_PUBKEY_RATE_WINDOW_SECS", d.pubkey_rate_window_secs).max(1),
            max_p_tags: env_or("RELAY_MAX_P_TAGS", d.max_p_tags),
            trust_proxy: env_bool("RELAY_TRUST_PROXY"),
            auth_relay_urls: std::env::var("RELAY_AUTH_RELAY_URLS")
                .unwrap_or_default()
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect(),
            ws_ping_interval_secs: env_or("RELAY_WS_PING_SECS", d.ws_ping_interval_secs),
            ws_idle_timeout_secs: env_or("RELAY_WS_IDLE_TIMEOUT_SECS", d.ws_idle_timeout_secs),
            ws_send_timeout_secs: env_or("RELAY_WS_SEND_TIMEOUT_SECS", d.ws_send_timeout_secs),
            req_page_rows: env_or("RELAY_REQ_PAGE_ROWS", d.req_page_rows),
            req_buffer_bytes: env_or("RELAY_REQ_BUFFER_BYTES", d.req_buffer_bytes),
            shutdown_timeout_secs: env_or("RELAY_SHUTDOWN_TIMEOUT_SECS", d.shutdown_timeout_secs),
            broadcast_capacity: env_or("RELAY_BROADCAST_CAPACITY", d.broadcast_capacity).max(1),
            resync_cooldown_secs: env_or("RELAY_RESYNC_COOLDOWN_SECS", d.resync_cooldown_secs),
            db_max_connections: env_or("RELAY_DB_MAX_CONNECTIONS", d.db_max_connections),
            db_min_connections: env_or("RELAY_DB_MIN_CONNECTIONS", d.db_min_connections),
            db_statement_timeout_ms: env_or("RELAY_DB_STATEMENT_TIMEOUT_MS", d.db_statement_timeout_ms),
        }
    }

    /// Postgres pool knobs for `db::pool::create_pool_with`.
    pub fn pool_settings(&self) -> crate::db::pool::PoolSettings {
        crate::db::pool::PoolSettings {
            max_connections: self.db_max_connections,
            min_connections: self.db_min_connections,
            statement_timeout_ms: self.db_statement_timeout_ms,
            anon_statement_timeout_ms: env_or("RELAY_DB_ANON_STATEMENT_TIMEOUT_MS", 2_000),
        }
    }

    /// Does this pubkey hold the ingest role?
    pub fn is_ingest(&self, pubkey: &str) -> bool {
        self.ingest_pubkeys.iter().any(|p| p == pubkey)
    }

    /// The listed kinds whose listing changes nothing the relay carries: the
    /// ones only the relay signs. A client can never publish them, listed or
    /// not, and the list does not apply to what the relay writes itself.
    pub fn ineffective_blocked_kinds(&self) -> Vec<i32> {
        self.blocked_kinds.iter().copied().filter(|kind| is_relay_generated_kind(*kind)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(raw: &str) -> Vec<i32> {
        parse_blocked_kinds(raw).0.into_iter().collect()
    }

    #[test]
    fn blocked_kinds_default_and_empty_values_block_nothing() {
        assert!(Config::default().blocked_kinds.is_empty());
        for raw in ["", " ", ",", " , ,, "] {
            let (kinds, rejected) = parse_blocked_kinds(raw);
            assert!(kinds.is_empty(), "{raw:?}");
            assert!(rejected.is_empty(), "{raw:?}");
        }
    }

    #[test]
    fn blocked_kinds_tolerate_spaces_and_empty_items() {
        assert_eq!(kinds("20000"), vec![20000]);
        let (parsed, rejected) = parse_blocked_kinds(" 20000 ,\t20001,,4 , ");
        assert_eq!(parsed.into_iter().collect::<Vec<_>>(), vec![4, 20000, 20001]);
        assert!(rejected.is_empty(), "{rejected:?}");
    }

    #[test]
    fn blocked_kinds_list_a_duplicate_once() {
        assert_eq!(kinds("20000,1,20000, 1"), vec![1, 20000]);
    }

    #[test]
    fn blocked_kinds_ignore_and_report_what_is_not_a_kind() {
        let (parsed, rejected) = parse_blocked_kinds("20000, wraps, 20001x, 2 0, 20000.5, 99999999999, 7");
        assert_eq!(parsed.into_iter().collect::<Vec<_>>(), vec![7, 20000]);
        assert_eq!(rejected, vec!["wraps", "20001x", "2 0", "20000.5", "99999999999"]);
    }

    #[test]
    fn ineffective_blocked_kinds_are_the_listed_relay_generated_ones() {
        let listing = |raw: &str| Config { blocked_kinds: parse_blocked_kinds(raw).0, ..Config::default() };
        assert!(Config::default().ineffective_blocked_kinds().is_empty());
        assert!(listing("4, 9007, 20000, 38999, 39010").ineffective_blocked_kinds().is_empty());
        assert_eq!(
            listing("39002, 4, 39000, 20000, 39009, 38999, 39010").ineffective_blocked_kinds(),
            vec![39000, 39002, 39009]
        );
    }
}
