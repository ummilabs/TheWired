package ratelimit

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/thewired/gateway/internal/metrics"
)

func ipRequest(remoteAddr, pubkey string) *http.Request {
	req := httptest.NewRequest("GET", "http://localhost:9080/api/spaces", nil)
	req.RemoteAddr = remoteAddr
	if pubkey != "" {
		req.Header.Set("X-Auth-Pubkey", pubkey)
	}
	return req
}

func serve(h http.Handler, req *http.Request) *httptest.ResponseRecorder {
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	return rr
}

var ok200 = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })

// A fresh keypair per request used to multiply the budget: every pubkey got its
// own bucket. The per-IP ceiling counts them all against one.
func TestIPLimit_CountsAcrossPubkeysFromOneIP(t *testing.T) {
	h := NewIPLimit(metrics.BucketIP, 2).Middleware(ok200)
	for i, pk := range []string{"pk-one", "pk-two"} {
		if rr := serve(h, ipRequest("203.0.113.77:1", pk)); rr.Code != http.StatusOK {
			t.Fatalf("request %d: expected 200, got %d", i, rr.Code)
		}
	}
	rr := serve(h, ipRequest("203.0.113.77:2", "pk-three"))
	if rr.Code != http.StatusTooManyRequests {
		t.Fatalf("3rd pubkey from the same IP: expected 429, got %d", rr.Code)
	}
	var body struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &body); err != nil || body.Code != "IP_RATE_LIMITED" {
		t.Fatalf("code = %q (%v), want IP_RATE_LIMITED", body.Code, err)
	}
	if secs, err := strconv.Atoi(rr.Header().Get("Retry-After")); err != nil || secs < 1 || secs > 120 {
		t.Fatalf("Retry-After = %q", rr.Header().Get("Retry-After"))
	}
	if rr := serve(h, ipRequest("203.0.113.78:1", "pk-one")); rr.Code != http.StatusOK {
		t.Fatalf("another IP must have its own budget, got %d", rr.Code)
	}
}

func TestIPLimit_ZeroDisables(t *testing.T) {
	h := NewIPLimit(metrics.BucketIP, 0).Middleware(ok200)
	for i := 0; i < 5; i++ {
		if rr := serve(h, ipRequest("203.0.113.9:1", "")); rr.Code != http.StatusOK {
			t.Fatalf("request %d: limit disabled yet got %d", i, rr.Code)
		}
	}
}

func TestIPLimit_WithAuthOnly(t *testing.T) {
	h := NewIPLimit(metrics.BucketIP, 1).WithAuthOnly(ok200)
	for i := 0; i < 5; i++ {
		if rr := serve(h, ipRequest("203.0.113.10:1", "")); rr.Code != http.StatusOK {
			t.Fatalf("a request without Authorization was limited: %d", rr.Code)
		}
	}
	req := ipRequest("203.0.113.10:1", "")
	req.Header.Set("Authorization", "Nostr x")
	if first, second := serve(h, req).Code, serve(h, req).Code; first != 200 || second != 429 {
		t.Fatalf("with Authorization: %d then %d, want 200 then 429", first, second)
	}
}

// Rotating through a /64 is rotating through one bucket, for every per-IP check.
func TestIPLimit_IPv6CountsBySlash64(t *testing.T) {
	limited := NewIPLimit(metrics.BucketIP, 3).Middleware(ok200)
	guard := NewAuthFailGuard(3).Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	for name, h := range map[string]http.Handler{"limit": limited, "auth-fail": guard} {
		request := func(addr string) int {
			req := ipRequest(addr, "")
			req.Header.Set("Authorization", "Nostr x")
			return serve(h, req).Code
		}
		for i := 0; i < 3; i++ {
			if code := request(fmt.Sprintf("[2001:db8:1:2:%x::1]:1", i+1)); code == 429 {
				t.Fatalf("%s: request %d limited early", name, i)
			}
		}
		if code := request("[2001:db8:1:2:ffff:ffff:ffff:ffff]:1"); code != 429 {
			t.Errorf("%s: a new address in the same /64 got %d, want 429", name, code)
		}
		if code := request("[2001:db8:1:3::1]:1"); code == 429 {
			t.Errorf("%s: the next /64 shares the bucket", name)
		}
	}
}

