package party

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"radio-api/internal/config"
)

func TestWireFormat32ByteHeaderRoundTripAndValidation(t *testing.T) {
	orig := &Segment{
		Seq:           4812,
		Flags:         FlagDiscontinuity | FlagMockMode,
		StartSample:   48000 * 120,
		CaptureMonoMs: 18492034.625,
		Packets: [][]byte{
			{0xFC, 0x01, 0x02, 0x03},
			{0xFC, 0xAA, 0xBB},
			{0xFC, 0x99},
		},
	}

	raw, err := EncodeSegmentWire(orig)
	if err != nil {
		t.Fatalf("EncodeSegmentWire failed: %v", err)
	}

	wantLen := 32 + (2 + 4) + (2 + 3) + (2 + 2)
	if len(raw) != wantLen {
		t.Fatalf("expected encoded wire length %d, got %d", wantLen, len(raw))
	}

	// Verify exact byte offsets 0..31 (Little-Endian 32-byte header).
	if string(raw[0:4]) != "MGP1" {
		t.Fatalf("offset 0..3 magic mismatch: %q", string(raw[0:4]))
	}
	if got := binary.LittleEndian.Uint16(raw[4:6]); got != orig.Flags {
		t.Fatalf("offset 4..5 flags mismatch: got %d want %d", got, orig.Flags)
	}
	if got := binary.LittleEndian.Uint16(raw[6:8]); got != 3 {
		t.Fatalf("offset 6..7 packet count mismatch: got %d want 3", got)
	}
	if got := binary.LittleEndian.Uint64(raw[8:16]); got != orig.Seq {
		t.Fatalf("offset 8..15 seq mismatch: got %d want %d", got, orig.Seq)
	}
	if got := binary.LittleEndian.Uint64(raw[16:24]); got != orig.StartSample {
		t.Fatalf("offset 16..23 startSample mismatch: got %d want %d", got, orig.StartSample)
	}
	if got := math.Float64frombits(binary.LittleEndian.Uint64(raw[24:32])); got != orig.CaptureMonoMs {
		t.Fatalf("offset 24..31 captureMonoMs mismatch: got %v want %v", got, orig.CaptureMonoMs)
	}

	decoded, err := DecodeSegmentWire(raw)
	if err != nil {
		t.Fatalf("DecodeSegmentWire failed: %v", err)
	}
	if decoded.Seq != orig.Seq ||
		decoded.Flags != orig.Flags ||
		decoded.StartSample != orig.StartSample ||
		decoded.CaptureMonoMs != orig.CaptureMonoMs ||
		len(decoded.Packets) != len(orig.Packets) {
		t.Fatalf("decoded header mismatch: got %+v want %+v", decoded, orig)
	}
	for i := range orig.Packets {
		if !bytes.Equal(decoded.Packets[i], orig.Packets[i]) {
			t.Fatalf("packet %d mismatch: got %x want %x", i, decoded.Packets[i], orig.Packets[i])
		}
	}

	// Error cases: too short, bad magic, truncated payload, trailing junk.
	if _, err := DecodeSegmentWire(raw[:31]); !errors.Is(err, ErrWireTooShort) {
		t.Fatalf("expected ErrWireTooShort, got %v", err)
	}
	badMagic := append([]byte(nil), raw...)
	badMagic[0] = 'X'
	if _, err := DecodeSegmentWire(badMagic); !errors.Is(err, ErrWireBadMagic) {
		t.Fatalf("expected ErrWireBadMagic, got %v", err)
	}
	if _, err := DecodeSegmentWire(raw[:len(raw)-1]); !errors.Is(err, ErrWireCorrupt) {
		t.Fatalf("expected ErrWireCorrupt on truncation, got %v", err)
	}
	if _, err := DecodeSegmentWire(append(append([]byte(nil), raw...), 0x00)); !errors.Is(err, ErrWireCorrupt) {
		t.Fatalf("expected ErrWireCorrupt on trailing bytes, got %v", err)
	}
}

