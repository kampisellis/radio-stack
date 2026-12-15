package party

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"radio-api/internal/config"
)

const (
	DefaultMaxPerIP         = 12
	DefaultMaxGlobal        = 15
	DefaultSessionTTL       = 15 * time.Second
	DefaultIdleTeardown     = 20 * time.Second
	DefaultJoinReadyTimeout = 3 * time.Second
	DefaultLongPollTimeout  = 750 * time.Millisecond
	DefaultSweepInterval    = 1 * time.Second
)

var (
	ErrUnknownStation   = errors.New("unknown station")
	ErrTooManyPerIP     = errors.New("per-IP party listener limit reached")
	ErrTooManyGlobal    = errors.New("global party listener limit reached")
	ErrInvalidSession   = errors.New("invalid or expired party session")
	ErrIngestNotReady   = errors.New("party audio stream unavailable")
	ErrSourceConfigured = errors.New("party stream source not configured")
)

// TimeSnapshot is returned by GET /api/party/time for NTP-style clock sync.
type TimeSnapshot struct {
	MonoMs  float64 `json:"mono_ms"`
	WallMs  int64   `json:"wall_ms"`
	EpochID string  `json:"epoch_id"`
}

// JoinResult is returned by POST /api/party/{station}/join.
type JoinResult struct {
	SID            string  `json:"sid"`
	Station        string  `json:"station"`
	EpochID        string  `json:"epoch_id"`
	SampleRate     int     `json:"sample_rate"`
	Channels       int     `json:"channels"`
	FrameMs        int     `json:"frame_ms"`
	SegMs          int     `json:"seg_ms"`
	TargetDelayMs  int     `json:"target_delay_ms"`
	HeadSeq        uint64  `json:"head_seq"`
	MonoMs         float64 `json:"mono_ms"`
	WallMs         int64   `json:"wall_ms"`
	PartyListeners int     `json:"party_listeners"`
}

// ListenerDelta describes the listener count adjustment for one station:
//   - PartyClients: active Party Mode sessions listening to this station
//   - InternalIcecastTap: 1 if an internal loopback Icecast tap is currently open, else 0
type ListenerDelta struct {
	PartyClients       int
	InternalIcecastTap int
}

// Options configures a Party Mode Hub.
type Options struct {
	Stations         []config.Station
	Source           StreamSource
	MockMode         bool
	MaxPerIP         int
	MaxGlobal        int
	SessionTTL       time.Duration
	IdleTeardown     time.Duration
	JoinReadyTimeout time.Duration
	LongPollTimeout  time.Duration
	SweepInterval    time.Duration
	RingCapacity     int
	AnchorOpts       AnchorOptions
	OnListenerChange func()
	Logger           *slog.Logger

	// Optional clock hooks for deterministic tests.
	NowFn func() time.Time
}

type session struct {
	sid      string
	ipKey    string
	station  string
	lastSeen time.Time
}

type stationPipeline struct {
	station    config.Station
	stationIdx int
	ring       *RingBuffer
	cancel     context.CancelFunc
	done       chan struct{}
	tapActive  bool
	idleSince  time.Time
}

// Hub coordinates on-demand Party Mode ingest pipelines, bounded ring buffers,
// monotonic server time, ephemeral IP-bound sessions, and auto-teardown.
type Hub struct {
	source           StreamSource
	mockMode         bool
	maxPerIP         int
	maxGlobal        int
	sessionTTL       time.Duration
	idleTeardown     time.Duration
	joinReadyTimeout time.Duration
	longPollTimeout  time.Duration
	sweepInterval    time.Duration
	ringCapacity     int
	anchorOpts       AnchorOptions
	onListenerChange func()
	logger           *slog.Logger

	bootTime time.Time
	nowFn    func() time.Time
	epochID  string

	stations   map[string]config.Station
	stationIdx map[string]int

	mu            sync.Mutex
	rootCtx       context.Context
	rootCancel    context.CancelFunc
	started       bool
	stopped       bool
	sessions      map[string]*session
	perIPCount    map[string]int
	perStationCnt map[string]int
	pipelines     map[string]*stationPipeline
	wg            sync.WaitGroup
}