func TestClientBucket(t *testing.T) {
	cases := []struct {
		name, remote string
		xff          []string
		want         string
	}{
		{"IPv4", "203.0.113.5:99", nil, "203.0.113.5"},
		{"IPv6", "[2001:db8::a:b:c:d]:99", nil, "2001:db8::/64"},
		{"IPv4-mapped is the IPv4 client", "[::ffff:203.0.113.5]:99", nil, "203.0.113.5"},
		{"zone dropped", "[fe80::1%eth0]:99", nil, "fe80::/64"},
		{"forwarded", "172.18.0.2:99", []string{"203.0.113.5"}, "203.0.113.5"},
		{"forwarded IPv6 with port", "172.18.0.2:99", []string{"[2001:db8::1]:443"}, "2001:db8::/64"},
		{"the client's own claim is ignored", "172.18.0.2:99", []string{"1.1.1.1, 203.0.113.5"}, "203.0.113.5"},
		{"also when it is a separate header line", "172.18.0.2:99", []string{"1.1.1.1", "203.0.113.5"}, "203.0.113.5"},
		{"not an address", "172.18.0.2:99", []string{"bucket-7"}, "172.18.0.2"},
		{"empty", "172.18.0.2:99", []string{""}, "172.18.0.2"},
	}
	for _, c := range cases {
		req := ipRequest(c.remote, "")
		for _, v := range c.xff {
			req.Header.Add("X-Forwarded-For", v)
		}
		if got := clientBucket(req); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

func TestWindow_SlidesAndReportsWhenToRetry(t *testing.T) {
	w := newWindow()
	start := time.Unix(60*1000, 0) // on a generation boundary
	for i := 0; i < 10; i++ {
		if ok, _ := w.take("k", 10, start.Add(30*time.Second)); !ok {
			t.Fatalf("event %d refused", i)
		}
	}
	ok, wait := w.take("k", 10, start.Add(30*time.Second))
	if ok {
		t.Fatal("11th event in the minute accepted")
	}
	// Ten more must not fit just because a new minute began.
	if ok, _ := w.take("k", 10, start.Add(61*time.Second)); ok {
		t.Fatal("the budget came back at the minute boundary")
	}
	if ok, _ := w.take("k", 10, start.Add(30*time.Second+wait)); !ok {
		t.Fatalf("still refused after the reported wait of %v", wait)
	}
	if full, _ := w.full("k", 1, start.Add(5*time.Minute)); full {
		t.Fatal("events outlived the window")
	}
}

// A refused event is not counted, so hammering does not extend the block.
func TestWindow_RefusedEventsAreFree(t *testing.T) {
	w := newWindow()
	now := time.Unix(60*1000, 0)
	w.take("k", 1, now)
	_, first := w.take("k", 1, now)
	for i := 0; i < 100; i++ {
		w.take("k", 1, now)
	}
	if _, again := w.take("k", 1, now); again != first {
		t.Fatalf("wait grew from %v to %v", first, again)
	}
}

// A flood of new addresses must not reset the count of the ones already known.
func TestWindow_FullTableKeepsKnownKeys(t *testing.T) {
	w := newWindow()
	w.maxKeys = 3
	now := time.Unix(60*1000, 0)
	w.add("attacker", now)
	for i := 0; i < 50; i++ {
		w.add(fmt.Sprintf("other-%d", i), now)
	}
	if full, _ := w.full("attacker", 1, now); !full {
		t.Fatal("known key was forgotten")
	}
	if len(w.cur) != 3 {
		t.Fatalf("table grew to %d", len(w.cur))
	}

	// Nor when the flood comes first in the next minute.
	next := now.Add(time.Minute)
	for i := 0; i < 50; i++ {
		w.add(fmt.Sprintf("later-%d", i), next)
	}
	accepted := 0
	for i := 0; i < 50; i++ {
		if ok, _ := w.take("attacker", 5, next); ok {
			accepted++
		}
	}
	if accepted > 5 {
		t.Fatalf("%d of 50 events accepted with a limit of 5", accepted)
	}
	if len(w.cur) > 6 {
		t.Fatalf("table grew to %d", len(w.cur))
	}
}

// Setting the clock back must not stop the counts from ever expiring.
func TestWindow_ClockSetBack(t *testing.T) {
	w := newWindow()
	now := time.Unix(60*100_000, 0)
	w.take("k", 1, now)
	if ok, _ := w.take("k", 1, now.Add(-time.Millisecond)); ok {
		t.Fatal("a caller that read the clock a moment earlier got a fresh window")
	}
	back := now.Add(-time.Hour)
	if ok, _ := w.take("k", 1, back); !ok {
		t.Fatal("still counting against the old clock")
	}
	if ok, _ := w.take("k", 1, back.Add(3*time.Minute)); !ok {
		t.Fatal("the window stopped moving")
	}
}
