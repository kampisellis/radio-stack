package ntfy

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

var ErrThrottled = errors.New("ntfy report throttled")

// Report holds user-submitted track issue details.
type Report struct {
	Station          string
	Reason           string
	SuggestedStation string
	Note             string
	Artist           string
	Title            string
	Client           string
}

// Notifier delivers track reports to a dedicated ntfy topic (radio-reports)
// with strict CRLF/header-injection sanitization and global rate limiting
// (max 1 notification per MinInterval, default 5 minutes).
type Notifier struct {
	endpoint    string
	minInterval time.Duration
	client      *http.Client
	nowFn       func() time.Time

	mu       sync.Mutex
	lastSent time.Time
	hasSent  bool
}

// New creates a Notifier targeting endpoint (e.g. http://127.0.0.1:5055/radio-reports).
func New(endpoint string, minInterval time.Duration) *Notifier {
	if minInterval <= 0 {
		minInterval = 5 * time.Minute
	}
	return &Notifier{
		endpoint:    strings.TrimSpace(endpoint),
		minInterval: minInterval,
		client: &http.Client{
			Timeout: 5 * time.Second,
		},
		nowFn: time.Now,
	}
}

// SetNowFunc overrides the clock (for deterministic unit tests).
func (n *Notifier) SetNowFunc(fn func() time.Time) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.nowFn = fn
}

// StripCRLF removes all CR, LF, and ASCII control characters from user input.
func StripCRLF(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r == '\r' || r == '\n' {
			b.WriteByte(' ')
			continue
		}
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(b.String())
}

// Send sanitizes the report and publishes it to the ntfy topic if the global
// 1-per-5-minute throttle allows it.
func (n *Notifier) Send(ctx context.Context, rep Report) error {
	station := StripCRLF(rep.Station)
	reason := StripCRLF(rep.Reason)
	suggested := StripCRLF(rep.SuggestedStation)
	note := StripCRLF(rep.Note)
	artist := StripCRLF(rep.Artist)
	title := StripCRLF(rep.Title)
	clientIP := StripCRLF(rep.Client)

	if station == "" {
		station = "unknown"
	}
	if reason == "" {
		reason = "track issue"
	}

	n.mu.Lock()
	now := n.nowFn()
	if n.hasSent && now.Sub(n.lastSent) < n.minInterval {
		n.mu.Unlock()
		return ErrThrottled
	}
	// Reserve slot immediately so concurrent reports cannot bypass the 5-minute cap.
	prevSent := n.lastSent
	prevHasSent := n.hasSent
	n.lastSent = now
	n.hasSent = true
	n.mu.Unlock()

	if n.endpoint == "" {
		return nil
	}

	headerTitle := StripCRLF(fmt.Sprintf("Track report [%s]: %s", station, reason))
	if len(headerTitle) > 160 {
		headerTitle = headerTitle[:160]
	}

	bodyParts := []string{
		fmt.Sprintf("Station: %s", station),
		fmt.Sprintf("Reason: %s", reason),
	}
	if suggested != "" {
		bodyParts = append(bodyParts, fmt.Sprintf("Suggested station: %s", suggested))
	}
	if artist != "" || title != "" {
		bodyParts = append(bodyParts, fmt.Sprintf("Track: %s - %s", artist, title))
	}
	if note != "" {
		bodyParts = append(bodyParts, fmt.Sprintf("Note: %s", note))
	}
	if clientIP != "" {
		bodyParts = append(bodyParts, fmt.Sprintf("Reporter: %s", clientIP))
	}
	body := strings.Join(bodyParts, " | ")

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, n.endpoint, strings.NewReader(body))
	if err != nil {
		n.rollbackThrottle(prevSent, prevHasSent)
		return err
	}
	req.Header.Set("Title", headerTitle)
	req.Header.Set("Priority", "default")
	req.Header.Set("Tags", "radio,warning")
	req.Header.Set("Content-Type", "text/plain; charset=utf-8")

	resp, err := n.client.Do(req)
	if err != nil {
		n.rollbackThrottle(prevSent, prevHasSent)
		return fmt.Errorf("send ntfy report: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		n.rollbackThrottle(prevSent, prevHasSent)
		return fmt.Errorf("ntfy returned HTTP %d", resp.StatusCode)
	}
	return nil
}

func (n *Notifier) rollbackThrottle(prev time.Time, had bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.lastSent = prev
	n.hasSent = had
}
