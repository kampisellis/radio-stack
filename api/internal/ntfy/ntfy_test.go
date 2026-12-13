package ntfy

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestNotifierStripsCRLFAndThrottles5Minutes(t *testing.T) {
	var gotPath, gotTitle, gotBody string
	hits := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		gotPath = r.URL.Path
		gotTitle = r.Header.Get("Title")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	notifier := New(srv.URL+"/radio-reports", 5*time.Minute)
	notifier.SetNowFunc(func() time.Time { return now })

	err := notifier.Send(context.Background(), Report{
		Station: "riot\r\nX-Injected: evil",
		Reason:  "bad audio\nPriority: urgent",
		Note:    "clipping\r\nat 01:20",
		Artist:  "Band\nA",
		Title:   "Song\rB",
		Client:  "203.0.113.1",
	})
	if err != nil {
		t.Fatalf("first report failed: %v", err)
	}
	if hits != 1 || gotPath != "/radio-reports" {
		t.Fatalf("expected 1 hit on /radio-reports, got hits=%d path=%q", hits, gotPath)
	}
	if strings.ContainsAny(gotTitle, "\r\n") || strings.ContainsAny(gotBody, "\r\n") {
		t.Fatalf("CR/LF leaked into ntfy payload: title=%q body=%q", gotTitle, gotBody)
	}

	// Second report within 5 minutes must be throttled.
	now = now.Add(4*time.Minute + 59*time.Second)
	if err := notifier.Send(context.Background(), Report{Station: "riot", Reason: "skip"}); err != ErrThrottled {
		t.Fatalf("expected ErrThrottled within 5 minutes, got %v", err)
	}
	if hits != 1 {
		t.Fatalf("expected throttled report not to hit ntfy, hits=%d", hits)
	}

	// After 5 full minutes, report succeeds again.
	now = now.Add(2 * time.Second)
	if err := notifier.Send(context.Background(), Report{Station: "riot", Reason: "skip"}); err != nil {
		t.Fatalf("expected report after 5 minutes to succeed, got %v", err)
	}
	if hits != 2 {
		t.Fatalf("expected 2 hits after cooldown, got %d", hits)
	}
}
