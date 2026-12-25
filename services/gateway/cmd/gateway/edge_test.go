package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	btcec "github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"

	"github.com/thewired/gateway/internal/config"
	"github.com/thewired/gateway/internal/gatewayauth"
)

// token returns a signed Authorization header of the given kind.
func token(t *testing.T, kind int, tags [][]string) (header, pubkey string) {
	t.Helper()
	priv, err := btcec.NewPrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	pubkey = hex.EncodeToString(schnorr.SerializePubKey(priv.PubKey()))
	now := time.Now().Unix()
	tagJSON := &strings.Builder{}
	enc := json.NewEncoder(tagJSON)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(tags); err != nil {
		t.Fatal(err)
	}
	rawTags := strings.TrimSpace(tagJSON.String())
	id := sha256.Sum256([]byte(fmt.Sprintf(`[0,"%s",%d,%d,%s,""]`, pubkey, now, kind, rawTags)))
	sig, err := schnorr.Sign(priv, id[:])
	if err != nil {
		t.Fatal(err)
	}
	event := fmt.Sprintf(`{"id":"%x","pubkey":"%s","created_at":%d,"kind":%d,"tags":%s,"content":"","sig":"%x"}`,
		id, pubkey, now, kind, rawTags, sig.Serialize())
	return "Nostr " + base64.StdEncoding.EncodeToString([]byte(event)), pubkey
}

func nip98(t *testing.T, method, url string) (header, pubkey string) {
	return token(t, 27235, [][]string{{"u", url}, {"method", method}})
}

// Raw request lines over a real socket, through the real mux and proxy: when
// the backend gets an identity, the path it got is the one that was signed, and
// the MAC on it verifies.
func TestServer_BackendPathIsTheSignedPath(t *testing.T) {
	signer := gatewayauth.NewSigner("test-secret")
	var gotTarget, gotPubkey string
	h, _ := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotTarget, gotPubkey = r.RequestURI, r.Header.Get("X-Auth-Pubkey")
		ts, mac, _ := strings.Cut(r.Header.Get(gatewayauth.Header), ".")
		path, _, _ := strings.Cut(r.RequestURI, "?")
		if gotPubkey != "" && !signer.Verify(ts, mac, gotPubkey, r.Method, path, "", time.Now()) {
			t.Errorf("MAC does not cover %s", path)
		}
	}), func(c *config.Config) { c.AuthFailPerMin = 1000 })
	gw := httptest.NewServer(h)
	defer gw.Close()

	cases := []struct {
		name, method, signed, sent string
		want                       string // what the backend sees; "" = never called
	}{
		{"plain", "GET", "/api/spaces?a=1&b=2", "/api/spaces?a=1&b=2", "/spaces?a=1&b=2"},
		{"encoded slash", "DELETE", "/api/music/track/pk/a%2Fb", "/api/music/track/pk/a%2Fb", "/music/track/pk/a%2Fb"},
		{"encoded slash beside an unescaped byte", "DELETE", "/api/music/track/pk/a%2Fb|c", "/api/music/track/pk/a%2Fb|c", "/music/track/pk/a%2Fb%7Cc"},
		{"escaped prefix keeps the encoded slash", "GET", "/api/music/a%2Fb", "/%61pi/music/a%2Fb", "/music/a%2Fb"},
		{"signed slash is forwarded", "GET", "/api/spaces/", "/api/spaces", "/spaces/"},
		{"unsigned slash is not", "GET", "/api/spaces", "/api/spaces/", "/spaces"},
		{"blob", "GET", "/" + sha, "/" + sha, "/" + sha},
		{"list", "GET", "/list/" + sha, "/list/" + sha, "/list/" + sha},
		{"encoded dots reach nobody", "GET", "/api/admin", "/api/x/%2e%2e/admin", ""},
		{"encoded dots signed as sent", "GET", "/api/x/%2e%2e/admin", "/api/x/%2e%2e/admin", ""},
		{"decoded slash", "DELETE", "/api/music/track/pk/a%2Fb", "/api/music/track/pk/a/b", ""},
		{"added query", "GET", "/api/spaces", "/api/spaces?all=1", ""},
		{"CONNECT skips the mux's path cleaning", "CONNECT", "/api/admin", "/api/x/../admin", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			gotTarget, gotPubkey = "", ""
			header, pubkey := nip98(t, c.method, gw.URL+c.signed)
			rawRequest(t, gw.Listener.Addr().String(), c.method, c.sent, header)
			if gotTarget != c.want {
				t.Fatalf("backend got %q, want %q", gotTarget, c.want)
			}
			if c.want != "" && gotPubkey != pubkey {
				t.Fatalf("identity = %q, want the signer", gotPubkey)
			}
		})
	}
}

