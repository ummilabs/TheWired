package auth

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	btcec "github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
)

// signedEventSpelled builds a validly signed NIP-98 event whose pubkey, id or
// sig may be spelled in uppercase. The id is computed over the pubkey string
// as given and the signature is a real one, so the only thing wrong with an
// uppercase spelling is the spelling.
func signedEventSpelled(t *testing.T, method, url string, upperPubkey, upperID, upperSig bool) NostrEvent {
	t.Helper()
	priv, err := btcec.NewPrivateKey()
	if err != nil {
		t.Fatalf("keygen: %v", err)
	}
	pubkey := hex.EncodeToString(schnorr.SerializePubKey(priv.PubKey()))
	if upperPubkey {
		pubkey = strings.ToUpper(pubkey)
	}
	ev := NostrEvent{
		PubKey:    pubkey,
		CreatedAt: time.Now().Unix(),
		Kind:      27235,
		Tags:      [][]string{{"u", url}, {"method", method}},
	}
	serialized, err := serializeEvent(&ev)
	if err != nil {
		t.Fatalf("serialize: %v", err)
	}
	hash := sha256.Sum256(serialized)
	ev.ID = hex.EncodeToString(hash[:])
	sig, err := schnorr.Sign(priv, hash[:])
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	ev.Sig = hex.EncodeToString(sig.Serialize())
	if upperID {
		ev.ID = strings.ToUpper(ev.ID)
	}
	if upperSig {
		ev.Sig = strings.ToUpper(ev.Sig)
	}
	return ev
}

// A pubkey spelled in uppercase is the same key to secp256k1 but a different
// string to everything downstream of X-Auth-Pubkey. Only the lowercase
// spelling is accepted, for the id and the signature too.
func TestVerifyNIP98_RequiresLowercaseHex(t *testing.T) {
	const url = "http://gateway/api/spaces"
	cases := []struct {
		name                           string
		upperPubkey, upperID, upperSig bool
	}{
		{"uppercase pubkey", true, false, false},
		{"uppercase id", false, true, false},
		{"uppercase sig", false, false, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ev := signedEventSpelled(t, "GET", url, tc.upperPubkey, tc.upperID, tc.upperSig)
			if err := VerifyNIP98(&ev, targetFor(url), "GET"); err == nil {
				t.Fatalf("%s must be refused", tc.name)
			}
		})
	}

	lower := signedEventSpelled(t, "GET", url, false, false, false)
	if err := VerifyNIP98(&lower, targetFor(url), "GET"); err != nil {
		t.Fatalf("the lowercase spelling must verify: %v", err)
	}
}

// Through the middleware: an uppercase pubkey gets a 401 and never reaches
// the backend, so no X-Auth-Pubkey is set in any spelling.
func TestMiddleware_UppercasePubkey_Returns401(t *testing.T) {
	inner := &captureHandler{}
	handler := NIP98Middleware(inner)

	const url = "http://localhost:9080/api/spaces"
	ev := signedEventSpelled(t, "GET", url, true, false, false)
	j, _ := json.Marshal(ev)
	req := httptest.NewRequest("GET", url, nil)
	req.Header.Set("Authorization", "Nostr "+base64.StdEncoding.EncodeToString(j))
	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for an uppercase pubkey, got %d (%s)", rr.Code, rr.Body.String())
	}
	if inner.called {
		t.Error("the request must not reach the backend")
	}
}

func TestDecodeLowerHex(t *testing.T) {
	ok := strings.Repeat("0123456789abcdef", 4)
	if b, good := decodeLowerHex(ok, 32); !good || len(b) != 32 {
		t.Fatalf("64 lowercase hex characters must decode to 32 bytes")
	}
	for _, bad := range []string{
		strings.ToUpper(ok),      // uppercase
		ok[:63] + "F",            // one uppercase digit
		ok[:62],                  // short
		ok + "00",                // long
		strings.Repeat("zz", 32), // not hex
		" " + ok[1:],             // space
	} {
		if _, good := decodeLowerHex(bad, 32); good {
			t.Errorf("%q must not decode", bad)
		}
	}
}