func TestOpusPacketSamplesFromTOC(t *testing.T) {
	cases := []struct {
		name string
		pkt  []byte
		want uint64
	}{
		{"CELT FB 20ms code 0", []byte{(31 << 3) | 0x04 | 0x00, 0x01}, 960},
		{"CELT FB 10ms code 0", []byte{(30 << 3) | 0x04 | 0x00, 0x01}, 480},
		{"CELT FB 2.5ms code 0", []byte{(28 << 3) | 0x00}, 120},
		{"CELT FB 20ms code 1 (2 frames)", []byte{(31 << 3) | 0x01, 0x01}, 1920},
		{"SILK WB 60ms code 0", []byte{(11 << 3) | 0x00}, 2880},
		{"Hybrid FB 20ms code 3 (3 frames)", []byte{(15 << 3) | 0x03, 0x03, 0x00}, 2880},
	}
	for _, tc := range cases {
		got, err := OpusPacketSamples(tc.pkt)
		if err != nil || got != tc.want {
			t.Errorf("%s: OpusPacketSamples = (%d, %v), want (%d, nil)", tc.name, got, err, tc.want)
		}
	}
	if _, err := OpusPacketSamples(nil); err == nil {
		t.Fatal("expected error for empty packet")
	}
	if _, err := OpusPacketSamples([]byte{0x03}); err == nil {
		t.Fatal("expected error for truncated code 3 packet")
	}
}

func TestLoopbackIcecastBaseURLValidation(t *testing.T) {
	good := []struct {
		in   string
		want string
	}{
		{"http://127.0.0.1:8005/status-json.xsl", "http://127.0.0.1:8005"},
		{"http://localhost:8005/status-json.xsl", "http://localhost:8005"},
		{"http://[::1]:8005/status-json.xsl", "http://[::1]:8005"},
	}
	for _, tc := range good {
		got, err := LoopbackIcecastBaseURL(tc.in)
		if err != nil || got != tc.want {
			t.Fatalf("LoopbackIcecastBaseURL(%q) = (%q, %v), want (%q, nil)", tc.in, got, err, tc.want)
		}
	}

	bad := []string{
		"",
		"https://127.0.0.1:8005/status-json.xsl",
		"http://10.10.10.5:8005/status-json.xsl",
		"http://muega.cc/listen/riot",
		"http://user:pass@127.0.0.1:8005/status-json.xsl",
	}
	for _, raw := range bad {
		if got, err := LoopbackIcecastBaseURL(raw); err == nil {
			t.Fatalf("expected error for non-loopback/invalid URL %q, got %q", raw, got)
		}
	}
}

func TestBurstDrainAndSampleAnchoredMonotonicTimestamps(t *testing.T) {
	anchor := NewTimestampAnchor(AnchorOptions{
		WindowSamples:         9600, // 200 ms
		RequiredStableWindows: 2,    // 400 ms
		MinRealtimeRatio:      0.70,
		MaxRealtimeRatio:      1.45,
		MaxDrainWaitMs:        1500.0,
		DriftDeadbandMs:       15.0,
		DriftEMAAlpha:         0.02,
		MaxAnchorStepMs:       0.25,
	})

	var totalSamples uint64
	monoMs := 1000.0

	// 1. Simulate 2.7s Icecast burst (135 x 20ms packets arriving in ~27 ms total: 0.2ms/pkt!).
	for i := 0; i < 135; i++ {
		totalSamples += FrameSamples
		monoMs += 0.2
		if anchor.ObservePacket(totalSamples, FrameSamples, monoMs) {
			t.Fatalf("anchor locked prematurely during Icecast burst at packet %d (monoMs=%.2f)", i, monoMs)
		}
	}
	if anchor.Locked() {
		t.Fatal("anchor must remain unlocked during burst drain")
	}

	// 2. Now live 1x real-time pacing begins (20 ms wall per 20 ms packet).
	lockedAtPkt := -1
	for i := 0; i < 40; i++ {
		totalSamples += FrameSamples
		monoMs += 20.0
		if anchor.ObservePacket(totalSamples, FrameSamples, monoMs) {
			lockedAtPkt = i
			break
		}
	}
	if lockedAtPkt < 15 || !anchor.Locked() {
		t.Fatalf("expected anchor to lock after 2 stable 200ms windows (~20 pkts), lockedAt=%d", lockedAtPkt)
	}

	// 3. Emit 20 segments (500ms each) with realistic ±30ms arrival jitter:
	// CaptureMonoMs must stay strictly sample-anchored (exact 500.000ms steps, zero raw-time jitter!).
	var prevCapture float64
	startSample := totalSamples
	jitterPattern := []float64{+28, -24, +19, -31, +12, -15, +25, -20, +5, -8}
	for s := 0; s < 20; s++ {
		monoMs += 500.0
		arrivalWithJitter := monoMs + jitterPattern[s%len(jitterPattern)]
		capMs := anchor.SegmentCaptureMs(startSample, SegmentSamples, arrivalWithJitter)
		if s > 0 {
			step := capMs - prevCapture
			if math.Abs(step-500.0) > 0.001 {
				t.Fatalf("segment %d timestamp jittered instead of staying sample-anchored: step=%.6f ms", s, step)
			}
		}
		prevCapture = capMs
		startSample += SegmentSamples
	}

	// 4. Introduce sustained +40 ms real clock skew (beyond 15ms deadband):
	// anchor should slowly nudge by at most +0.25 ms/segment while remaining strictly monotonic.
	nudged := false
	for s := 0; s < 120; s++ {
		monoMs += 500.0
		capMs := anchor.SegmentCaptureMs(startSample, SegmentSamples, monoMs+40.0)
		step := capMs - prevCapture
		if step <= 0 {
			t.Fatalf("non-monotonic CaptureMonoMs: prev=%.3f cur=%.3f", prevCapture, capMs)
		}
		if step > 500.2501 {
			t.Fatalf("anchor nudge exceeded max 0.25ms/seg clamp: step=%.4f", step)
		}
		if step > 500.1 {
			nudged = true
		}
		prevCapture = capMs
		startSample += SegmentSamples
	}
	if !nudged {
		t.Fatal("expected slow anchor nudge under sustained +40ms skew")
	}
}

