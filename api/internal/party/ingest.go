package party

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"strings"
	"sync"
	"time"

	"radio-api/internal/config"
	"radio-api/internal/extractor"
)

// FFmpegOpusOutputArgs are the exact verified libopus/Ogg output flags used for
// both production Icecast pipe:0 ingest and MOCK_MODE synthetic PCM ingest.
var FFmpegOpusOutputArgs = []string{
	"-vn",
	"-ar", "48000",
	"-ac", "2",
	"-c:a", "libopus",
	"-b:a", "128k",
	"-vbr", "constrained",
	"-frame_duration", "20",
	"-compression_level", "5",
	"-application", "audio",
	"-f", "ogg",
	"-page_duration", "20000",
	"-flush_packets", "1",
	"pipe:1",
}

// StreamSource opens a live Ogg/Opus byte stream for a station.
// Keeping this boundary as an io.ReadCloser decouples the demuxer, ring buffer,
// and Hub from FFmpeg so alternative Ogg/Opus sources (e.g. Liquidsoap %opus)
// can plug in cleanly in the future.
type StreamSource interface {
	Open(ctx context.Context, station config.Station, stationIdx int) (io.ReadCloser, error)
	// UsesIcecastTap reports whether an open stream occupies 1 listener slot on
	// the local Icecast mount (so listener stats subtract 1 internal tap).
	UsesIcecastTap() bool
}

// LoopbackIcecastBaseURL parses icecastStatusURL (e.g. http://127.0.0.1:8005/status-json.xsl),
// enforces strict http + loopback host (127.0.0.1, ::1, localhost), and returns scheme://host.
func LoopbackIcecastBaseURL(icecastStatusURL string) (string, error) {
	raw := strings.TrimSpace(icecastStatusURL)
	if raw == "" {
		return "", errors.New("icecast URL is empty")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("parse icecast URL: %w", err)
	}
	if !strings.EqualFold(u.Scheme, "http") {
		return "", fmt.Errorf("icecast base URL must use http scheme, got %q", u.Scheme)
	}
	if u.Host == "" || u.User != nil {
		return "", errors.New("icecast URL missing valid host")
	}
	if !config.IsLocalhostName(u.Hostname()) {
		return "", fmt.Errorf("icecast ingest host %q must be strictly loopback", u.Hostname())
	}
	return "http://" + u.Host, nil
}

// FFmpegIcecastSource fetches a station's local Icecast MP3 mount via Go net/http
// (strict loopback) and pipes resp.Body into ffmpeg-headless via pipe:0 with
// -protocol_whitelist pipe and BuildCleanEnv() (zero network access in ffmpeg).
type FFmpegIcecastSource struct {
	ffmpegBin      string
	icecastBaseURL string
	httpClient     *http.Client
}