// NewHub builds a Party Mode Hub (call Start(ctx) before serving requests, Stop() on shutdown).
func NewHub(opts Options) *Hub {
	if opts.MaxPerIP <= 0 {
		opts.MaxPerIP = DefaultMaxPerIP
	}
	if opts.MaxGlobal <= 0 {
		opts.MaxGlobal = DefaultMaxGlobal
	}
	if opts.SessionTTL <= 0 {
		opts.SessionTTL = DefaultSessionTTL
	}
	if opts.IdleTeardown <= 0 {
		opts.IdleTeardown = DefaultIdleTeardown
	}
	if opts.JoinReadyTimeout <= 0 {
		opts.JoinReadyTimeout = DefaultJoinReadyTimeout
	}
	if opts.LongPollTimeout <= 0 {
		opts.LongPollTimeout = DefaultLongPollTimeout
	}
	if opts.SweepInterval <= 0 {
		opts.SweepInterval = DefaultSweepInterval
	}
	if opts.RingCapacity <= 0 {
		opts.RingCapacity = RingBufferSize
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	nowFn := opts.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}

	stations := make(map[string]config.Station, len(opts.Stations))
	stationIdx := make(map[string]int, len(opts.Stations))
	for i, st := range opts.Stations {
		slug := strings.ToLower(strings.TrimSpace(st.Slug))
		st.Slug = slug
		stations[slug] = st
		stationIdx[slug] = i
	}

	return &Hub{
		source:           opts.Source,
		mockMode:         opts.MockMode,
		maxPerIP:         opts.MaxPerIP,
		maxGlobal:        opts.MaxGlobal,
		sessionTTL:       opts.SessionTTL,
		idleTeardown:     opts.IdleTeardown,
		joinReadyTimeout: opts.JoinReadyTimeout,
		longPollTimeout:  opts.LongPollTimeout,
		sweepInterval:    opts.SweepInterval,
		ringCapacity:     opts.RingCapacity,
		anchorOpts:       defaultAnchorOptions(opts.AnchorOpts),
		onListenerChange: opts.OnListenerChange,
		logger:           opts.Logger,
		bootTime:         nowFn(),
		nowFn:            nowFn,
		epochID:          randomHex(4),
		stations:         stations,
		stationIdx:       stationIdx,
		sessions:         make(map[string]*session),
		perIPCount:       make(map[string]int),
		perStationCnt:    make(map[string]int),
		pipelines:        make(map[string]*stationPipeline),
	}
}

// Start launches the background session-expiry and idle-teardown janitor loop.
func (h *Hub) Start(ctx context.Context) {
	h.mu.Lock()
	if h.started || h.stopped {
		h.mu.Unlock()
		return
	}
	h.rootCtx, h.rootCancel = context.WithCancel(ctx)
	h.started = true
	h.wg.Add(1)
	go h.janitorLoop(h.rootCtx)
	h.mu.Unlock()
}

// SetOnListenerChange sets or replaces the callback invoked whenever Party client
// counts or active internal Icecast tap states change.
func (h *Hub) SetOnListenerChange(fn func()) {
	h.mu.Lock()
	h.onListenerChange = fn
	h.mu.Unlock()
}

// Stop cancels all active ingest pipelines and waits for all goroutines to exit cleanly.
func (h *Hub) Stop() {
	h.mu.Lock()
	h.stopped = true
	cancel := h.rootCancel
	pipes := make([]*stationPipeline, 0, len(h.pipelines))
	for slug, p := range h.pipelines {
		pipes = append(pipes, p)
		delete(h.pipelines, slug)
	}
	h.sessions = make(map[string]*session)
	h.perIPCount = make(map[string]int)
	h.perStationCnt = make(map[string]int)
	h.started = false
	h.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	for _, p := range pipes {
		p.cancel()
		p.ring.Close(ErrRingClosed)
	}
	h.wg.Wait()
}