func TestRingBufferBoundsEvictionAndLongPoll(t *testing.T) {
	ring := NewRingBuffer(RingBufferSize) // 32 slots

	for seq := uint64(1); seq <= 40; seq++ {
		err := ring.Push(&Segment{
			Seq:           seq,
			StartSample:   (seq - 1) * SegmentSamples,
			CaptureMonoMs: float64((seq - 1) * SegmentMs),
			Packets:       [][]byte{{0xFC, byte(seq)}},
		})
		if err != nil {
			t.Fatalf("Push seq %d failed: %v", seq, err)
		}
	}

	if got := ring.HeadSeq(); got != 40 {
		t.Fatalf("expected HeadSeq 40, got %d", got)
	}

	// Seq 1..8 must be evicted (410 Gone).
	for seq := uint64(1); seq <= 8; seq++ {
		_, status, head := ring.Get(seq)
		if status != SegExpired || head != 40 {
			t.Fatalf("seq %d: expected (SegExpired, 40), got (%v, %d)", seq, status, head)
		}
	}

	// Seq 9..40 must be present with pre-encoded 32-byte wire payload.
	for seq := uint64(9); seq <= 40; seq++ {
		seg, status, _ := ring.Get(seq)
		if status != SegFound || seg == nil || seg.Seq != seq || len(seg.Wire) < WireHeaderSize {
			t.Fatalf("seq %d: expected SegFound with wire bytes, got status=%v seg=%v", seq, status, seg)
		}
	}

	// Seq 42 is out of range (SegFuture).
	if _, status, _ := ring.Get(42); status != SegFuture {
		t.Fatalf("seq 42: expected SegFuture, got %v", status)
	}

	// Seq 41 triggers short long-poll and wakes immediately when pushed.
	go func() {
		time.Sleep(40 * time.Millisecond)
		_ = ring.Push(&Segment{
			Seq:           41,
			StartSample:   40 * SegmentSamples,
			CaptureMonoMs: 40 * SegmentMs,
			Packets:       [][]byte{{0xFC, 0x41}},
		})
	}()

	seg, status, head, err := ring.WaitFor(context.Background(), 41, 500*time.Millisecond)
	if err != nil || status != SegFound || seg == nil || seg.Seq != 41 || head != 41 {
		t.Fatalf("long-poll seq 41 failed: seg=%v status=%v head=%d err=%v", seg, status, head, err)
	}
}

