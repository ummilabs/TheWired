package ratelimit

import (
	"fmt"
	"log"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/thewired/gateway/internal/metrics"
)

// readOverrides classifies semantically-read POST endpoints as reads so they get
// the read budget, not the much smaller write budget (#122).
var readOverrides = map[string]bool{
	"POST /api/profiles/batch": true,
}

// mediaPrefixes are the play-time lookups that get the dedicated "media"
// bucket: HLS variant discovery and capability-token minting. Both are GETs the
// player fires once per track as a queue starts.
var mediaPrefixes = []string{
	"/api/music/variants/",
	"/api/music/access/",
}

// mediaPaths are exact-path media lookups: the viewer-grant mint for gated
// space media (docs/MEDIA_STORAGE.md §4), fetched once per session and again
// after a media load error.
var mediaPaths = map[string]bool{
	"/api/media-grant": true,
}

func isMediaPath(method, path string) bool {
	if method != http.MethodGet && method != http.MethodHead {
		return false
	}
	if mediaPaths[strings.TrimRight(path, "/")] {
		return true
	}
	for _, p := range mediaPrefixes {
		if strings.HasPrefix(path, p) {
			return true
		}
	}
	return false
}

// classify picks the rate-limit category for a (method, path). Search wins; then
// the media lookups; then the read overrides; then write methods; else read.
func classify(method, path string) string {
	if strings.Contains(path, "/search") {
		return "search"
	}
	if isMediaPath(method, path) {
		return "media"
	}
	if readOverrides[method+" "+path] {
		return "read"
	}
	if method == "POST" || method == "PUT" || method == "DELETE" {
		return "write"
	}
	return "read"
}

// ClientIPHeader carries the caller's IP to the backend for the guest report
// intake only (the backend stores a keyed hash of it to spot report floods).
// It is an internal header: proxy.StripInternalHeaders removes any inbound copy.
const ClientIPHeader = "X-Client-Ip"

// isReportIntake: the report endpoint guests can reach without a key. The
// backend serves it with and without a trailing slash, so both must count.
func isReportIntake(r *http.Request) bool {
	return r.Method == http.MethodPost && strings.TrimRight(r.URL.Path, "/") == "/api/reports"
}

func setRetryAfter(w http.ResponseWriter, wait time.Duration) {
	w.Header().Set("Retry-After", fmt.Sprintf("%d", max(int64(math.Ceil(wait.Seconds())), 1)))
}

func writeTooMany(w http.ResponseWriter, result AllowResult, code string) {
	setRetryAfter(w, time.Until(result.ResetAt))
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusTooManyRequests)
	w.Write([]byte(`{"error":"rate limit exceeded","code":"` + code + `"}`))
}

func writeUnavailable(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)
	w.Write([]byte(`{"error":"service temporarily unavailable","code":"SERVICE_UNAVAILABLE"}`))
}

// RateLimitMiddleware applies per-pubkey rate limiting (by client address for
// an anonymous caller). The per-IP ceiling over all callers is IPLimit, which
// runs before authentication. `failOpen` controls the behavior on a Redis error: true (default)
// lets the request through so a cache blip can't 503 the whole API; false
// returns 503 (#67).
func RateLimitMiddleware(limiter *Limiter, failOpen bool, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pubkey := r.Header.Get("X-Auth-Pubkey")
		anonymous := pubkey == ""
		if anonymous {
			pubkey = "anon:" + clientBucket(r)
		}

		category := classify(r.Method, r.URL.Path)

		result, err := limiter.Allow(r.Context(), pubkey, category)
		if err != nil {
			log.Printf("Rate limiter error (fail-open=%v): %v", failOpen, err)
			metrics.RateLimitStoreError(category, failOpen)
			if failOpen {
				next.ServeHTTP(w, r) // degraded: don't take the API down with Redis
				return
			}
			writeUnavailable(w)
			return
		}

		// Always expose rate limit info so clients can self-throttle
		w.Header().Set("X-RateLimit-Remaining", fmt.Sprintf("%d", result.Remaining))
		w.Header().Set("X-RateLimit-Reset", fmt.Sprintf("%d", result.ResetAt.Unix()))

		if !result.Allowed {
			metrics.RateLimitRejection(category)
			writeTooMany(w, result, "RATE_LIMITED")
			return
		}

		if isReportIntake(r) {
			report, err := limiter.AllowReport(r.Context(), pubkey, anonymous)
			if err != nil {
				log.Printf("Report rate limiter error (fail-open=%v): %v", failOpen, err)
				metrics.RateLimitStoreError(metrics.BucketReport, failOpen)
				if !failOpen {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusServiceUnavailable)
					w.Write([]byte(`{"error":"service temporarily unavailable","code":"SERVICE_UNAVAILABLE"}`))
					return
				}
			} else if !report.Allowed {
				metrics.RateLimitRejection(metrics.BucketReport)
				writeTooMany(w, report, "REPORT_RATE_LIMITED")
				return
			}
			if anonymous {
				r.Header.Set(ClientIPHeader, clientIP(r))
			}
		}

		next.ServeHTTP(w, r)
	})
}
