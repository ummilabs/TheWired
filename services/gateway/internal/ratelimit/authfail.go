package ratelimit

import (
	"net/http"
	"time"

	"github.com/thewired/gateway/internal/metrics"
)

// AuthFailGuard rate-limits FAILED authentication attempts per client IP, in
// process (no Redis). It guards the schnorr-verification CPU cost: an attacker
// recomputing a valid event id once per 60s window still reaches the (expensive)
// signature verify on every request, and those requests 401 inside the NIP-98
// middleware, before the per-pubkey limiter sees them (#111). This guard wraps
// OUTSIDE auth and counts 401s per client. IPLimit is the ceiling on all
// attempts, good or bad.
type AuthFailGuard struct {
	limit  int
	window *window
	clock  func() time.Time
}

func NewAuthFailGuard(limitPerMin int) *AuthFailGuard {
	return &AuthFailGuard{limit: limitPerMin, window: newWindow(), clock: time.Now}
}

// blocked reports whether `ip` has exceeded the failure budget in the window.
func (g *AuthFailGuard) blocked(ip string, now time.Time) (bool, time.Duration) {
	return g.window.full(ip, g.limit, now)
}

func (g *AuthFailGuard) recordFailure(ip string, now time.Time) {
	g.window.add(ip, now)
}

// Middleware enforces the guard. Only requests that CARRY an Authorization header
// are guarded (anon requests are limited downstream; valid-auth requests are
// limited by the pubkey bucket).
func (g *AuthFailGuard) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "" {
			next.ServeHTTP(w, r)
			return
		}
		ip := clientBucket(r)
		if blocked, wait := g.blocked(ip, g.clock()); blocked {
			metrics.RateLimitRejection(metrics.BucketAuthFail)
			setRetryAfter(w, wait)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusTooManyRequests)
			w.Write([]byte(`{"error":"too many failed auth attempts","code":"AUTH_RATE_LIMITED"}`))
			return
		}
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)
		if rec.status == http.StatusUnauthorized {
			// Read the clock again: a request may take minutes (a body sent
			// slowly), and the window takes a time that far back for a clock
			// that was set back and forgets everybody's count.
			g.recordFailure(ip, g.clock())
		}
	})
}

// statusRecorder captures the response status so the guard can detect 401s.
type statusRecorder struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (s *statusRecorder) WriteHeader(code int) {
	if !s.wroteHeader {
		s.status = code
		s.wroteHeader = true
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusRecorder) Write(b []byte) (int, error) {
	if !s.wroteHeader {
		s.status = http.StatusOK
		s.wroteHeader = true
	}
	return s.ResponseWriter.Write(b)
}

// Flush keeps streamed proxy responses (blobs, HLS) flushing through the guard.
func (s *statusRecorder) Flush() {
	if f, ok := s.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Unwrap lets http.ResponseController reach the underlying writer.
func (s *statusRecorder) Unwrap() http.ResponseWriter { return s.ResponseWriter }