func TestRealFFmpegPipeOggOpusIngestAndDemux(t *testing.T) {
	ffmpegBin, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg not in PATH; skipping real ffmpeg integration test")
	}

	// Generate 4 seconds of real 192 kbps MP3 using ffmpeg so FFmpegIcecastSource exercises
	// the exact production path: loopback HTTP GET -> pipe:0 -> ffmpeg-headless libopus -> Ogg/Opus demuxer.
	genCmd := exec.Command(
		ffmpegBin,
		"-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=4",
		"-ac", "2", "-c:a", "libmp3lame", "-b:a", "192k", "-f", "mp3", "pipe:1",
	)
	mp3Bytes, err := genCmd.Output()
	if err != nil {
		t.Fatalf("generate test MP3 failed: %v", err)
	}

	// Serve the MP3 over a loopback HTTP server (simulating local Icecast2).
	icecastSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/listen/pulse" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "audio/mpeg")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(mp3Bytes)
	}))
	defer icecastSrv.Close()

	src, err := NewFFmpegIcecastSource(ffmpegBin, icecastSrv.URL+"/status-json.xsl")
	if err != nil {
		t.Fatalf("NewFFmpegIcecastSource failed: %v", err)
	}
	if !src.UsesIcecastTap() {
		t.Fatal("FFmpegIcecastSource must report UsesIcecastTap() == true")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	rc, err := src.Open(ctx, config.Station{Slug: "pulse", Mount: "/listen/pulse"}, 0)
	if err != nil {
		t.Fatalf("Open loopback Icecast pipe failed: %v", err)
	}
	defer rc.Close()

	demux := NewOggOpusReader(rc)
	pktCount := 0
	var totalSamples uint64
	for {
		pkt, err := demux.NextPacket()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("NextPacket failed after %d packets: %v", pktCount, err)
		}
		if len(pkt.Data) == 0 {
			t.Fatalf("packet %d has empty payload", pktCount)
		}
		if pkt.Samples != FrameSamples {
			t.Fatalf("packet %d expected 960 samples (20ms), got %d", pktCount, pkt.Samples)
		}
		totalSamples += pkt.Samples
		pktCount++
	}

	if demux.Channels() != 2 {
		t.Fatalf("expected stereo OpusHead (2 channels), got %d", demux.Channels())
	}
	if demux.PreSkip() == 0 {
		t.Fatal("expected non-zero OpusHead PreSkip from libopus")
	}
	// 4 seconds @ 20 ms/frame ≈ 200 Opus frames.
	if pktCount < 180 || pktCount > 220 {
		t.Fatalf("expected ~200 Opus frames from 4s MP3, got %d (totalSamples=%d)", pktCount, totalSamples)
	}
}

func TestMockSyncPCMClickAndMockOpusSource(t *testing.T) {
	// 1. Verify the 1 Hz sync-click PCM waveform has a strong burst at exact whole seconds (n=0, 48000)
	// and stays quiet ambient at n=24000 (0.5s).
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	reader := newMockSyncPCMReader(ctx, 0)
	reader.startTime = time.Now().Add(-5 * time.Second) // disable real-time sleep for fast waveform check

	pcm := make([]byte, SampleRate*Channels*2*2) // 2 full seconds
	if _, err := io.ReadFull(reader, pcm); err != nil {
		t.Fatalf("ReadFull mock PCM failed: %v", err)
	}
	_ = reader.Close()

	peakRange := func(startSample, count int) int16 {
		var peak int16
		for i := startSample; i < startSample+count; i++ {
			off := i * 4
			l := int16(binary.LittleEndian.Uint16(pcm[off : off+2]))
			if l < 0 {
				l = -l
			}
			if l > peak {
				peak = l
			}
		}
		return peak
	}

	click0 := peakRange(0, 240)
	midQuiet := peakRange(24000, 960)
	click1 := peakRange(48000, 240)

	if click0 < 10000 || click1 < 10000 {
		t.Fatalf("expected strong 1Hz sync click at 0s and 1s (>10000), got click0=%d click1=%d", click0, click1)
	}
	if midQuiet > 4000 {
		t.Fatalf("expected quiet ambient pad at 0.5s (<4000), got %d", midQuiet)
	}

	// 2. Verify MockOpusSource piped through real ffmpeg-headless emits valid 20ms Ogg/Opus frames.
	ffmpegBin, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg not in PATH; skipping real ffmpeg MOCK_MODE test")
	}
	src, err := NewMockOpusSource(ffmpegBin)
	if err != nil {
		t.Fatalf("NewMockOpusSource failed: %v", err)
	}
	if src.UsesIcecastTap() {
		t.Fatal("MockOpusSource must report UsesIcecastTap() == false")
	}

	streamCtx, streamCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer streamCancel()

	rc, err := src.Open(streamCtx, config.Station{Slug: "alpha"}, 0)
	if err != nil {
		t.Fatalf("MockOpusSource.Open failed: %v", err)
	}
	defer rc.Close()

	demux := NewOggOpusReader(rc)
	for i := 0; i < 30; i++ {
		pkt, err := demux.NextPacket()
		if err != nil {
			t.Fatalf("mock NextPacket %d failed: %v", i, err)
		}
		if pkt.Samples != FrameSamples {
			t.Fatalf("mock packet %d expected 960 samples, got %d", i, pkt.Samples)
		}
	}
}

