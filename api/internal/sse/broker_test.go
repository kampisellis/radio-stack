package sse

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestBrokerNonBlockingBroadcastEvictsSlowClient(t *testing.T) {
	b := NewBroker(Options{
		MaxPerIP:     5,
		MaxGlobal:    10,
		ClientBuffer: 2,
		Keepalive:    10 * time.Second,
	})

	fast, err := b.Subscribe("198.51.100.1")
	if err != nil {
		t.Fatal(err)
	}
	slow, err := b.Subscribe("198.51.100.2")
	if err != nil {
		t.Fatal(err)
	}

	// Send 5 events while draining only fast; slow's buffer (cap 2) overflows and is evicted without blocking.
	for i := 0; i < 5; i++ {
		b.Broadcast("chat", map[string]int{"seq": i})
		select {
		case msg, ok := <-fast.Events():
			if !ok || !strings.Contains(string(msg), "event: chat") {
				t.Fatalf("fast client missed event %d: ok=%v msg=%q", i, ok, string(msg))
			}
		case <-time.After(time.Second):
			t.Fatalf("fast client timed out on event %d", i)
		}
	}

	// Slow client should have been evicted so only fast remains.
	if got := b.Count(); got != 1 {
		t.Fatalf("expected 1 client remaining after slow eviction, got %d", got)
	}

	// Drain slow's buffered items and verify its channel is closed.
	closed := false
	for i := 0; i < 4; i++ {
		if _, ok := <-slow.Events(); !ok {
			closed = true
			break
		}
	}
	if !closed {
		t.Fatal("expected evicted slow client channel to be closed")
	}

	b.Unsubscribe(fast)
	if got := b.Count(); got != 0 {
		t.Fatalf("expected 0 clients after unsubscribe, got %d", got)
	}
}

func TestBrokerConnectionLimits(t *testing.T) {
	b := NewBroker(Options{
		MaxPerIP:  2,
		MaxGlobal: 3,
	})

	c1, err := b.Subscribe("2001:db8:1:2::/64")
	if err != nil {
		t.Fatal(err)
	}
	c2, err := b.Subscribe("2001:db8:1:2::/64")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.Subscribe("2001:db8:1:2::/64"); err != ErrTooManyPerIP {
		t.Fatalf("expected ErrTooManyPerIP, got %v", err)
	}

	c3, err := b.Subscribe("198.51.100.9")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.Subscribe("198.51.100.10"); err != ErrTooManyGlobal {
		t.Fatalf("expected ErrTooManyGlobal, got %v", err)
	}

	b.Unsubscribe(c1)
	b.Unsubscribe(c2)
	b.Unsubscribe(c3)
}

func TestBrokerServeHTTPHeadersAndKeepalive(t *testing.T) {
	b := NewBroker(Options{
		MaxPerIP:  5,
		MaxGlobal: 10,
		Keepalive: 25 * time.Millisecond,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()

	req := httptest.NewRequest(http.MethodGet, "/api/events", nil).WithContext(ctx)
	rec := httptest.NewRecorder()

	b.ServeHTTP(rec, req, "127.0.0.1")

	if got := rec.Header().Get("X-Accel-Buffering"); got != "no" {
		t.Fatalf("expected X-Accel-Buffering: no, got %q", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-cache, no-transform" {
		t.Fatalf("expected Cache-Control: no-cache, no-transform, got %q", got)
	}
	body := rec.Body.String()
	if !strings.Contains(body, ": connected\n\n") {
		t.Fatalf("expected initial connected frame, got %q", body)
	}
	if !strings.Contains(body, ": keepalive\n\n") {
		t.Fatalf("expected keepalive frame, got %q", body)
	}
}