// EpochID returns the random identifier generated at Hub startup.
func (h *Hub) EpochID() string {
	return h.epochID
}

// MonoMs returns strictly monotonic milliseconds elapsed since Hub boot.
func (h *Hub) MonoMs() float64 {
	now := h.nowFn()
	// time.Sub uses the monotonic clock reading when available (standard time.Now).
	return float64(now.Sub(h.bootTime).Nanoseconds()) / 1e6
}

// TimeSnapshot returns the current monotonic ms, UTC wall ms, and server epoch_id.
func (h *Hub) TimeSnapshot() TimeSnapshot {
	now := h.nowFn()
	return TimeSnapshot{
		MonoMs:  float64(now.Sub(h.bootTime).Nanoseconds()) / 1e6,
		WallMs:  now.UTC().UnixMilli(),
		EpochID: h.epochID,
	}
}

// Join registers an ephemeral Party Mode session for ipKey on stationSlug, lazily
// starting the station's Opus ingest if idle and waiting (bounded) until segment 1
// is anchored and ready. If prevSID is provided and belongs to ipKey, it is replaced
// atomically before cap checks so station switching works even at capacity.
func (h *Hub) Join(ctx context.Context, stationSlug, ipKey, prevSID string) (JoinResult, error) {
	if h.source == nil {
		return JoinResult{}, ErrSourceConfigured
	}
	slug := strings.ToLower(strings.TrimSpace(stationSlug))
	st, exists := h.stations[slug]
	if !exists {
		return JoinResult{}, ErrUnknownStation
	}
	stIdx := h.stationIdx[slug]

	now := h.nowFn()
	var notify bool

	h.mu.Lock()
	if h.stopped {
		h.mu.Unlock()
		return JoinResult{}, ErrRingClosed
	}
	// Sweep stale sessions synchronously before enforcing caps so expired phones never block rejoins.
	if h.sweepExpiredLocked(now) {
		notify = true
	}

	// Atomically release previous session on station switch if it belongs to the same IP.
	if prevSID = strings.TrimSpace(prevSID); prevSID != "" {
		if prev, ok := h.sessions[prevSID]; ok && prev.ipKey == ipKey {
			h.removeSessionLocked(prev, now)
			notify = true
		}
	}

	if len(h.sessions) >= h.maxGlobal {
		h.mu.Unlock()
		if notify {
			h.fireListenerChange()
		}
		return JoinResult{}, ErrTooManyGlobal
	}
	if h.perIPCount[ipKey] >= h.maxPerIP {
		h.mu.Unlock()
		if notify {
			h.fireListenerChange()
		}
		return JoinResult{}, ErrTooManyPerIP
	}

	sid := randomHex(16)
	sess := &session{
		sid:      sid,
		ipKey:    ipKey,
		station:  slug,
		lastSeen: now,
	}
	h.sessions[sid] = sess
	h.perIPCount[ipKey]++
	h.perStationCnt[slug]++
	notify = true

	pipe := h.ensurePipelineLocked(st, stIdx)
	ring := pipe.ring
	h.mu.Unlock()

	if notify {
		h.fireListenerChange()
	}

	// Wait (bounded) until the first anchored valid segment is ready in the ring buffer.
	headSeq, err := ring.WaitReady(ctx, h.joinReadyTimeout)
	if err != nil {
		// Release the reserved session cleanly if ingest failed or timed out.
		h.Leave(sid, ipKey)
		return JoinResult{}, fmt.Errorf("%w: %v", ErrIngestNotReady, err)
	}

	// Refresh lastSeen after cold-start wait and read current party listener count.
	h.mu.Lock()
	if s, ok := h.sessions[sid]; ok {
		s.lastSeen = h.nowFn()
	}
	stationPartyCount := h.perStationCnt[slug]
	h.mu.Unlock()

	ts := h.TimeSnapshot()
	return JoinResult{
		SID:            sid,
		Station:        slug,
		EpochID:        ts.EpochID,
		SampleRate:     SampleRate,
		Channels:       Channels,
		FrameMs:        FrameMs,
		SegMs:          SegmentMs,
		TargetDelayMs:  TargetDelayMs,
		HeadSeq:        headSeq,
		MonoMs:         ts.MonoMs,
		WallMs:         ts.WallMs,
		PartyListeners: stationPartyCount,
	}, nil
}