// syntheticOggOpusSource is a fast, deterministic in-memory Ogg/Opus StreamSource
// for testing Hub caps, session expiry, IP binding, station switching, and auto-teardown
// without spawning real ffmpeg subprocesses.
type syntheticOggOpusSource struct {
	usesTap   bool
	openCount atomic.Int32
	openErr   error
}

func (s *syntheticOggOpusSource) UsesIcecastTap() bool { return s.usesTap }

func (s *syntheticOggOpusSource) Open(ctx context.Context, _ config.Station, _ int) (io.ReadCloser, error) {
	s.openCount.Add(1)
	if s.openErr != nil {
		return nil, s.openErr
	}
	pr, pw := io.Pipe()
	go func() {
		defer pw.Close()
		var pageSeq uint32
		// 1. OpusHead page (BOS)
		head := make([]byte, 19)
		copy(head[0:8], "OpusHead")
		head[8] = 1
		head[9] = 2
		binary.LittleEndian.PutUint16(head[10:12], 312)
		binary.LittleEndian.PutUint32(head[12:16], 48000)
		if _, err := pw.Write(buildTestOggPage(0x02, 0, 1, pageSeq, [][]byte{head})); err != nil {
			return
		}
		pageSeq++
		// 2. OpusTags page
		tags := append([]byte("OpusTags"), make([]byte, 12)...)
		if _, err := pw.Write(buildTestOggPage(0x00, 0, 1, pageSeq, [][]byte{tags})); err != nil {
			return
		}
		pageSeq++

		// 3. Stream valid 20 ms CELT FB Opus packets (TOC 0xFC) rapidly for unit tests.
		var granule uint64
		ticker := time.NewTicker(2 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				granule += FrameSamples
				pkt := []byte{0xFC, byte(pageSeq & 0xFF), 0x11, 0x22}
				if _, err := pw.Write(buildTestOggPage(0x00, int64(granule), 1, pageSeq, [][]byte{pkt})); err != nil {
					return
				}
				pageSeq++
			}
		}
	}()
	return pr, nil
}

func buildTestOggPage(headerType byte, granule int64, serial, seq uint32, packets [][]byte) []byte {
	var segTable []byte
	var body []byte
	for _, pkt := range packets {
		rem := len(pkt)
		for rem >= 255 {
			segTable = append(segTable, 255)
			rem -= 255
		}
		segTable = append(segTable, byte(rem))
		body = append(body, pkt...)
	}
	hdr := make([]byte, 27+len(segTable)+len(body))
	copy(hdr[0:4], "OggS")
	hdr[4] = 0
	hdr[5] = headerType
	binary.LittleEndian.PutUint64(hdr[6:14], uint64(granule))
	binary.LittleEndian.PutUint32(hdr[14:18], serial)
	binary.LittleEndian.PutUint32(hdr[18:22], seq)
	hdr[26] = byte(len(segTable))
	copy(hdr[27:27+len(segTable)], segTable)
	copy(hdr[27+len(segTable):], body)
	return hdr
}

