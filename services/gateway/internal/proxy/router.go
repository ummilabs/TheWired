package proxy

import (
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/thewired/gateway/internal/gatewayauth"
	"github.com/thewired/gateway/internal/metrics"
	"github.com/thewired/gateway/internal/requrl"
)

var sha256Pattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// Router maps API paths to backend services
type Router struct {
	target    *url.URL
	transport http.RoundTripper
	signer    *gatewayauth.Signer // nil = X-Gateway-Auth disabled
}

// NewRouter builds the /api router. `signer` (nil to disable) MACs the
// forwarded identity headers so the backend can verify they came from here.
// backendURL must satisfy ValidateBackendURL (main checks it first); an
// invalid one panics rather than 502-ing every request.
func NewRouter(backendURL string, signer *gatewayauth.Signer) *Router {
	return &Router{
		target:    mustParseBackend(backendURL),
		transport: metrics.InstrumentTransport(metrics.UpstreamAPI, newBackendTransport(DefaultResponseHeaderTimeout)),
		signer:    signer,
	}
}

// blossomHandler proxies Blossom endpoints to the backend unchanged.
type blossomHandler struct {
	target    *url.URL
	transport http.RoundTripper
	signer    *gatewayauth.Signer
}

// NewBlossomHandler returns a handler that proxies Blossom endpoints to the backend.
// The backend verifies kind-24242 tokens itself. /list/ and the blob catch-all
// run the optional NIP-98 middleware, so a verified pubkey can reach here too —
// it is signed over the unchanged path.
func NewBlossomHandler(backendURL string, signer *gatewayauth.Signer) http.Handler {
	return &blossomHandler{
		target:    mustParseBackend(backendURL),
		transport: metrics.InstrumentTransport(metrics.UpstreamBlossom, newBackendTransport(DefaultResponseHeaderTimeout)),
		signer:    signer,
	}
}

func (b *blossomHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := requrl.WirePath(r.URL)
	b.signer.Apply(r, path)
	newReverseProxy(b.target, b.transport, path).ServeHTTP(w, r)
}

// backendAPIPath is the path the backend receives for an /api request, both
// as written on the wire and decoded. It is cut from the path NIP-98 checked
// (requrl.WirePath), so an encoded "/" inside a segment survives the hop.
func backendAPIPath(u *url.URL) (wire, decoded string) {
	wire = requrl.StripFirstSegment(requrl.WirePath(u), "api")
	decoded, err := url.PathUnescape(wire)
	if err != nil {
		decoded = wire
	}
	return wire, decoded
}

// IsBlossomPath returns true if the path should be routed as a Blossom endpoint.
func IsBlossomPath(path string) bool {
	// /upload (PUT/HEAD)
	if path == "/upload" {
		return true
	}
	// /list/<pubkey>
	if strings.HasPrefix(path, "/list/") {
		return true
	}
	// /<sha256> or /<sha256>.<ext> (GET/DELETE)
	trimmed := strings.TrimPrefix(path, "/")
	// Strip file extension if present
	if idx := strings.LastIndex(trimmed, "."); idx > 0 {
		trimmed = trimmed[:idx]
	}
	return len(trimmed) == 64 && sha256Pattern.MatchString(trimmed)
}

// Handler returns an http.Handler that proxies requests to the backend
func (rt *Router) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		wirePath, backendPath := backendAPIPath(r.URL)

		// Internal-only backend paths are never forwarded, whatever the
		// backend happens to serve there (see IsInternalBackendPath). The
		// server wires InternalPathGuard in front of the whole /api chain;
		// this is the same check at the point of forwarding, so a router
		// mounted without that guard still refuses.
		if IsInternalBackendPath(backendPath) {
			metrics.InternalPathBlocked()
			http.NotFound(w, r)
			return
		}

		// Sign the identity headers over the path the backend will see.
		rt.signer.Apply(r, wirePath)

		newReverseProxy(rt.target, rt.transport, wirePath).ServeHTTP(w, r)
	})
}
