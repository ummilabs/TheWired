package auth

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thewired/gateway/internal/requrl"
)

// targetFor is the Target of a plain GET for rawURL.
func targetFor(rawURL string) requrl.Target {
	r := httptest.NewRequest("GET", rawURL, nil)
	if r.URL.Scheme == "https" {
		r.Header.Set("X-Forwarded-Proto", "https")
	}
	return requrl.FromRequest(r)
}

// The signature covers one URL and the next handler acts on that same URL.
func TestMiddleware_SignedURLSpellings(t *testing.T) {
	cases := []struct {
		name         string
		signed, sent string
		wantCode     int
		wantPath     string // escaped path seen by the next handler
	}{
		{"identical", "http://localhost:9080/api/spaces?a=1", "http://localhost:9080/api/spaces?a=1", 200, "/api/spaces"},
		{"scheme and host case", "HTTP://LocalHost:9080/api/spaces", "http://localhost:9080/api/spaces", 200, "/api/spaces"},
		{"default port signed", "http://api.example:80/api/spaces", "http://api.example/api/spaces", 200, "/api/spaces"},
		{"signed slash wins over the bare request", "http://h/api/spaces/", "http://h/api/spaces", 200, "/api/spaces/"},
		{"bare signature wins over the request's slash", "http://h/api/spaces", "http://h/api/spaces/", 200, "/api/spaces"},
		{"encoded slash is not a slash", "http://h/api/a%2Fb", "http://h/api/a/b", 401, ""},
		{"query order matters", "http://h/api/x?a=1&b=2", "http://h/api/x?b=2&a=1", 401, ""},
		{"encoded dot segments on the wire", "http://h/api/admin", "http://h/api/x/%2e%2e/admin", 401, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := ""
			h := NIP98Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				got = r.URL.EscapedPath()
			}))
			req := httptest.NewRequest("GET", c.sent, nil)
			req.Header.Set("Authorization", signedAuthHeader(t, "GET", c.signed))
			rr := httptest.NewRecorder()
			h.ServeHTTP(rr, req)
			if rr.Code != c.wantCode || got != c.wantPath {
				t.Fatalf("code %d path %q, want %d %q", rr.Code, got, c.wantCode, c.wantPath)
			}
		})
	}
}