func rawRequest(t *testing.T, addr, method, target, authorization string) {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fmt.Fprintf(conn, "%s %s HTTP/1.1\r\nHost: %s\r\nAuthorization: %s\r\nConnection: close\r\n\r\n", method, target, addr, authorization)
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
}

// Kind-24242 tokens are the backend's to judge; the gateway only has to let them
// by, without vouching for anybody. The fake backend here checks nothing.
func TestServer_BlossomTokensReachTheBackend(t *testing.T) {
	var gotAuth, gotPubkey string
	called := false
	h, _ := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called, gotAuth, gotPubkey = true, r.Header.Get("Authorization"), r.Header.Get("X-Auth-Pubkey")
		w.WriteHeader(http.StatusNoContent)
	}), nil)
	for _, c := range []struct{ method, path, action string }{
		{"DELETE", "/" + sha, "delete"},
		{"DELETE", "/" + sha + ".png", "delete"},
		{"GET", "/" + sha, "get"},
		{"HEAD", "/" + sha, "get"},
		{"GET", "/list/" + sha, "list"},
		{"PUT", "/upload", "upload"},
	} {
		called = false
		header, _ := token(t, 24242, [][]string{{"t", c.action}, {"x", sha}})
		req := httptest.NewRequest(c.method, "http://gateway"+c.path, nil)
		req.Header.Set("Authorization", header)
		req.Header.Set("X-Auth-Pubkey", sha)
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if !called || rr.Code != http.StatusNoContent {
			t.Errorf("%s %s: %d, backend called=%v", c.method, c.path, rr.Code, called)
			continue
		}
		if gotAuth != header || gotPubkey != "" {
			t.Errorf("%s %s: token intact=%v, identity=%q", c.method, c.path, gotAuth == header, gotPubkey)
		}
	}

	// Not on the API, and no other kind passes unverified.
	for _, c := range []struct {
		kind int
		path string
	}{{24242, "/api/spaces"}, {1, "/" + sha}, {1, "/list/" + sha}} {
		called = false
		header, _ := token(t, c.kind, [][]string{{"t", "delete"}})
		req := httptest.NewRequest("GET", "http://gateway"+c.path, nil)
		req.RemoteAddr = "203.0.113.30:1"
		req.Header.Set("Authorization", header)
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if called || rr.Code != http.StatusUnauthorized {
			t.Errorf("kind %d on %s: %d, backend called=%v", c.kind, c.path, rr.Code, called)
		}
	}
}

func TestServer_BlossomCORSExposesRefusalHeaders(t *testing.T) {
	h, _ := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Expose-Headers", "X-Backend")
		w.Header().Set("Retry-After", "30")
		w.Header().Set("X-Reason", "Upload rate exceeded")
		w.WriteHeader(http.StatusTooManyRequests)
	}), nil)
	for _, path := range []string{"/upload", "/list/" + sha, "/" + sha} {
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, httptest.NewRequest("GET", "http://gateway"+path, nil))
		if got := rr.Header().Values("Access-Control-Expose-Headers"); len(got) != 1 || got[0] != "Retry-After, X-Reason" {
			t.Errorf("%s: Access-Control-Expose-Headers = %q", path, got)
		}
		if rr.Header().Get("Retry-After") != "30" || rr.Header().Get("X-Reason") == "" {
			t.Errorf("%s: refusal headers lost", path)
		}
	}
}

func send(h http.Handler, method, path, ip, authorization string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "http://gateway"+path, nil)
	req.RemoteAddr = ip + ":1000"
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	return rr
}

// Past the ceiling nothing is verified: a valid signature gets 429 too, and
// the auth-fail guard is not what stops it.
func TestServer_IPCeilingRunsBeforeVerification(t *testing.T) {
	h, _ := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}), func(c *config.Config) {
		c.RateLimitIP = 4
		c.AuthFailPerMin = 1000
	})
	for i, path := range []string{"/api/spaces", "/" + sha, "/list/" + sha, "/api/spaces"} {
		if rr := send(h, "GET", path, "203.0.113.40", "Nostr !!!"); rr.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: %d", i, rr.Code)
		}
	}
	for _, path := range []string{"/api/spaces", "/" + sha, "/list/" + sha} {
		header, _ := nip98(t, "GET", "http://gateway"+path)
		rr := send(h, "GET", path, "203.0.113.40", header)
		if rr.Code != http.StatusTooManyRequests || !strings.Contains(rr.Body.String(), "IP_RATE_LIMITED") {
			t.Errorf("%s: %d %s", path, rr.Code, rr.Body)
		}
		if rr.Header().Get("Access-Control-Allow-Origin") == "" {
			t.Errorf("%s: a 429 without CORS headers is unreadable in a browser", path)
		}
	}
	// Plain downloads do not draw on it.
	if rr := send(h, "GET", "/"+sha, "203.0.113.40", ""); rr.Code != http.StatusOK {
		t.Errorf("anonymous blob read: %d", rr.Code)
	}
}

