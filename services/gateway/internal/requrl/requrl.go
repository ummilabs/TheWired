// Package requrl is the one place that decides what "the URL of this request"
// is. The NIP-98 check compares the signed `u` tag against it and the proxy
// forwards it, so a signature can never vouch for one URL while the backend is
// sent another.
//
// The two sides are normalized differently on purpose:
//
//   - The signed URL is normalized the way a browser does before it sends a
//     request: scheme and host case, default port, `.` and `..` segments (also
//     written %2e), percent-encoding.
//   - The request path is what the backend will receive. Only its spelling is
//     normalized (hex case, escapes of characters that never need one). Its
//     dot segments are kept, so a request that still carries some on the wire
//     matches no signature: the backend would be the one to interpret them.
//
// An encoded slash (%2F) is data inside a segment and never equals "/". The
// query string is compared byte for byte.
package requrl

import (
	"net/http"
	"net/url"
	"strings"
)

// Target is the URL of an incoming request, as the client addressed it.
type Target struct {
	Scheme string // "http" or "https"
	Host   string // as sent, port included
	Path   string // WirePath of the request
	Query  string // raw, with its leading "?"; "" when there is none
}

// FromRequest builds the Target of r. X-Forwarded-Proto is honoured because
// proxy.TrustedProxyMiddleware has already removed it unless a trusted proxy
// set it; a value other than http or https is ignored.
func FromRequest(r *http.Request) Target {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if proto := lowerASCII(r.Header.Get("X-Forwarded-Proto")); proto == "http" || proto == "https" {
		scheme = proto
	}
	t := Target{Scheme: scheme, Host: r.Host, Path: WirePath(r.URL)}
	if r.URL.Opaque != "" {
		// "GET http:foo": there is no path to vouch for.
		t.Path = ""
	}
	if r.URL.RawQuery != "" || r.URL.ForceQuery {
		t.Query = "?" + r.URL.RawQuery
	}
	return t
}

// String is for logs.
func (t Target) String() string { return t.Scheme + "://" + t.Host + t.Path + t.Query }

// Match reports whether the signed URL names this request, and the path to
// forward for it. That is t.Path, except when the two differ by one trailing
// slash: the backend may route those differently, so the signed spelling is the
// one that goes through.
func (t Target) Match(signed string) (forwardPath string, ok bool) {
	scheme, host, path, query, ok := splitSigned(signed)
	if !ok || t.Path == "" || t.Host == "" {
		return "", false
	}
	if scheme != t.Scheme || canonicalHost(host, scheme) != canonicalHost(t.Host, t.Scheme) || query != t.Query {
		return "", false
	}
	want := removeDotSegments(canonicalPath(path))
	got := canonicalPath(t.Path)
	switch {
	case want == got:
		return t.Path, true
	case want == got+"/" && !strings.HasSuffix(got, "/"):
		return t.Path + "/", true
	case want+"/" == got && !strings.HasSuffix(want, "/"):
		return strings.TrimSuffix(t.Path, "/"), true
	}
	return "", false
}

// WirePath is the path of u as it was sent, made valid by escaping the bytes
// that need it. url.EscapedPath is not enough: when a path holds one byte that
// should have been escaped it re-encodes the decoded path, which turns every
// %2F in it into a real "/".
func WirePath(u *url.URL) string {
	raw := u.RawPath
	if raw == "" {
		raw = u.EscapedPath()
	} else if decoded, err := url.PathUnescape(raw); err != nil || decoded != u.Path {
		// Path was changed after parsing: RawPath no longer describes it.
		raw = u.EscapedPath()
	}
	if raw == "" {
		return "/"
	}
	return mapPath(raw, escape, nil)
}

// SetPath makes u carry exactly wirePath, which must be a WirePath result.
func SetPath(u *url.URL, wirePath string) {
	decoded, err := url.PathUnescape(wirePath)
	if err != nil {
		decoded = wirePath
	}
	u.Path, u.RawPath, u.Opaque = decoded, wirePath, ""
}

// StripFirstSegment removes the leading segment of a wire path when it decodes
// to name, however it was escaped ("/api/x" and "/%61pi/x" both give "/x").
func StripFirstSegment(wirePath, name string) string {
	first, rest := strings.TrimPrefix(wirePath, "/"), ""
	if i := strings.IndexByte(first, '/'); i >= 0 {
		first, rest = first[:i], first[i:]
	}
	if decoded, err := url.PathUnescape(first); err != nil || decoded != name {
		return wirePath
	}
	if rest == "" {
		return "/"
	}
	return rest
}

