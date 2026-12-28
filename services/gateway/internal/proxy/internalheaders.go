package proxy

import (
	"net/http"
	"net/textproto"
	"slices"
	"strings"

	"github.com/thewired/gateway/internal/gatewayauth"
)

// internalHeaders are set by the gateway after verification and trusted by the
// backend. They MUST be stripped from every inbound request so a client can't
// forge them. Extend this list when new internal headers are added.
var internalHeaders = []string{
	"X-Auth-Pubkey",
	// Set by the rate limiter for the guest report intake (ratelimit.ClientIPHeader).
	"X-Client-Ip",
	// The MAC over the two above, set by the proxy handlers right before forwarding.
	gatewayauth.Header,
}

// StripInternalHeaders removes internal/trusted headers from inbound requests
// before any routing. It wraps the whole mux so routes that bypass the NIP-98
// middleware (/upload, /list/, /hls/) can't be fed a forged X-Auth-Pubkey (#108).
// The NIP-98 middleware re-injects the verified value deeper in the chain.
func StripInternalHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, h := range internalHeaders {
			r.Header.Del(h)
		}
		unlistInternalHeaders(r.Header)
		next.ServeHTTP(w, r)
	})
}

// unlistInternalHeaders takes the internal headers off the client's Connection
// list, which names what a proxy must not pass on. The reverse proxy applies
// that list last, after the gateway has set its own headers.
func unlistInternalHeaders(header http.Header) {
	if len(header["Connection"]) == 0 {
		return
	}
	var kept []string
	for _, line := range header["Connection"] {
		for name := range strings.SplitSeq(line, ",") {
			name = textproto.TrimString(name)
			if name != "" && !slices.Contains(internalHeaders, http.CanonicalHeaderKey(name)) {
				kept = append(kept, name)
			}
		}
	}
	if len(kept) == 0 {
		header.Del("Connection")
		return
	}
	header.Set("Connection", strings.Join(kept, ", "))
}