func TestServer_PublicRouteBudgets(t *testing.T) {
	h, _ := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}), func(c *config.Config) {
		c.RateLimitBlobRead = 3
		c.RateLimitBlossom = 2
	})
	codes := func(ip string, requests ...[2]string) (out []int) {
		for _, r := range requests {
			out = append(out, send(h, r[0], r[1], ip, "").Code)
		}
		return out
	}
	blob, segment := "/"+sha, "/hls/"+sha+"/seg-1.m4s"
	if got := codes("203.0.113.50", [2]string{"GET", blob}, [2]string{"GET", segment}, [2]string{"HEAD", blob}, [2]string{"GET", segment}, [2]string{"GET", blob}); fmt.Sprint(got) != "[200 200 200 429 429]" {
		t.Errorf("downloads: %v", got)
	}
	if got := codes("203.0.113.50", [2]string{"HEAD", "/upload"}, [2]string{"DELETE", blob}, [2]string{"PUT", "/upload"}, [2]string{"GET", "/list/" + sha}); fmt.Sprint(got) != "[200 200 429 429]" {
		t.Errorf("uploads, deletes and lists have their own budget: %v", got)
	}
	if got := codes("203.0.113.51", [2]string{"GET", blob}, [2]string{"PUT", "/upload"}); fmt.Sprint(got) != "[200 200]" {
		t.Errorf("another client: %v", got)
	}
	// A preflight is not a request for the resource.
	if rr := send(h, "OPTIONS", "/upload", "203.0.113.50", ""); rr.Code != http.StatusNoContent {
		t.Errorf("preflight: %d", rr.Code)
	}
}

// With the shipped defaults: an hour-long set of HLS segments and several pages
// full of images, all within one minute from one address.
func TestServer_DefaultsAllowHeavyPlayback(t *testing.T) {
	defaults := config.Load()
	if defaults.RateLimitBlobRead == 0 || defaults.RateLimitBlossom == 0 {
		t.Fatal("the public routes have no default limit")
	}
	h, _ := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}), func(c *config.Config) {
		c.RateLimitBlobRead = defaults.RateLimitBlobRead
	})
	for i := 0; i < 900; i++ { // 4 s segments
		if rr := send(h, "GET", "/hls/"+sha+"/seg-"+strconv.Itoa(i)+".m4s", "203.0.113.60", ""); rr.Code != http.StatusOK {
			t.Fatalf("segment %d: %d", i, rr.Code)
		}
	}
	for i := 0; i < 1500; i++ {
		if rr := send(h, "GET", "/"+sha+".jpg", "203.0.113.60", ""); rr.Code != http.StatusOK {
			t.Fatalf("image %d: %d", i, rr.Code)
		}
	}
}

// X-Forwarded-For counts only when the connection comes from a trusted proxy.
func TestServer_ForwardedForNeedsATrustedProxy(t *testing.T) {
	h, _ := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}), func(c *config.Config) {
		c.RateLimitBlobRead = 1
		c.TrustedProxies = []string{"172.18.0.0/16"}
	})
	get := func(remote, forwarded string) int {
		req := httptest.NewRequest("GET", "http://gateway/"+sha, nil)
		req.RemoteAddr = remote + ":1"
		req.Header.Set("X-Forwarded-For", forwarded)
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		return rr.Code
	}
	if a, b := get("203.0.113.70", "1.1.1.1"), get("203.0.113.70", "2.2.2.2"); a != 200 || b != 429 {
		t.Errorf("a direct client rotated its bucket with X-Forwarded-For: %d %d", a, b)
	}
	if a, b := get("172.18.0.2", "1.1.1.1"), get("172.18.0.2", "2.2.2.2"); a != 200 || b != 200 {
		t.Errorf("two clients behind the trusted proxy share a bucket: %d %d", a, b)
	}
}
