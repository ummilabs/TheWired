package main

import (
	"net/http"

	"github.com/thewired/gateway/internal/auth"
	"github.com/thewired/gateway/internal/config"
	"github.com/thewired/gateway/internal/cors"
	"github.com/thewired/gateway/internal/gatewayauth"
	gmiddleware "github.com/thewired/gateway/internal/logging"
	"github.com/thewired/gateway/internal/metrics"
	"github.com/thewired/gateway/internal/proxy"
	"github.com/thewired/gateway/internal/ratelimit"
)

// buildHandler assembles the whole route tree. Kept apart from main so the
// wiring (which guard wraps which route) is testable against a fake backend.
func buildHandler(cfg *config.Config, limiter *ratelimit.Limiter, replay auth.ReplayGuard, signer *gatewayauth.Signer) http.Handler {
	router := proxy.NewRouter(cfg.BackendURL, signer)
	blossomProxy := proxy.NewBlossomHandler(cfg.BackendURL, signer)
	failOpen := cfg.RateLimitFailMode != "closed"

	// One per-IP guard on FAILED auth for every route that can 401 on an
	// Authorization header: the NIP-98 routes (/api, blob catch-all) and the
	// Blossom routes whose kind-24242 auth the backend verifies.
	authFail := ratelimit.NewAuthFailGuard(cfg.AuthFailPerMin)

	// Common outer layers: metrics -> trusted-proxy -> logging -> (route-specific
	// CORS). `route` is the route group the request is counted under; the
	// metrics themselves are served by a separate listener (main.go), never
	// by this handler tree.
	edge := func(route string, next http.Handler) http.Handler {
		return metrics.Instrument(route,
			proxy.TrustedProxyMiddleware(cfg.TrustedProxies, gmiddleware.LoggingMiddleware(next)))
	}

	mux := http.NewServeMux()

	// Health check (no auth required)
	mux.Handle("/health", metrics.Instrument(metrics.RouteHealth, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"status":"ok","service":"gateway"}`))
	})))

	// Per-client budgets, kept in process. ipLimit is the ceiling on work that
	// costs a signature verification, shared by every route; the other two are
	// for the public blob routes, which nothing else limits.
	ipLimit := ratelimit.NewIPLimit(metrics.BucketIP, cfg.RateLimitIP)
	blobReads := ratelimit.NewIPLimit(metrics.BucketBlobRead, cfg.RateLimitBlobRead)
	blossomOps := ratelimit.NewIPLimit(metrics.BucketBlossom, cfg.RateLimitBlossom)

	// Everything outside /api: edge -> CORS -> route budget -> per-IP ceiling
	// (requests with an Authorization header only) -> auth-fail guard.
	public := func(route string, budget *ratelimit.IPLimit, next http.Handler) http.Handler {
		return edge(route, cors.BlossomCORSMiddleware(
			budget.Middleware(ipLimit.WithAuthOnly(authFail.Middleware(next)))))
	}

	// PUT/HEAD /upload: the backend verifies the kind-24242 token.
	mux.Handle("/upload", public(metrics.RouteUpload, blossomOps, blossomProxy))

	// GET /list/<pubkey>: the backend's owner check needs a NIP-98 identity,
	// verified here. A kind-24242 token goes through untouched.
	mux.Handle("/list/", public(metrics.RouteList, blossomOps,
		auth.BlossomOrNIP98(auth.Options{Replay: replay, ReplayFailClosed: !failOpen}, blossomProxy)))

	// HLS adaptive audio streams (public, GET-only, no auth). Segments are
	// immutable and CDN-cached.
	mux.Handle("/hls/", public(metrics.RouteHLS, blobReads, blossomProxy))

	// API routes: edge -> internal-path guard -> CORS -> per-IP ceiling -> body
	// cap -> auth-fail guard -> auth -> rate limit -> proxy. The internal-path
	// guard 404s /api/metrics before anything else runs. The per-IP ceiling and
	// the auth-fail guard sit OUTSIDE NIP-98: the first bounds how many
	// signatures one client can make us verify, the second counts its 401s.
	apiHandler := edge(metrics.RouteAPI,
		proxy.InternalPathGuard(
			cors.CORSMiddleware(cfg.AllowedOrigins)(
				ipLimit.Middleware(
					proxy.BodyLimitMiddleware(cfg.MaxAPIBodyBytes,
						authFail.Middleware(
							auth.NIP98MiddlewareWithOptions(auth.Options{
								Replay:           replay,
								ReplayFailClosed: !failOpen,
								PayloadMode:      cfg.NIP98RequirePayload,
							},
								ratelimit.RateLimitMiddleware(limiter, failOpen,
									router.Handler(),
								),
							),
						),
					),
				),
			),
		),
	)
	mux.Handle("/api/", apiHandler)

	// Blossom blob retrieval/deletion catch-all: /<sha256>[.<ext>]
	// Registered as "/" so it catches paths not matched by /upload, /list/, /api/, /hls/, /health
	// Auth is optional: a NIP-98 identity lets the backend serve protected blobs,
	// a kind-24242 token goes through untouched (the backend checks it on DELETE).
	blob := auth.BlossomOrNIP98(auth.Options{},
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if proxy.IsBlossomPath(r.URL.Path) {
				blossomProxy.ServeHTTP(w, r)
				return
			}
			http.NotFound(w, r)
		}))
	readBlob := public(metrics.RouteBlob, blobReads, blob)
	changeBlob := public(metrics.RouteBlob, blossomOps, blob)
	defaultHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet || r.Method == http.MethodHead {
			readBlob.ServeHTTP(w, r)
			return
		}
		changeBlob.ServeHTTP(w, r)
	})
	mux.Handle("/", defaultHandler)

	// Strip forgeable internal headers on EVERY route before routing (#108).
	return proxy.StripInternalHeaders(mux)
}
