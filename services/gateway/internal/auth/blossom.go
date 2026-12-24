package auth

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
)

// blossomAuthKind is the kind of a Blossom authorization event (BUD-11).
const blossomAuthKind = 24242

// BlossomOrNIP98 is for the Blossom routes that take either kind of token. A
// kind-24242 one is the backend's to judge: the request goes on with its
// Authorization header and no identity from here, so a route that does not
// check such tokens treats it as anonymous. Anything else is NIP-98.
func BlossomOrNIP98(opts Options, next http.Handler) http.Handler {
	nip98 := NIP98MiddlewareWithOptions(opts, next)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isBlossomToken(r.Header.Get("Authorization")) {
			nip98.ServeHTTP(w, r)
			return
		}
		r.Header.Del("X-Auth-Pubkey")
		next.ServeHTTP(w, r)
	})
}

// isBlossomToken only looks at the kind. It decides who verifies the token,
// never whether it is valid, so it accepts any base64 flavour.
func isBlossomToken(header string) bool {
	token, ok := strings.CutPrefix(header, "Nostr ")
	if !ok {
		return false
	}
	token = strings.TrimRight(strings.TrimSpace(token), "=")
	raw, err := base64.RawStdEncoding.DecodeString(token)
	if err != nil {
		if raw, err = base64.RawURLEncoding.DecodeString(token); err != nil {
			return false
		}
	}
	var event struct {
		Kind int `json:"kind"`
	}
	return json.Unmarshal(raw, &event) == nil && event.Kind == blossomAuthKind
}
