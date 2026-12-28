package ratelimit

import (
	"net"
	"net/http"
	"net/netip"
	"strings"
)

// clientIP is the address of the client. X-Forwarded-For only reaches here from
// a trusted proxy (proxy.TrustedProxyMiddleware strips it otherwise); the
// RIGHTMOST entry of the last header line is the hop that proxy vouches for,
// everything before it is the client's own claim (#109). An entry that is not
// an address counts as the proxy's own: a made-up one must not open a bucket.
func clientIP(r *http.Request) string {
	if lines := r.Header.Values("X-Forwarded-For"); len(lines) > 0 {
		last := lines[len(lines)-1]
		if addr, ok := parseAddr(last[strings.LastIndexByte(last, ',')+1:]); ok {
			return addr.String()
		}
	}
	if addr, ok := parseAddr(r.RemoteAddr); ok {
		return addr.String()
	}
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

// clientBucket is the rate-limit key for the client. One IPv6 customer gets at
// least a /64, 2^64 addresses to rotate through, so v6 is counted by /64.
func clientBucket(r *http.Request) string {
	ip := clientIP(r)
	addr, err := netip.ParseAddr(ip)
	if err != nil || addr.Is4() {
		return ip
	}
	prefix, err := addr.Prefix(64)
	if err != nil {
		return ip
	}
	return prefix.String()
}

// parseAddr reads "ip", "ip:port" or "[ip]:port". An IPv4-mapped IPv6 address
// is its IPv4 one, and a zone is dropped.
func parseAddr(s string) (netip.Addr, bool) {
	s = strings.TrimSpace(s)
	addr, err := netip.ParseAddr(s)
	if err != nil {
		ap, err := netip.ParseAddrPort(s)
		if err != nil {
			return netip.Addr{}, false
		}
		addr = ap.Addr()
	}
	return addr.Unmap().WithZone(""), true
}