// splitSigned takes a signed URL apart without url.Parse, which would lose the
// original escaping. A fragment, user info, a backslash in the authority or a
// control character never belongs in a request URL.
func splitSigned(s string) (scheme, host, path, query string, ok bool) {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f || s[i] == '#' {
			return "", "", "", "", false
		}
	}
	scheme, rest, found := strings.Cut(s, "://")
	scheme = lowerASCII(scheme)
	if !found || (scheme != "http" && scheme != "https") {
		return "", "", "", "", false
	}
	if i := strings.IndexByte(rest, '?'); i >= 0 {
		rest, query = rest[:i], rest[i:]
	}
	host, path = rest, "/"
	if i := strings.IndexByte(rest, '/'); i >= 0 {
		host, path = rest[:i], rest[i:]
	}
	if host == "" || strings.ContainsAny(host, `@\ `) || !validEscapes(path) {
		return "", "", "", "", false
	}
	return scheme, host, path, query, true
}

// canonicalHost lower-cases the host and drops the scheme's default port. Only
// ASCII letters are folded: Unicode folding maps look-alikes onto ASCII.
func canonicalHost(host, scheme string) string {
	host = lowerASCII(host)
	i := strings.LastIndexByte(host, ':')
	if i < 0 || i < strings.LastIndexByte(host, ']') {
		return host
	}
	port := host[i+1:]
	if port == "" || (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		return host[:i]
	}
	return host
}

// canonicalPath gives equivalent spellings of a path one form: unreserved
// characters unescaped, every other escape in upper-case hex, and bytes that
// must be escaped escaped (RFC 3986 §6.2.2).
func canonicalPath(p string) string {
	return mapPath(p, escape, func(b byte) string {
		if isUnreserved(b) {
			return string(rune(b))
		}
		return escape(b)
	})
}

// mapPath copies p, passing bytes a path may not hold through onInvalid and
// existing %XX escapes through onEscape (nil keeps them as written).
func mapPath(p string, onInvalid, onEscape func(byte) string) string {
	var b strings.Builder
	b.Grow(len(p))
	for i := 0; i < len(p); i++ {
		c := p[i]
		switch {
		case c == '%' && i+2 < len(p) && isHex(p[i+1]) && isHex(p[i+2]):
			if onEscape == nil {
				b.WriteString(p[i : i+3])
			} else {
				b.WriteString(onEscape(unhex(p[i+1])<<4 | unhex(p[i+2])))
			}
			i += 2
		case isUnreserved(c) || strings.IndexByte("/!$&'()*+,;=:@", c) >= 0:
			b.WriteByte(c)
		default:
			b.WriteString(onInvalid(c))
		}
	}
	return b.String()
}

// removeDotSegments resolves "." and ".." (RFC 3986 §5.2.4). p is canonical, so
// %2e is already ".". Empty segments are kept.
func removeDotSegments(p string) string {
	segments := strings.Split(strings.TrimPrefix(p, "/"), "/")
	out := make([]string, 0, len(segments))
	for i, s := range segments {
		last := i == len(segments)-1
		switch s {
		case ".", "..":
			if s == ".." && len(out) > 0 {
				out = out[:len(out)-1]
			}
			if last {
				out = append(out, "")
			}
		default:
			out = append(out, s)
		}
	}
	return "/" + strings.Join(out, "/")
}

func validEscapes(p string) bool {
	for i := 0; i < len(p); i++ {
		if p[i] == '%' {
			if i+2 >= len(p) || !isHex(p[i+1]) || !isHex(p[i+2]) {
				return false
			}
			i += 2
		}
	}
	return true
}

func escape(b byte) string {
	const hex = "0123456789ABCDEF"
	return string([]byte{'%', hex[b>>4], hex[b&15]})
}

func isUnreserved(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' ||
		c == '-' || c == '.' || c == '_' || c == '~'
}

func isHex(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}

func unhex(c byte) byte {
	switch {
	case c >= 'a':
		return c - 'a' + 10
	case c >= 'A':
		return c - 'A' + 10
	}
	return c - '0'
}

func lowerASCII(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + 'a' - 'A'
		}
	}
	return string(b)
}