// NewFFmpegIcecastSource constructs a zero-network-FFmpeg Icecast tap source.
func NewFFmpegIcecastSource(ffmpegPath, icecastStatusURL string) (*FFmpegIcecastSource, error) {
	bin, err := resolveFFmpegBin(ffmpegPath)
	if err != nil {
		return nil, err
	}
	baseURL, err := LoopbackIcecastBaseURL(icecastStatusURL)
	if err != nil {
		return nil, err
	}
	transport := &http.Transport{
		DialContext: (&net.Dialer{
			Timeout:   5 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ResponseHeaderTimeout: 5 * time.Second,
		DisableCompression:    true,
	}
	return &FFmpegIcecastSource{
		ffmpegBin:      bin,
		icecastBaseURL: baseURL,
		httpClient: &http.Client{
			Transport: transport,
		},
	}, nil
}

// UsesIcecastTap returns true because this source opens 1 loopback HTTP connection to Icecast.
func (s *FFmpegIcecastSource) UsesIcecastTap() bool { return true }

// Open connects to loopback Icecast and pipes the MP3 stream through ffmpeg-headless to Ogg/Opus.
func (s *FFmpegIcecastSource) Open(ctx context.Context, station config.Station, _ int) (io.ReadCloser, error) {
	if !strings.HasPrefix(station.Mount, "/") || strings.ContainsAny(station.Mount, " \t\r\n?#") {
		return nil, fmt.Errorf("invalid station mount %q", station.Mount)
	}

	streamCtx, cancel := context.WithCancel(ctx)
	mountURL := s.icecastBaseURL + station.Mount
	req, err := http.NewRequestWithContext(streamCtx, http.MethodGet, mountURL, nil)
	if err != nil {
		cancel()
		return nil, err
	}
	req.Header.Set("User-Agent", "radio-api-party/1")

	resp, err := s.httpClient.Do(req)
	if err != nil {
		cancel()
		return nil, fmt.Errorf("connect loopback icecast %s: %w", station.Mount, err)
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		cancel()
		return nil, fmt.Errorf("loopback icecast %s returned HTTP %d", station.Mount, resp.StatusCode)
	}

	inputArgs := []string{"-f", "mp3"}
	// If the upstream explicitly advertises WAV (e.g. unit test harness), let ffmpeg demux WAV cleanly.
	if ct := strings.ToLower(resp.Header.Get("Content-Type")); strings.Contains(ct, "wav") {
		inputArgs = []string{"-f", "wav"}
	}

	rc, err := startFFmpegPipe(streamCtx, cancel, s.ffmpegBin, inputArgs, resp.Body)
	if err != nil {
		_ = resp.Body.Close()
		cancel()
		return nil, err
	}
	return rc, nil
}

// MockOpusSource generates a deterministic 48 kHz stereo PCM test signal (soft
// per-station ambient chord + crisp 1 Hz sync-click impulse on exact whole seconds)
// paced at 1x real-time and piped through the exact same ffmpeg-headless libopus pipeline.
type MockOpusSource struct {
	ffmpegBin string
}

// NewMockOpusSource constructs the MOCK_MODE synthetic PCM -> FFmpeg Opus ingest source.
func NewMockOpusSource(ffmpegPath string) (*MockOpusSource, error) {
	bin, err := resolveFFmpegBin(ffmpegPath)
	if err != nil {
		return nil, err
	}
	return &MockOpusSource{ffmpegBin: bin}, nil
}

// UsesIcecastTap returns false because MOCK_MODE synthesizes PCM locally without Icecast.
func (s *MockOpusSource) UsesIcecastTap() bool { return false }

// Open starts a real-time 48 kHz stereo PCM generator piped into ffmpeg-headless libopus.
func (s *MockOpusSource) Open(ctx context.Context, _ config.Station, stationIdx int) (io.ReadCloser, error) {
	streamCtx, cancel := context.WithCancel(ctx)
	pcmReader := newMockSyncPCMReader(streamCtx, stationIdx)
	inputArgs := []string{"-f", "s16le", "-ar", "48000", "-ac", "2"}
	rc, err := startFFmpegPipe(streamCtx, cancel, s.ffmpegBin, inputArgs, pcmReader)
	if err != nil {
		_ = pcmReader.Close()
		cancel()
		return nil, err
	}
	return rc, nil
}

func resolveFFmpegBin(explicit string) (string, error) {
	if explicit != "" {
		return explicit, nil
	}
	bin, err := exec.LookPath("ffmpeg")
	if err != nil {
		return "", fmt.Errorf("resolve ffmpeg binary: %w", err)
	}
	return bin, nil
}

// startFFmpegPipe launches ffmpeg-headless strictly sandboxed to -protocol_whitelist pipe
// with BuildCleanEnv() (no secrets leaked) and pumps upstream -> stdin -> stdout Ogg/Opus.
func startFFmpegPipe(
	ctx context.Context,
	cancel context.CancelFunc,
	ffmpegBin string,
	inputArgs []string,
	upstream io.ReadCloser,
) (io.ReadCloser, error) {
	args := make([]string, 0, 10+len(inputArgs)+len(FFmpegOpusOutputArgs))
	args = append(args,
		"-nostdin",
		"-hide_banner",
		"-loglevel", "error",
		"-protocol_whitelist", "pipe",
	)
	args = append(args, inputArgs...)
	args = append(args, "-i", "pipe:0")
	args = append(args, FFmpegOpusOutputArgs...)

	cmd := exec.CommandContext(ctx, ffmpegBin, args...)
	cmd.Env = extractor.BuildCleanEnv()

	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("ffmpeg stdin pipe: %w", err)
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdinPipe.Close()
		return nil, fmt.Errorf("ffmpeg stdout pipe: %w", err)
	}
	stderrTail := newTailBuffer(2048)
	cmd.Stderr = stderrTail

	if err := cmd.Start(); err != nil {
		_ = stdinPipe.Close()
		_ = stdoutPipe.Close()
		return nil, fmt.Errorf("start ffmpeg: %w", err)
	}

	var pumpWG sync.WaitGroup
	pumpWG.Add(1)
	go func() {
		defer pumpWG.Done()
		defer stdinPipe.Close()
		_, _ = io.Copy(stdinPipe, upstream)
	}()

	return &ffmpegPipeStream{
		cmd:        cmd,
		cancel:     cancel,
		upstream:   upstream,
		stdout:     stdoutPipe,
		stderrTail: stderrTail,
		pumpWG:     &pumpWG,
	}, nil
}

type ffmpegPipeStream struct {
	cmd        *exec.Cmd
	cancel     context.CancelFunc
	upstream   io.ReadCloser
	stdout     io.ReadCloser
	stderrTail *tailBuffer
	pumpWG     *sync.WaitGroup

	closeOnce sync.Once
	closeErr  error
}

func (f *ffmpegPipeStream) Read(p []byte) (int, error) {
	n, err := f.stdout.Read(p)
	if err != nil && !errors.Is(err, io.EOF) {
		if msg := strings.TrimSpace(f.stderrTail.String()); msg != "" {
			return n, fmt.Errorf("%w (ffmpeg stderr: %s)", err, msg)
		}
	}
	return n, err
}

func (f *ffmpegPipeStream) Close() error {
	f.closeOnce.Do(func() {
		f.cancel()
		_ = f.upstream.Close()
		_ = f.stdout.Close()
		f.pumpWG.Wait()
		f.closeErr = f.cmd.Wait()
	})
	return f.closeErr
}

// tailBuffer retains up to max bytes of stderr without ever blocking ffmpeg.
type tailBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
	max int
}