func TestHubCapsExpiryStationSwitchAndIdleAutoTeardown(t *testing.T) {
	var clockMu sync.Mutex
	baseTime := time.Date(2026, 12, 15, 18, 0, 0, 0, time.UTC)
	realStart := time.Now()
	var manualOffset time.Duration
	nowFn := func() time.Time {
		clockMu.Lock()
		off := manualOffset
		clockMu.Unlock()
		return baseTime.Add(time.Since(realStart) + off)
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		manualOffset += d
		clockMu.Unlock()
	}

	src := &syntheticOggOpusSource{usesTap: true}
	stations := []config.Station{
		{Slug: "alpha", Name: "ALPHA", Mount: "/listen/alpha"},
		{Slug: "beta", Name: "BETA", Mount: "/listen/beta"},
	}

	hub := NewHub(Options{
		Stations:         stations,
		Source:           src,
		MaxPerIP:         DefaultMaxPerIP,  // 12
		MaxGlobal:        DefaultMaxGlobal, // 15
		SessionTTL:       15 * time.Second,
		IdleTeardown:     20 * time.Second,
		JoinReadyTimeout: 2 * time.Second,
		LongPollTimeout:  300 * time.Millisecond,
		SweepInterval:    10 * time.Second, // driven deterministically via SweepOnce
		AnchorOpts: AnchorOptions{
			WindowSamples:         FrameSamples * 2,
			RequiredStableWindows: 1,
			MaxDrainWaitMs:        1, // lock immediately under fake clock
		},
		NowFn: nowFn,
	})
	hub.Start(context.Background())
	defer hub.Stop()

	if hub.ActivePipelineCount() != 0 {
		t.Fatal("idle hub must have 0 active pipelines")
	}

	// 1. 12 clients behind the same home Wi-Fi IP all succeed (MaxPerIP = 12).
	sidsIP1 := make([]string, 0, 12)
	for i := 0; i < 12; i++ {
		res, err := hub.Join(context.Background(), "alpha", "198.51.100.1", "")
		if err != nil {
			t.Fatalf("client %d join failed: %v", i, err)
		}
		if res.HeadSeq == 0 || res.SID == "" || res.SampleRate != 48000 || res.TargetDelayMs != 2500 {
			t.Fatalf("unexpected join result: %+v", res)
		}
		sidsIP1 = append(sidsIP1, res.SID)
	}

	// 13th client from same IP must fail with ErrTooManyPerIP.
	if _, err := hub.Join(context.Background(), "alpha", "198.51.100.1", ""); !errors.Is(err, ErrTooManyPerIP) {
		t.Fatalf("expected ErrTooManyPerIP on 13th same-IP client, got %v", err)
	}

	// Switching station with prev_sid MUST succeed even when IP is at 12/12!
	switched, err := hub.Join(context.Background(), "beta", "198.51.100.1", sidsIP1[0])
	if err != nil {
		t.Fatalf("station switch with prev_sid at capacity failed: %v", err)
	}
	sidsIP1[0] = switched.SID

	// 3 more clients from a second IP bring total to 15 (MaxGlobal = 15).
	sidsIP2 := make([]string, 0, 3)
	for i := 0; i < 3; i++ {
		res, err := hub.Join(context.Background(), "alpha", "198.51.100.2", "")
		if err != nil {
			t.Fatalf("IP2 client %d join failed: %v", i, err)
		}
		sidsIP2 = append(sidsIP2, res.SID)
	}

	// 16th client from a third IP must fail with ErrTooManyGlobal.
	if _, err := hub.Join(context.Background(), "alpha", "198.51.100.3", ""); !errors.Is(err, ErrTooManyGlobal) {
		t.Fatalf("expected ErrTooManyGlobal on 16th global client, got %v", err)
	}

	// Verify IP binding: using IP2's SID from IP3 must fail with ErrInvalidSession.
	if _, _, _, err := hub.TouchAndGetSegment(context.Background(), "alpha", sidsIP2[0], "198.51.100.3", 1); !errors.Is(err, ErrInvalidSession) {
		t.Fatalf("expected ErrInvalidSession on IP mismatch, got %v", err)
	}

	// Verify valid segment fetch works and returns 32-byte wire payload.
	seg, status, _, err := hub.TouchAndGetSegment(context.Background(), "alpha", sidsIP2[0], "198.51.100.2", 1)
	if err != nil || status != SegFound || seg == nil || len(seg.Wire) < WireHeaderSize {
		t.Fatalf("expected valid segment 1, got seg=%v status=%v err=%v", seg, status, err)
	}

	// Verify ListenerAdjustments: alpha has 14 Party clients + 1 internal Icecast tap; beta has 1 + 1.
	adj := hub.ListenerAdjustments()
	if adj["alpha"].PartyClients != 14 || adj["alpha"].InternalIcecastTap != 1 {
		t.Fatalf("unexpected alpha adjustment: %+v", adj["alpha"])
	}
	if adj["beta"].PartyClients != 1 || adj["beta"].InternalIcecastTap != 1 {
		t.Fatalf("unexpected beta adjustment: %+v", adj["beta"])
	}

	// 2. Advance fake clock by 16s (> 15s SessionTTL) -> all inactive sessions expire,
	// pipelines enter idle grace (still alive for 20s).
	advance(16 * time.Second)
	hub.SweepOnce()
	if hub.ActiveSessionCount() != 0 {
		t.Fatalf("expected 0 active sessions after 16s TTL expiry, got %d", hub.ActiveSessionCount())
	}
	if hub.ActivePipelineCount() != 2 {
		t.Fatalf("expected pipelines still in 20s idle grace, got %d", hub.ActivePipelineCount())
	}

	// 3. Advance another 21s (> 20s IdleTeardown) -> both pipelines auto-teardown cleanly!
	advance(21 * time.Second)
	hub.SweepOnce()
	if hub.ActivePipelineCount() != 0 {
		t.Fatalf("expected 0 active pipelines after 20s idle auto-teardown, got %d", hub.ActivePipelineCount())
	}
	if len(hub.ListenerAdjustments()) != 0 {
		t.Fatalf("expected 0 listener adjustments after teardown, got %+v", hub.ListenerAdjustments())
	}
}

