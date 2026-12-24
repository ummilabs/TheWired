package proxy

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
)

// PROBE #108 — a forged internal X-Auth-Pubkey must be stripped on every route
// before routing (including /upload, /list/, /hls/ which skip the NIP-98 middleware).
func TestStripInternalHeaders_RemovesForgedXAuthPubkey(t *testing.T) {
	var saw string
	var present bool
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		saw = r.Header.Get("X-Auth-Pubkey")
		_, present = r.Header["X-Auth-Pubkey"]
		w.WriteHeader(http.StatusOK)
	})

	handler := StripInternalHeaders(inner)
	req := httptest.NewRequest("HEAD", "http://localhost:9080/upload", nil)
	req.Header.Set("X-Auth-Pubkey", "deadbeef")
	handler.ServeHTTP(httptest.NewRecorder(), req)

	if present {
		t.Errorf("forged X-Auth-Pubkey reached the handler: %q", saw)
	}
}

// A value legitimately set downstream (after the strip, e.g. by the NIP-98
// middleware) is untouched.
func TestStripInternalHeaders_DoesNotBlockDownstreamInjection(t *testing.T) {
	var saw string
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Simulate the NIP-98 middleware injecting the verified pubkey.
		r.Header.Set("X-Auth-Pubkey", "verified")
		saw = r.Header.Get("X-Auth-Pubkey")
		w.WriteHeader(http.StatusOK)
	})
	handler := StripInternalHeaders(inner)
	req := httptest.NewRequest("GET", "http://localhost:9080/api/spaces", nil)
	handler.ServeHTTP(httptest.NewRecorder(), req)
	if saw != "verified" {
		t.Errorf("expected downstream-injected value to survive, got %q", saw)
	}
}

// The guest report intake's client IP is internal too: a client can't plant
// one to frame another IP (or dodge the per-IP report bucket's record).
func TestStripInternalHeaders_RemovesForgedClientIP(t *testing.T) {
	present := false
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, present = r.Header["X-Client-Ip"]
		w.WriteHeader(http.StatusOK)
	})
	req := httptest.NewRequest("POST", "http://localhost:9080/api/reports", nil)
	req.Header.Set("X-Client-Ip", "203.0.113.99")
	StripInternalHeaders(inner).ServeHTTP(httptest.NewRecorder(), req)
	if present {
		t.Error("forged X-Client-Ip reached the handler")
	}
}

// The gateway's own identity MAC is internal as well: a client that forges a
// pubkey must not be able to ship a MAC alongside it.
func TestStripInternalHeaders_RemovesForgedGatewayAuth(t *testing.T) {
	present := false
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, present = r.Header["X-Gateway-Auth"]
		w.WriteHeader(http.StatusOK)
	})
	req := httptest.NewRequest("GET", "http://localhost:9080/api/spaces", nil)
	req.Header.Set("X-Gateway-Auth", "1700000000.deadbeef")
	StripInternalHeaders(inner).ServeHTTP(httptest.NewRecorder(), req)
	if present {
		t.Error("forged X-Gateway-Auth reached the handler")
	}
}

// The Connection header lists what a proxy must not pass on. It may not name
// a header the gateway sets itself; everything else on the list stays.
func TestStripInternalHeaders_ConnectionCannotNameInternalHeaders(t *testing.T) {
	for _, c := range []struct {
		name string
		sent []string
		want []string
	}{
		{"only internal names", []string{"X-Auth-Pubkey, x-gateway-auth"}, nil},
		{"mixed with others", []string{"close,\tX-CLIENT-IP , X-Other"}, []string{"close, X-Other"}},
		{"spread over two lines", []string{"keep-alive", "x-auth-pubkey"}, []string{"keep-alive"}},
		{"none", []string{"close"}, []string{"close"}},
		{"absent", nil, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			var got []string
			inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { got = r.Header["Connection"] })
			req := httptest.NewRequest("GET", "http://localhost:9080/api/spaces", nil)
			for _, v := range c.sent {
				req.Header.Add("Connection", v)
			}
			StripInternalHeaders(inner).ServeHTTP(httptest.NewRecorder(), req)
			if !slices.Equal(got, c.want) {
				t.Errorf("Connection = %q, want %q", got, c.want)
			}
		})
	}
}
