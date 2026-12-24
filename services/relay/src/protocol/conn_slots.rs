//! How many sockets the relay holds, in total and per client address.
//!
//! A [`ConnSlot`] is one socket's place in both counts. It gives the places
//! back when it is dropped, however the connection ended.

use std::net::{IpAddr, Ipv6Addr};
use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::server::AppState;

/// The address a client is counted under. A network hands out IPv6 by the
/// /64, so one client can use any of 2^64 addresses: those count as one. An
/// IPv4 address written as IPv6 (`::ffff:a.b.c.d`) is that IPv4 address.
pub fn client_key(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(v6) => {
            let mut segments = v6.segments();
            segments[4..].fill(0);
            IpAddr::V6(Ipv6Addr::from(segments))
        }
        v4 => v4,
    }
}

/// Places beyond `RELAY_MAX_CONNECTIONS` that only the relay's own network can
/// take. A crowd that fills the relay from outside must not lock out the
/// backend, which reads every event through one such connection.
const INTERNAL_RESERVE: usize = 64;

/// Is this an address of the relay's own host or private network? Behind the
/// proxy every outside client has its public address here.
fn is_internal(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
        // fc00::/7: unique local addresses.
        IpAddr::V6(v6) => v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

pub struct ConnSlot {
    state: Arc<AppState>,
    ip_key: Option<IpAddr>,
}

impl ConnSlot {
    /// Take one of the relay's `RELAY_MAX_CONNECTIONS` places for the client at
    /// `ip`; `None` when they are all taken.
    pub fn reserve(state: &Arc<AppState>, ip: IpAddr) -> Option<Self> {
        let max = match state.config.max_connections {
            0 => 0,
            max if is_internal(ip) => max + INTERNAL_RESERVE,
            max => max,
        };
        let taken = state.active_connections.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
            (max == 0 || n < max).then_some(n + 1)
        });
        taken.ok().map(|_| Self { state: state.clone(), ip_key: None })
    }

    /// Take one of the `RELAY_MAX_CONNS_PER_IP` places of the client at `ip`.
    /// `false` when that client has them all.
    pub fn claim_address(&mut self, ip: IpAddr) -> bool {
        let max = self.state.config.max_conns_per_ip;
        if max == 0 || self.ip_key.is_some() {
            return true;
        }
        let key = client_key(ip);
        let mut conns = self.state.ip_conns.lock().unwrap_or_else(|e| e.into_inner());
        let n = conns.entry(key).or_insert(0);
        if *n >= max {
            return false;
        }
        *n += 1;
        drop(conns);
        self.ip_key = Some(key);
        true
    }
}

impl Drop for ConnSlot {
    fn drop(&mut self) {
        self.state.active_connections.fetch_sub(1, Ordering::Relaxed);
        if let Some(key) = self.ip_key {
            let mut conns = self.state.ip_conns.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(n) = conns.get_mut(&key) {
                *n = n.saturating_sub(1);
                if *n == 0 {
                    conns.remove(&key);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(s: &str) -> String {
        client_key(s.parse().unwrap()).to_string()
    }

    #[test]
    fn ipv6_clients_count_by_their_64() {
        assert_eq!(key("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::");
        assert_eq!(key("2001:db8:1:2:aaaa::1"), key("2001:db8:1:2:ffff:ffff:ffff:ffff"));
        assert_ne!(key("2001:db8:1:2::1"), key("2001:db8:1:3::1"));
    }

    #[test]
    fn only_the_own_network_is_internal() {
        for ip in ["127.0.0.1", "::1", "10.1.2.3", "172.18.0.5", "192.168.1.9", "fd00::1", "::ffff:172.18.0.5"] {
            assert!(is_internal(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["203.0.113.7", "172.32.0.1", "2001:db8::1", "fe80::1", "::ffff:8.8.8.8"] {
            assert!(!is_internal(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn ipv4_clients_count_by_their_address() {
        assert_eq!(key("203.0.113.7"), "203.0.113.7");
        assert_ne!(key("203.0.113.7"), key("203.0.113.8"));
        assert_eq!(key("::ffff:203.0.113.7"), "203.0.113.7");
    }
}