func buildPendingResetOggPage(headerType byte, granule uint64, serial, seq uint32, packets ...[]byte) []byte {
	var segTable []byte
	var payload []byte
	for _, p := range packets {
		rem := len(p)
		for rem >= 255 {
			segTable = append(segTable, 255)
			rem -= 255
		}
		segTable = append(segTable, byte(rem))
		payload = append(payload, p...)
	}
	var hdr [27]byte
	copy(hdr[0:4], []byte("OggS"))
	hdr[4] = 0
	hdr[5] = headerType
	binary.LittleEndian.PutUint64(hdr[6:14], granule)
	binary.LittleEndian.PutUint32(hdr[14:18], serial)
	binary.LittleEndian.PutUint32(hdr[18:22], seq)
	hdr[26] = byte(len(segTable))
	out := make([]byte, 0, 27+len(segTable)+len(payload))
	out = append(out, hdr[:]...)
	out = append(out, segTable...)
	out = append(out, payload...)
	return out
}

func TestOggOpusReaderPendingBufferReset(t *testing.T) {
	var stream bytes.Buffer
	opusHead := append([]byte("OpusHead"), make([]byte, 11)...)
	opusHead[9] = 2 // stereo
	opusTags := []byte("OpusTags\x00\x00\x00\x00\x00\x00\x00\x00")
	stream.Write(buildPendingResetOggPage(0x02, 0, 1, 0, opusHead))
	stream.Write(buildPendingResetOggPage(0x00, 0, 1, 1, opusTags))

	const pages = 50
	const pktsPerPage = 4
	frame := []byte{(31 << 3) | 0x04, 0xAA, 0xBB} // CELT FB 20ms (960 samples)
	for p := uint32(0); p < pages; p++ {
		stream.Write(buildPendingResetOggPage(0x00, uint64(p+1)*960*pktsPerPage, 1, p+2, frame, frame, frame, frame))
	}

	reader := NewOggOpusReader(&stream)
	initialCap := 0
	for i := 0; i < pages*pktsPerPage; i++ {
		pkt, err := reader.NextPacket()
		if err != nil {
			t.Fatalf("NextPacket %d failed: %v", i, err)
		}
		if pkt.Samples != 960 {
			t.Fatalf("unexpected packet samples %d", pkt.Samples)
		}
		if i == 0 {
			initialCap = cap(reader.pending)
		}
		if cap(reader.pending) != initialCap {
			t.Fatalf("pending backing array shrunk or reallocated at pkt %d: cap=%d want=%d", i, cap(reader.pending), initialCap)
		}
	}
	if len(reader.pending) != 0 || reader.pendingIdx != 0 {
		t.Fatalf("expected empty reset pending queue, got len=%d idx=%d", len(reader.pending), reader.pendingIdx)
	}
}
