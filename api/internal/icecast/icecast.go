package icecast

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"radio-api/internal/config"
)

// MountStats represents a parsed Icecast source entry.
type MountStats struct {
	Mount     string
	Listeners int
	Title     string
}

// Snapshot holds aggregated listener counts across configured stations.
type Snapshot struct {
	ByStation map[string]int `json:"by_station"`
	Total     int            `json:"total"`
}

// Equal reports whether two snapshots have identical totals and per-station counts.
func (s Snapshot) Equal(other Snapshot) bool {
	if s.Total != other.Total || len(s.ByStation) != len(other.ByStation) {
		return false
	}
	for k, v := range s.ByStation {
		if other.ByStation[k] != v {
			return false
		}
	}
	return true
}

// Clone returns a deep copy of Snapshot.
func (s Snapshot) Clone() Snapshot {
	cp := make(map[string]int, len(s.ByStation))
	for k, v := range s.ByStation {
		cp[k] = v
	}
	return Snapshot{
		ByStation: cp,
		Total:     s.Total,
	}
}

type statusDoc struct {
	IceStats *iceStatsPayload `json:"icestats"`
}

type iceStatsPayload struct {
	Dummy  any             `json:"dummy,omitempty"`
	Source json.RawMessage `json:"source"`
}

type rawSource struct {
	Dummy     any         `json:"dummy,omitempty"`
	ListenURL string      `json:"listenurl"`
	Mount     string      `json:"mount"`
	Listeners flexInt     `json:"listeners"`
	Title     string      `json:"title"`
}

// flexInt accepts JSON integers, floats, or numeric strings (defensive against XSLT formatting).
type flexInt int

func (f *flexInt) UnmarshalJSON(b []byte) error {
	b = bytes.TrimSpace(b)
	if len(b) == 0 || bytes.Equal(b, []byte("null")) {
		*f = 0
		return nil
	}
	var n int
	if err := json.Unmarshal(b, &n); err == nil {
		if n < 0 {
			n = 0
		}
		*f = flexInt(n)
		return nil
	}
	var fl float64
	if err := json.Unmarshal(b, &fl); err == nil {
		if fl < 0 {
			fl = 0
		}
		*f = flexInt(int(fl))
		return nil
	}
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		n, err := strconv.Atoi(strings.TrimSpace(s))
		if err != nil || n < 0 {
			*f = 0
			return nil
		}
		*f = flexInt(n)
		return nil
	}
	*f = 0
	return nil
}

// ParseStatusJSON parses Icecast2 `status-json.xsl` output across all Icecast quirks:
//   - 0 mounts (missing "source" or null)
//   - 1 mount ("source" is a single JSON object)
//   - N mounts ("source" is a JSON array)
//   - "dummy": null objects or null items produced by Icecast2 XSLT
//
// It returns a map of mount path -> summed listener count.
func ParseStatusJSON(raw []byte) (map[string]int, error) {
	var doc statusDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parse icecast status-json: %w", err)
	}
	counts := make(map[string]int)
	if doc.IceStats == nil {
		return counts, nil
	}
	src := bytes.TrimSpace(doc.IceStats.Source)
	if len(src) == 0 || bytes.Equal(src, []byte("null")) {
		return counts, nil
	}

	addSource := func(rs rawSource) {
		mount := extractMount(rs.ListenURL, rs.Mount)
		if mount == "" {
			return
		}
		listeners := int(rs.Listeners)
		if listeners < 0 {
			listeners = 0
		}
		counts[mount] += listeners
	}

	switch src[0] {
	case '{':
		var single rawSource
		if err := json.Unmarshal(src, &single); err != nil {
			return nil, fmt.Errorf("parse single icecast source: %w", err)
		}
		addSource(single)
	case '[':
		var items []json.RawMessage
		if err := json.Unmarshal(src, &items); err != nil {
			return nil, fmt.Errorf("parse icecast source array: %w", err)
		}
		for _, item := range items {
			trimmed := bytes.TrimSpace(item)
			if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || trimmed[0] != '{' {
				continue
			}
			var rs rawSource
			if err := json.Unmarshal(trimmed, &rs); err != nil {
				continue
			}
			addSource(rs)
		}
	default:
		return nil, fmt.Errorf("unexpected icecast source json token: %q", string(src[:1]))
	}

	return counts, nil
}

