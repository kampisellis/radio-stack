package security

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestClientIPTrustsXRealIPOnlyFromLoopback(t *testing.T) {
	// Loopback peer -> trusts X-Real-IP, ignores X-Forwarded-For.
	r1 := httptest.NewRequest(http.MethodGet, "/", nil)
	r1.RemoteAddr = "127.0.0.1:54321"
	r1.Header.Set("X-Real-IP", "203.0.113.10")
	r1.Header.Set("X-Forwarded-For", "198.51.100.99")
	if got := ClientIP(r1); got != "203.0.113.10" {
		t.Fatalf("expected 203.0.113.10 from X-Real-IP, got %q", got)
	}

	// Loopback peer without X-Real-IP -> ignores X-Forwarded-For, returns peer IP.
	r2 := httptest.NewRequest(http.MethodGet, "/", nil)
	r2.RemoteAddr = "127.0.0.1:54321"
	r2.Header.Set("X-Forwarded-For", "198.51.100.99")
	if got := ClientIP(r2); got != "127.0.0.1" {
		t.Fatalf("must never trust X-Forwarded-For; expected 127.0.0.1, got %q", got)
	}

	// Non-loopback peer -> ignores spoofed X-Real-IP.
	r3 := httptest.NewRequest(http.MethodGet, "/", nil)
	r3.RemoteAddr = "198.51.100.42:12345"
	r3.Header.Set("X-Real-IP", "203.0.113.10")
	if got := ClientIP(r3); got != "198.51.100.42" {
		t.Fatalf("must ignore X-Real-IP from non-loopback peer; got %q", got)
	}

	// NetBird proxy peer directly hitting radio-api (non-loopback) must not have X-Real-IP trusted,
	// whereas Caddy on loopback forwarding the real client IPv4 or IPv6 (after trusting NetBird proxy)
	// yields the real client IP and normalizes IPv6 to /64.
	r4 := httptest.NewRequest(http.MethodGet, "/", nil)
	r4.RemoteAddr = "100.76.6.187:44321"
	r4.Header.Set("X-Real-IP", "129.152.26.140")
	if got := ClientIP(r4); got != "100.76.6.187" {
		t.Fatalf("must ignore X-Real-IP from non-loopback NetBird peer; got %q", got)
	}

	r5 := httptest.NewRequest(http.MethodGet, "/", nil)
	r5.RemoteAddr = "[::1]:54321"
	r5.Header.Set("X-Real-IP", "2a02:587:1234:5678:aaaa:bbbb:cccc:dddd")
	gotIP := ClientIP(r5)
	if gotIP != "2a02:587:1234:5678:aaaa:bbbb:cccc:dddd" {
		t.Fatalf("expected IPv6 client IP from loopback Caddy X-Real-IP, got %q", gotIP)
	}
	if key, ok := NormalizeIPKey(gotIP); !ok || key != "2a02:587:1234:5678::/64" {
		t.Fatalf("expected /64 key for IPv6 client, got (%q, %v)", key, ok)
	}
}

func TestNormalizeIPKey_IPv4AndIPv6Slash64(t *testing.T) {
	cases := []struct {
		in   string
		want string
		ok   bool
	}{
		{"203.0.113.5", "203.0.113.5", true},
		{"::ffff:203.0.113.5", "203.0.113.5", true},
		{"2001:db8:abcd:1234:1111:2222:3333:4444", "2001:db8:abcd:1234::/64", true},
		{"2001:db8:abcd:1234:ffff::1", "2001:db8:abcd:1234::/64", true},
		{"2001:db8:abcd:1234::/64", "2001:db8:abcd:1234::/64", true},
		{"not-an-ip", "", false},
		{"", "", false},
	}

	for _, tc := range cases {
		got, ok := NormalizeIPKey(tc.in)
		if ok != tc.ok || got != tc.want {
			t.Errorf("NormalizeIPKey(%q) = (%q, %v), want (%q, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

func TestVerifyTokenRejectsEmpty(t *testing.T) {
	if VerifyToken("", "") {
		t.Fatal("empty expected and empty provided must be rejected")
	}
	if VerifyToken("secret", "") {
		t.Fatal("empty provided token must be rejected")
	}
	if VerifyToken("", "secret") {
		t.Fatal("empty expected token must be rejected")
	}
	if VerifyToken("secret", "wrong") {
		t.Fatal("mismatched token must be rejected")
	}
	if !VerifyToken("secret-token-123", "secret-token-123") {
		t.Fatal("matching token must be accepted")
	}
}

func TestRateLimiterPerIPv6Slash64AndGlobal(t *testing.T) {
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	rl := NewRateLimiter(0.5, 2, 1.0, 3)
	rl.SetNowFunc(func() time.Time { return now })

	// Two distinct host addresses inside the same IPv6 /64 share one per-IP bucket (burst=2).
	if !rl.Allow("2001:db8:1:2::1") {
		t.Fatal("1st request from /64 should pass")
	}
	if !rl.Allow("2001:db8:1:2::2") {
		t.Fatal("2nd request from same /64 should pass")
	}
	if rl.Allow("2001:db8:1:2::3") {
		t.Fatal("3rd request from same /64 must be rate-limited")
	}

	// Distinct IPv4 still allowed until global burst (3) is exhausted.
	if !rl.Allow("198.51.100.1") {
		t.Fatal("distinct IP should consume 3rd global token")
	}
	if rl.Allow("198.51.100.2") {
		t.Fatal("4th request must hit global burst limit")
	}

	// Advance clock by 4 seconds -> buckets refill.
	now = now.Add(4 * time.Second)
	if !rl.Allow("2001:db8:1:2::99") {
		t.Fatal("request should succeed after refill")
	}
}
