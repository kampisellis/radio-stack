package security

import (
	"crypto/subtle"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
)

// ClientIP extracts the client IP address from an HTTP request.
// It ONLY honors the X-Real-IP header (overwritten by Caddy) when the direct TCP
// peer is loopback (127.0.0.1 or ::1). It NEVER trusts X-Forwarded-For.
func ClientIP(r *http.Request) string {
	peer := stripHostPort(r.RemoteAddr)
	if peerAddr, err := netip.ParseAddr(peer); err == nil {
		peerAddr = peerAddr.Unmap()
		if peerAddr.IsLoopback() {
			if raw := strings.TrimSpace(r.Header.Get("X-Real-IP")); raw != "" {
				if realAddr, err := netip.ParseAddr(stripHostPort(raw)); err == nil {
					return realAddr.Unmap().String()
				}
			}
		}
		return peerAddr.String()
	}
	return peer
}

// NormalizeIPKey normalizes an IP address for rate limiting and banning:
//   - IPv4 (including IPv4-mapped IPv6 like ::ffff:1.2.3.4) -> canonical IPv4 string ("1.2.3.4")
//   - IPv6 -> /64 network prefix ("2001:db8:abcd:1234::/64")
//   - Already-normalized IPv6 CIDR (e.g. "2001:db8:abcd:1234::/64") -> canonical /64 prefix
func NormalizeIPKey(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}

	// Accept explicit prefix inputs (e.g., from admin unban/ban calls).
	if strings.Contains(s, "/") {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return "", false
		}
		addr := p.Addr().Unmap()
		if addr.Is4() {
			return addr.String(), true
		}
		p64, err := addr.Prefix(64)
		if err != nil {
			return "", false
		}
		return p64.Masked().String(), true
	}

	s = stripHostPort(s)
	addr, err := netip.ParseAddr(s)
	if err != nil {
		return "", false
	}
	addr = addr.Unmap()
	if addr.Is4() {
		return addr.String(), true
	}
	p64, err := addr.Prefix(64)
	if err != nil {
		return "", false
	}
	return p64.Masked().String(), true
}

func stripHostPort(raw string) string {
	raw = strings.TrimSpace(raw)
	if h, _, err := net.SplitHostPort(raw); err == nil {
		return h
	}
	return strings.TrimPrefix(strings.TrimSuffix(raw, "]"), "[")
}

// VerifyToken checks a bearer/header secret using constant-time comparison and
// strictly rejects empty expected or provided tokens (fail-closed).
func VerifyToken(expected, provided string) bool {
	if expected == "" || provided == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(expected), []byte(provided)) == 1
}

// ExtractToken retrieves a token from "Authorization: Bearer <token>" or falls
// back to altHeader if non-empty.
func ExtractToken(r *http.Request, altHeader string) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		if tok := strings.TrimSpace(auth[7:]); tok != "" {
			return tok
		}
	}
	if altHeader != "" {
		if tok := strings.TrimSpace(r.Header.Get(altHeader)); tok != "" {
			return tok
		}
	}
	return ""
}

// IsJSONContentType reports whether the request has Content-Type application/json.
func IsJSONContentType(r *http.Request) bool {
	ct := strings.TrimSpace(r.Header.Get("Content-Type"))
	if ct == "" {
		return false
	}
	mt, _, err := mime.ParseMediaType(ct)
	if err != nil {
		return false
	}
	return strings.EqualFold(mt, "application/json")
}

type tokenBucket struct {
	tokens   float64
	lastSeen time.Time
}

// RateLimiter enforces both a global token bucket and per-IP token buckets
// keyed by normalized IP (IPv4 or IPv6 /64).
type RateLimiter struct {
	mu           sync.Mutex
	perIPRate    float64 // tokens per second
	perIPBurst   float64
	globalRate   float64
	globalBurst  float64
	globalBucket tokenBucket
	perIP        map[string]*tokenBucket
	nowFn        func() time.Time
	lastSweep    time.Time
}

// NewRateLimiter creates a combined per-IP and global token-bucket limiter.
func NewRateLimiter(perIPRate float64, perIPBurst int, globalRate float64, globalBurst int) *RateLimiter {
	now := time.Now()
	return &RateLimiter{
		perIPRate:   perIPRate,
		perIPBurst:  float64(perIPBurst),
		globalRate:  globalRate,
		globalBurst: float64(globalBurst),
		globalBucket: tokenBucket{
			tokens:   float64(globalBurst),
			lastSeen: now,
		},
		perIP:     make(map[string]*tokenBucket),
		nowFn:     time.Now,
		lastSweep: now,
	}
}

// SetNowFunc overrides the clock (for deterministic unit tests).
func (rl *RateLimiter) SetNowFunc(fn func() time.Time) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	rl.nowFn = fn
	now := fn()
	rl.globalBucket.lastSeen = now
	rl.globalBucket.tokens = rl.globalBurst
	rl.lastSweep = now
}

// Allow checks whether an action from rawIP is permitted by both per-IP and global limits.
func (rl *RateLimiter) Allow(rawIP string) bool {
	ipKey, ok := NormalizeIPKey(rawIP)
	if !ok {
		ipKey = "unknown"
	}

	rl.mu.Lock()
	defer rl.mu.Unlock()

	now := rl.nowFn()
	if now.Sub(rl.lastSweep) >= 5*time.Minute {
		for k, b := range rl.perIP {
			if now.Sub(b.lastSeen) >= 15*time.Minute {
				delete(rl.perIP, k)
			}
		}
		rl.lastSweep = now
	}

	// Refill global bucket.
	refill(&rl.globalBucket, rl.globalRate, rl.globalBurst, now)
	if rl.globalBucket.tokens < 1.0 {
		return false
	}

	// Refill per-IP bucket.
	b, exists := rl.perIP[ipKey]
	if !exists {
		b = &tokenBucket{
			tokens:   rl.perIPBurst,
			lastSeen: now,
		}
		rl.perIP[ipKey] = b
	} else {
		refill(b, rl.perIPRate, rl.perIPBurst, now)
	}

	if b.tokens < 1.0 {
		return false
	}

	// Consume from both buckets atomically.
	rl.globalBucket.tokens -= 1.0
	b.tokens -= 1.0
	return true
}

func refill(b *tokenBucket, rate, burst float64, now time.Time) {
	elapsed := now.Sub(b.lastSeen).Seconds()
	if elapsed > 0 {
		b.tokens += elapsed * rate
		if b.tokens > burst {
			b.tokens = burst
		}
		b.lastSeen = now
	}
}