func newTailBuffer(max int) *tailBuffer {
	return &tailBuffer{max: max}
}

func (tb *tailBuffer) Write(p []byte) (int, error) {
	tb.mu.Lock()
	defer tb.mu.Unlock()
	if len(p) >= tb.max {
		tb.buf.Reset()
		tb.buf.Write(p[len(p)-tb.max:])
		return len(p), nil
	}
	if tb.buf.Len()+len(p) > tb.max {
		excess := tb.buf.Len() + len(p) - tb.max
		tb.buf.Next(excess)
	}
	tb.buf.Write(p)
	return len(p), nil
}

func (tb *tailBuffer) String() string {
	tb.mu.Lock()
	defer tb.mu.Unlock()
	return tb.buf.String()
}

// mockSyncPCMReader synthesizes 48 kHz stereo s16le PCM at 1x real-time with a
// gentle harmonic chord plus a crisp 1 Hz sync-click impulse on exact whole seconds
// (samples 0..239 of every 48000-sample second) for objective ms verification.
type mockSyncPCMReader struct {
	ctx        context.Context
	cancel     context.CancelFunc
	baseFreq   float64
	startTime  time.Time
	sampleIdx  uint64
	chunkBuf   []byte
	chunkOff   int
	chunkReady bool
}

func newMockSyncPCMReader(parent context.Context, stationIdx int) *mockSyncPCMReader {
	ctx, cancel := context.WithCancel(parent)
	baseFreq := 110.0 * math.Pow(2, float64(stationIdx%6)/12.0)
	return &mockSyncPCMReader{
		ctx:       ctx,
		cancel:    cancel,
		baseFreq:  baseFreq,
		startTime: time.Now(),
		chunkBuf:  make([]byte, FrameSamples*Channels*2), // 20 ms = 960 stereo int16 samples = 3840 bytes
	}
}

func (m *mockSyncPCMReader) Read(p []byte) (int, error) {
	if !m.chunkReady || m.chunkOff >= len(m.chunkBuf) {
		if err := m.paceAndFill(); err != nil {
			return 0, err
		}
	}
	n := copy(p, m.chunkBuf[m.chunkOff:])
	m.chunkOff += n
	if m.chunkOff >= len(m.chunkBuf) {
		m.chunkReady = false
	}
	return n, nil
}

func (m *mockSyncPCMReader) paceAndFill() error {
	// Pace strictly at 1x real-time relative to monotonic startTime (zero cumulative drift).
	targetElapsed := time.Duration(m.sampleIdx) * time.Second / SampleRate
	if wait := targetElapsed - time.Since(m.startTime); wait > 0 {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-m.ctx.Done():
			return m.ctx.Err()
		case <-timer.C:
		}
	} else if m.ctx.Err() != nil {
		return m.ctx.Err()
	}

	// Render 960 stereo frames (20 ms @ 48 kHz).
	for i := 0; i < FrameSamples; i++ {
		n := m.sampleIdx
		m.sampleIdx++
		t := float64(n) / float64(SampleRate)

		// Gentle stereo ambient harmonic chord (~ -24 dBFS).
		padL := 0.035*math.Sin(2*math.Pi*m.baseFreq*t) +
			0.020*math.Sin(2*math.Pi*(m.baseFreq*1.5)*t) +
			0.012*math.Sin(2*math.Pi*(m.baseFreq*2.0)*t)*(0.5+0.5*math.Sin(2*math.Pi*0.25*t))
		padR := 0.035*math.Sin(2*math.Pi*m.baseFreq*t+0.15) +
			0.020*math.Sin(2*math.Pi*(m.baseFreq*1.5)*t-0.15) +
			0.012*math.Sin(2*math.Pi*(m.baseFreq*2.0)*t)*(0.5+0.5*math.Sin(2*math.Pi*0.25*t))

		// Crisp 1 Hz sync-click impulse at the exact start of every whole second (5 ms decaying burst).
		var click float64
		posInSec := n % SampleRate
		if posInSec < 240 {
			attack := 1.0
			if posInSec < 4 {
				attack = float64(posInSec+1) / 4.0
			}
			env := attack * math.Exp(-float64(posInSec)/57.6)
			click = 0.55 * env * (0.7*math.Sin(2*math.Pi*2400*t) + 0.3*math.Sin(2*math.Pi*4800*t))
		}

		l := clampPCM16(padL + click)
		r := clampPCM16(padR + click)
		off := i * 4
		binary.LittleEndian.PutUint16(m.chunkBuf[off:off+2], uint16(l))
		binary.LittleEndian.PutUint16(m.chunkBuf[off+2:off+4], uint16(r))
	}

	m.chunkOff = 0
	m.chunkReady = true
	return nil
}

func (m *mockSyncPCMReader) Close() error {
	m.cancel()
	return nil
}

func clampPCM16(v float64) int16 {
	if v > 0.99 {
		v = 0.99
	} else if v < -0.99 {
		v = -0.99
	}
	return int16(v * 32767)
}