// AggregateForStations maps mount listener counts onto configured stations and computes the total.
func AggregateForStations(mountCounts map[string]int, stations []config.Station) Snapshot {
	byStation := make(map[string]int, len(stations))
	total := 0
	for _, st := range stations {
		c := mountCounts[st.Mount]
		if c < 0 {
			c = 0
		}
		byStation[st.Slug] = c
		total += c
	}
	return Snapshot{
		ByStation: byStation,
		Total:     total,
	}
}

func extractMount(listenURL, mount string) string {
	if m := strings.TrimSpace(mount); m != "" {
		if !strings.HasPrefix(m, "/") {
			m = "/" + m
		}
		return m
	}
	lu := strings.TrimSpace(listenURL)
	if lu == "" {
		return ""
	}
	if u, err := url.Parse(lu); err == nil && u.Path != "" {
		return u.Path
	}
	if strings.HasPrefix(lu, "/") {
		return lu
	}
	return ""
}

// Poller periodically fetches Icecast status-json.xsl and stores the latest Snapshot.
type Poller struct {
	statusURL string
	stations  []config.Station
	client    *http.Client
	onChange  func(Snapshot)
	triggerCh chan struct{}

	mu       sync.RWMutex
	snapshot Snapshot
}

// NewPoller constructs an Icecast status poller.
func NewPoller(statusURL string, stations []config.Station, onChange func(Snapshot)) *Poller {
	initMap := make(map[string]int, len(stations))
	for _, st := range stations {
		initMap[st.Slug] = 0
	}
	return &Poller{
		statusURL: statusURL,
		stations:  stations,
		client: &http.Client{
			Timeout: 3 * time.Second,
		},
		onChange:  onChange,
		triggerCh: make(chan struct{}, 1),
		snapshot: Snapshot{
			ByStation: initMap,
			Total:     0,
		},
	}
}

// TriggerPoll requests an immediate out-of-band Icecast poll (non-blocking, coalesced).
func (p *Poller) TriggerPoll() {
	if p == nil || p.triggerCh == nil {
		return
	}
	select {
	case p.triggerCh <- struct{}{}:
	default:
	}
}

// Snapshot returns the current listener counts snapshot.
func (p *Poller) Snapshot() Snapshot {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.snapshot.Clone()
}

// SetOnChange replaces the callback invoked when listener counts change.
func (p *Poller) SetOnChange(fn func(Snapshot)) {
	p.mu.Lock()
	p.onChange = fn
	p.mu.Unlock()
}

// SetSnapshot manually updates listener counts (used by MOCK_MODE and tests).
func (p *Poller) SetSnapshot(snap Snapshot) {
	p.mu.Lock()
	changed := !p.snapshot.Equal(snap)
	p.snapshot = snap.Clone()
	cb := p.onChange
	p.mu.Unlock()
	if changed && cb != nil {
		cb(snap.Clone())
	}
}

// PollOnce fetches and parses status-json.xsl once.
func (p *Poller) PollOnce(ctx context.Context) error {
	if p.statusURL == "" {
		return nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.statusURL, nil)
	if err != nil {
		return err
	}
	resp, err := p.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("icecast status returned %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return err
	}
	mountCounts, err := ParseStatusJSON(body)
	if err != nil {
		return err
	}
	snap := AggregateForStations(mountCounts, p.stations)
	p.SetSnapshot(snap)
	return nil
}

// Run polls Icecast until ctx is canceled.
func (p *Poller) Run(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = 2 * time.Second
	}
	_ = p.PollOnce(ctx)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	var lastTrigger time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_ = p.PollOnce(ctx)
		case <-p.triggerCh:
			if time.Since(lastTrigger) < 250*time.Millisecond {
				timer := time.NewTimer(250 * time.Millisecond)
				select {
				case <-ctx.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
			}
			lastTrigger = time.Now()
			_ = p.PollOnce(ctx)
		}
	}
}