// Leave immediately releases a Party Mode session belonging to ipKey.
func (h *Hub) Leave(sid, ipKey string) bool {
	sid = strings.TrimSpace(sid)
	if sid == "" {
		return false
	}
	now := h.nowFn()

	h.mu.Lock()
	sess, ok := h.sessions[sid]
	if !ok || sess.ipKey != ipKey {
		h.mu.Unlock()
		return false
	}
	h.removeSessionLocked(sess, now)
	h.mu.Unlock()

	h.fireListenerChange()
	return true
}

// TouchAndGetSegment validates sid + ipKey + stationSlug, refreshes lastSeen, and
// retrieves segment seq (performing a bounded short long-poll if seq == head_seq + 1).
func (h *Hub) TouchAndGetSegment(ctx context.Context, stationSlug, sid, ipKey string, seq uint64) (*Segment, SegStatus, uint64, error) {
	slug := strings.ToLower(strings.TrimSpace(stationSlug))
	sid = strings.TrimSpace(sid)
	if _, exists := h.stations[slug]; !exists {
		return nil, SegFuture, 0, ErrUnknownStation
	}
	if sid == "" {
		return nil, SegFuture, 0, ErrInvalidSession
	}

	now := h.nowFn()
	h.mu.Lock()
	if h.stopped {
		h.mu.Unlock()
		return nil, SegFuture, 0, ErrRingClosed
	}
	sess, ok := h.sessions[sid]
	if !ok || sess.ipKey != ipKey || sess.station != slug {
		h.mu.Unlock()
		return nil, SegFuture, 0, ErrInvalidSession
	}
	if now.Sub(sess.lastSeen) > h.sessionTTL {
		h.removeSessionLocked(sess, now)
		h.mu.Unlock()
		h.fireListenerChange()
		return nil, SegFuture, 0, ErrInvalidSession
	}
	sess.lastSeen = now

	pipe, ok := h.pipelines[slug]
	if !ok {
		st := h.stations[slug]
		pipe = h.ensurePipelineLocked(st, h.stationIdx[slug])
	}
	ring := pipe.ring
	h.mu.Unlock()

	seg, status, head, err := ring.WaitFor(ctx, seq, h.longPollTimeout)
	return seg, status, head, err
}

// ListenerAdjustments returns the current per-station Party client counts and
// active internal Icecast tap flags (0 or 1) for accurate listener reporting.
func (h *Hub) ListenerAdjustments() map[string]ListenerDelta {
	h.mu.Lock()
	defer h.mu.Unlock()

	out := make(map[string]ListenerDelta, len(h.stations))
	for slug := range h.stations {
		var d ListenerDelta
		d.PartyClients = h.perStationCnt[slug]
		if pipe, ok := h.pipelines[slug]; ok && pipe.tapActive {
			d.InternalIcecastTap = 1
		}
		if d.PartyClients > 0 || d.InternalIcecastTap > 0 {
			out[slug] = d
		}
	}
	return out
}

// ActivePipelineCount returns the number of currently running station ingest pipelines.
func (h *Hub) ActivePipelineCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.pipelines)
}

// ActiveSessionCount returns the total number of active Party Mode client sessions.
func (h *Hub) ActiveSessionCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.sessions)
}

