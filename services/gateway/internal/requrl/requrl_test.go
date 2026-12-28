package requrl

import (
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func target(t *testing.T, scheme, host, requestURI string) Target {
	t.Helper()
	u, err := url.ParseRequestURI(requestURI)
	if err != nil {
		t.Fatalf("request URI %q: %v", requestURI, err)
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.URL, r.Host = u, host
	r.Header.Set("X-Forwarded-Proto", scheme)
	return FromRequest(r)
}

func TestMatch(t *testing.T) {
	cases := []struct {
		name    string
		signed  string
		scheme  string
		host    string
		uri     string
		forward string // "" = must not match
	}{
		// Same URL, other spelling.
		{"identical", "https://api.example/api/x?a=1", "https", "api.example", "/api/x?a=1", "/api/x"},
		{"scheme and host case", "HTTPS://API.Example/api/x", "https", "api.EXAMPLE", "/api/x", "/api/x"},
		{"default https port signed", "https://api.example:443/api/x", "https", "api.example", "/api/x", "/api/x"},
		{"default https port sent", "https://api.example/api/x", "https", "api.example:443", "/api/x", "/api/x"},
		{"empty port", "https://api.example:/api/x", "https", "api.example", "/api/x", "/api/x"},
		{"IPv6 host", "http://[2001:DB8::1]:80/api/x", "http", "[2001:db8::1]", "/api/x", "/api/x"},
		{"no path is the root", "https://api.example", "https", "api.example", "/", "/"},
		{"dot segments resolved by the client", "https://api.example/api/a/./b/../x", "https", "api.example", "/api/a/x", "/api/a/x"},
		{"encoded dot segments resolved by the client", "https://api.example/api/a/%2E%2e/x", "https", "api.example", "/api/x", "/api/x"},
		{"trailing dot-dot", "https://api.example/api/a/..", "https", "api.example", "/api/", "/api/"},
		{"hex case", "https://api.example/api/a%2fb", "https", "api.example", "/api/a%2Fb", "/api/a%2Fb"},
		{"needless escapes", "https://api.example/api/%61b%7E", "https", "api.example", "/api/ab~", "/api/ab~"},
		{"characters the browser escapes", "https://api.example/api/caf\u00e9 x", "https", "api.example", "/api/caf%C3%A9%20x", "/api/caf%C3%A9%20x"},
		{"trailing slash signed", "https://api.example/api/x/", "https", "api.example", "/api/x", "/api/x/"},
		{"trailing slash sent", "https://api.example/api/x", "https", "api.example", "/api/x/", "/api/x"},
		{"empty query", "https://api.example/api/x?", "https", "api.example", "/api/x?", "/api/x"},
		{"question mark in the query", "https://api.example/api/x?u=http://h/?y", "https", "api.example", "/api/x?u=http://h/?y", "/api/x"},

		// Another URL.
		{"scheme", "http://api.example/api/x", "https", "api.example", "/api/x", ""},
		{"port", "https://api.example:8443/api/x", "https", "api.example", "/api/x", ""},
		{"default port of the other scheme", "https://api.example:80/api/x", "https", "api.example", "/api/x", ""},
		{"host suffix", "https://api.example.evil.test/api/x", "https", "api.example", "/api/x", ""},
		{"user info hides the host", "https://api.example@evil.test/api/x", "https", "evil.test", "/api/x", ""},
		{"backslash ends the authority", `https://api.example\@evil.test/api/x`, "https", "evil.test", "/api/x", ""},
		{"Kelvin sign is not a k", "https://\u212Aey.example/api/x", "https", "key.example", "/api/x", ""},
		{"path case", "https://api.example/api/X", "https", "api.example", "/api/x", ""},
		{"encoded slash signed", "https://api.example/api/a%2Fb", "https", "api.example", "/api/a/b", ""},
		{"encoded slash sent", "https://api.example/api/a/b", "https", "api.example", "/api/a%2Fb", ""},
		{"encoded trailing slash", "https://api.example/api/x", "https", "api.example", "/api/x%2F", ""},
		{"double-encoded slash", "https://api.example/api/a%2Fb", "https", "api.example", "/api/a%252Fb", ""},
		{"double-encoded dots", "https://api.example/api/x", "https", "api.example", "/api/a/%252e%252e/x", ""},
		{"dot segments on the wire", "https://api.example/api/x", "https", "api.example", "/api/a/../x", ""},
		{"encoded dot segments on the wire", "https://api.example/api/a/%2e%2e/x", "https", "api.example", "/api/a/%2e%2e/x", ""},
		{"empty segment", "https://api.example/api/x", "https", "api.example", "/api//x", ""},
		{"two trailing slashes", "https://api.example/api/x", "https", "api.example", "/api/x//", ""},
		{"one slash against two", "https://api.example/api/x//", "https", "api.example", "/api/x/", ""},
		{"backslash is not a slash", `https://api.example/api\x`, "https", "api.example", "/api/x", ""},
		{"escaped reserved character", "https://api.example/api/a%3Bb", "https", "api.example", "/api/a;b", ""},
		{"NUL", "https://api.example/api/x%00", "https", "api.example", "/api/x", ""},
		{"broken escape", "https://api.example/api/%zz", "https", "api.example", "/api/%25zz", ""},
		{"fragment", "https://api.example/api/x#y", "https", "api.example", "/api/x", ""},
		{"control character", "https://api.example/api/\tx", "https", "api.example", "/api/x", ""},
		{"query missing from the signature", "https://api.example/api/x", "https", "api.example", "/api/x?admin=1", ""},
		{"empty query is not no query", "https://api.example/api/x", "https", "api.example", "/api/x?", ""},
		{"query escaping is kept", "https://api.example/api/x?a=%2f", "https", "api.example", "/api/x?a=%2F", ""},
		{"query moved into the path", "https://api.example/api/x%3Fa=1", "https", "api.example", "/api/x?a=1", ""},
		{"empty", "", "https", "api.example", "/api/x", ""},
		{"relative", "/api/x", "https", "api.example", "/api/x", ""},
		{"other scheme", "javascript://api.example/api/x", "https", "api.example", "/api/x", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, ok := target(t, c.scheme, c.host, c.uri).Match(c.signed)
			if ok != (c.forward != "") || got != c.forward {
				t.Fatalf("Match(%q) on %s = %q, %v; want %q", c.signed, c.uri, got, ok, c.forward)
			}
		})
	}
}

func TestFromRequest_ForwardedProto(t *testing.T) {
	for proto, want := range map[string]string{
		"https": "https", "HTTPS": "https", "http": "http", "": "http",
		"https, http": "http", "https://evil.test/api/x?": "http",
	} {
		r := httptest.NewRequest("GET", "http://h/api/x", nil)
		r.Header.Set("X-Forwarded-Proto", proto)
		if got := FromRequest(r).Scheme; got != want {
			t.Errorf("X-Forwarded-Proto %q: scheme %q, want %q", proto, got, want)
		}
	}
}

// One unescaped byte must not cost the rest of the path its encoding:
// url.EscapedPath gives /api/a/b%7Cc for the second case.
func TestWirePath(t *testing.T) {
	for in, want := range map[string]string{
		"/api/a%2Fb":   "/api/a%2Fb",
		"/api/a%2Fb|c": "/api/a%2Fb%7Cc",
		"/api/a%2fb":   "/api/a%2fb",
		"/":            "/",
	} {
		u, err := url.ParseRequestURI(in)
		if err != nil {
			t.Fatal(err)
		}
		if got := WirePath(u); got != want {
			t.Errorf("WirePath(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestStripFirstSegment(t *testing.T) {
	for in, want := range map[string]string{
		"/api/x":         "/x",
		"/%61pi/a%2Fb":   "/a%2Fb",
		"/api":           "/",
		"/api/":          "/",
		"/apix/y":        "/apix/y",
		"/api%2Fx":       "/api%2Fx",
		"/other/api/x":   "/other/api/x",
		"/api/api/x%20y": "/api/x%20y",
	} {
		if got := StripFirstSegment(in, "api"); got != want {
			t.Errorf("StripFirstSegment(%q) = %q, want %q", in, got, want)
		}
	}
}

// Whatever the two inputs are: a match means the forwarded path, written on a
// request line and parsed again, still names what was signed.
func FuzzMatch(f *testing.F) {
	for _, s := range []string{"/api/x", "/api/a%2Fb|c", "/api/%2e%2e/x", "/api/a/../x", "//x", "/x//", "/%61pi/x/", "/a?b?c", `/a\b`, "/%", "/\u00e9"} {
		f.Add(s, s)
		f.Add(s, "/api/x")
	}
	f.Fuzz(func(t *testing.T, signedPath, uri string) {
		u, err := url.ParseRequestURI(uri)
		if err != nil || u.Host != "" || u.Opaque != "" || !strings.HasPrefix(signedPath, "/") {
			return
		}
		r := httptest.NewRequest("GET", "/", nil)
		r.URL, r.Host = u, "h"
		forward, ok := FromRequest(r).Match("http://h" + signedPath)
		if !ok {
			return
		}
		out := *u
		SetPath(&out, forward)
		if got := out.EscapedPath(); got != forward {
			t.Fatalf("forward path %q goes out as %q", forward, got)
		}
		signedPathOnly, signedQuery, _ := strings.Cut(signedPath, "?")
		if want := removeDotSegments(canonicalPath(signedPathOnly)); canonicalPath(forward) != want {
			t.Fatalf("signed %q, forwarded %q", want, forward)
		}
		if signedQuery != out.RawQuery {
			t.Fatalf("signed query %q, forwarded %q", signedQuery, out.RawQuery)
		}
		for _, seg := range strings.Split(canonicalPath(forward), "/") {
			if seg == "." || seg == ".." {
				t.Fatalf("dot segment forwarded: %q", forward)
			}
		}
	})
}
