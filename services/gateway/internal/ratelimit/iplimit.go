package ratelimit

import (
	"net/http"
	"time"

	"github.com/thewired/gateway/internal/metrics"
)

// IPLimit is a per-client request budget kept in process: no store round trip,
// so it can sit in front of work it is meant to save (a schnorr verification)
// and on routes busy enough that asking Redis per request would be the cost.
// A nil *IPLimit limits nothing.
type IPLimit struct {
	window *window
	limit  int
	bucket string // metrics label
}

// NewIPLimit returns nil (no limit) when perMin <= 0.
func NewIPLimit(bucket string, perMin int) *IPLimit {
	if perMin <= 0 {
		return nil
	}
	return &IPLimit{window: newWindow(), limit: perMin, bucket: bucket}
}

// Middleware counts every request and answers 429 past the budget.
func (l *IPLimit) Middleware(next http.Handler) http.Handler {
	if l == nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		now := time.Now()
		if ok, wait := l.window.take(clientBucket(r), l.limit, now); !ok {
			metrics.RateLimitRejection(l.bucket)
			writeTooMany(w, AllowResult{ResetAt: now.Add(wait)}, "IP_RATE_LIMITED")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// WithAuthOnly counts only requests that carry an Authorization header, the
// ones that cost a signature verification.
func (l *IPLimit) WithAuthOnly(next http.Handler) http.Handler {
	limited := l.Middleware(next)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "" {
			next.ServeHTTP(w, r)
			return
		}
		limited.ServeHTTP(w, r)
	})
}