// SweepOnce runs one synchronous expiry & idle-teardown pass (primarily for deterministic unit tests).
func (h *Hub) SweepOnce() {
	h.sweep()
}

func (h *Hub) ensurePipelineLocked(st config.Station, stIdx int) *stationPipeline {
	if p, ok := h.pipelines[st.Slug]; ok {
		p.idleSince = time.Time{}
		return p
	}

	parent := h.rootCtx
	if parent == nil {
		parent = context.Background()
	}
	pCtx, pCancel := context.WithCancel(parent)
	p := &stationPipeline{
		station:    st,
		stationIdx: stIdx,
		ring:       NewRingBuffer(h.ringCapacity),
		cancel:     pCancel,
		done:       make(chan struct{}),
	}
	h.pipelines[st.Slug] = p

	h.wg.Add(1)
	go h.runPipeline(pCtx, p)
	return p
}

func (h *Hub) runPipeline(ctx context.Context, p *stationPipeline) {
	defer h.wg.Done()
	defer close(p.done)

	var (
		seq          uint64
		totalSamples uint64
		backoff      = 500 * time.Millisecond
		firstAttempt = true
	)

	for {
		if ctx.Err() != nil {
			p.ring.Close(ctx.Err())
			h.setPipelineTap(p, false)
			return
		}

		rc, err := h.source.Open(ctx, p.station, p.stationIdx)
		if err != nil {
			if ctx.Err() != nil {
				p.ring.Close(ctx.Err())
				return
			}
			h.logger.Warn("party ingest open failed", "station", p.station.Slug, "err", err)
			if firstAttempt && p.ring.HeadSeq() == 0 {
				// Fail fast on cold-start open error so /join returns 503 promptly and
				// removes the broken pipeline cleanly.
				p.ring.Close(err)
				h.detachFailedPipeline(p)
				return
			}
			if !sleepContext(ctx, backoff) {
				p.ring.Close(ctx.Err())
				return
			}
			backoff = min(backoff*2, 5*time.Second)
			continue
		}

		firstAttempt = false
		backoff = 500 * time.Millisecond
		if h.source.UsesIcecastTap() {
			h.setPipelineTap(p, true)
		}

		discontinuity := seq > 0
		err = h.consumeOggOpusStream(ctx, p, rc, &seq, &totalSamples, discontinuity)
		_ = rc.Close()

		if h.source.UsesIcecastTap() {
			h.setPipelineTap(p, false)
		}

		if ctx.Err() != nil {
			p.ring.Close(ctx.Err())
			return
		}

		h.logger.Warn("party ingest stream ended; restarting", "station", p.station.Slug, "err", err)
		if p.ring.HeadSeq() == 0 {
			p.ring.Close(err)
			h.detachFailedPipeline(p)
			return
		}
		if !sleepContext(ctx, backoff) {
			p.ring.Close(ctx.Err())
			return
		}
		backoff = min(backoff*2, 5*time.Second)
	}
}

func (h *Hub) consumeOggOpusStream(
	ctx context.Context,
	p *stationPipeline,
	rc interface{ Read([]byte) (int, error) },
	seq *uint64,
	totalSamples *uint64,
	discontinuity bool,
) error {
	demux := NewOggOpusReader(rc)
	anchor := NewTimestampAnchor(h.anchorOpts)

	var (
		segPackets      = make([][]byte, 0, PacketsPerSegment)
		segSamples      uint64
		segStartSample  uint64
		needFirstMarker = discontinuity
	)

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		pkt, err := demux.NextPacket()
		if err != nil {
			return err
		}

		nowMonoMs := h.MonoMs()
		pktStartSample := *totalSamples
		*totalSamples += pkt.Samples

		// Drain initial Icecast burst until arrival stabilizes at ~1x real-time.
		if !anchor.Locked() {
			anchor.ObservePacket(*totalSamples, pkt.Samples, nowMonoMs)
			// Discard burst/pre-lock packets; publish cleanly starting from the first packet AFTER lock.
			continue
		}

		if len(segPackets) == 0 {
			segStartSample = pktStartSample
		}
		segPackets = append(segPackets, pkt.Data)
		segSamples += pkt.Samples

		if segSamples >= SegmentSamples || len(segPackets) >= PacketsPerSegment {
			*seq++
			captureMs := anchor.SegmentCaptureMs(segStartSample, segSamples, nowMonoMs)
			var flags uint16
			if needFirstMarker {
				flags |= FlagDiscontinuity
				needFirstMarker = false
			}
			if h.mockMode {
				flags |= FlagMockMode
			}

			seg := &Segment{
				Seq:           *seq,
				Flags:         flags,
				StartSample:   segStartSample,
				CaptureMonoMs: captureMs,
				Packets:       segPackets,
			}
			if err := p.ring.Push(seg); err != nil {
				return err
			}

			segPackets = make([][]byte, 0, PacketsPerSegment)
			segSamples = 0
		}
	}
}

func (h *Hub) setPipelineTap(p *stationPipeline, active bool) {
	h.mu.Lock()
	changed := p.tapActive != active
	p.tapActive = active
	h.mu.Unlock()
	if changed {
		h.fireListenerChange()
	}
}

func (h *Hub) detachFailedPipeline(p *stationPipeline) {
	h.mu.Lock()
	if cur, ok := h.pipelines[p.station.Slug]; ok && cur == p {
		delete(h.pipelines, p.station.Slug)
	}
	h.mu.Unlock()
}

func (h *Hub) removeSessionLocked(sess *session, now time.Time) {
	delete(h.sessions, sess.sid)
	if h.perIPCount[sess.ipKey] <= 1 {
		delete(h.perIPCount, sess.ipKey)
	} else {
		h.perIPCount[sess.ipKey]--
	}
	if h.perStationCnt[sess.station] <= 1 {
		delete(h.perStationCnt, sess.station)
		if pipe, ok := h.pipelines[sess.station]; ok && pipe.idleSince.IsZero() {
			pipe.idleSince = now
		}
	} else {
		h.perStationCnt[sess.station]--
	}
}

func (h *Hub) sweepExpiredLocked(now time.Time) bool {
	changed := false
	for _, sess := range h.sessions {
		if now.Sub(sess.lastSeen) > h.sessionTTL {
			h.removeSessionLocked(sess, now)
			changed = true
		}
	}
	return changed
}

func (h *Hub) sweep() {
	now := h.nowFn()
	var toStop []*stationPipeline

	h.mu.Lock()
	changed := h.sweepExpiredLocked(now)
	for slug, pipe := range h.pipelines {
		if h.perStationCnt[slug] > 0 {
			pipe.idleSince = time.Time{}
			continue
		}
		if pipe.idleSince.IsZero() {
			pipe.idleSince = now
			continue
		}
		if now.Sub(pipe.idleSince) >= h.idleTeardown {
			delete(h.pipelines, slug)
			toStop = append(toStop, pipe)
			if pipe.tapActive {
				pipe.tapActive = false
				changed = true
			}
		}
	}
	h.mu.Unlock()

	for _, pipe := range toStop {
		h.logger.Info("party ingest auto-teardown after idle grace", "station", pipe.station.Slug)
		pipe.cancel()
		pipe.ring.Close(ErrRingClosed)
	}
	if changed {
		h.fireListenerChange()
	}
}

func (h *Hub) janitorLoop(ctx context.Context) {
	defer h.wg.Done()
	ticker := time.NewTicker(h.sweepInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			h.sweep()
		}
	}
}

func (h *Hub) fireListenerChange() {
	h.mu.Lock()
	fn := h.onListenerChange
	h.mu.Unlock()
	if fn != nil {
		fn()
	}
}

func sleepContext(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func randomHex(numBytes int) string {
	b := make([]byte, numBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
