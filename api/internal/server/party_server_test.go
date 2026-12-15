package server

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"radio-api/internal/config"
	"radio-api/internal/icecast"
	"radio-api/internal/party"
	"radio-api/internal/security"
	"radio-api/internal/sse"
	"radio-api/internal/store"
)

type stubPartySource struct {
	usesTap bool
}

func (s *stubPartySource) UsesIcecastTap() bool { return s.usesTap }

func (s *stubPartySource) Open(ctx context.Context, _ config.Station, _ int) (io.ReadCloser, error) {
	pr, pw := io.Pipe()
	go func() {
		defer pw.Close()
		var pageSeq uint32
		head := make([]byte, 19)
		copy(head[0:8], "OpusHead")
		head[8] = 1
		head[9] = 2
		binary.LittleEndian.PutUint16(head[10:12], 312)
		binary.LittleEndian.PutUint32(head[12:16], 48000)
		if _, err := pw.Write(makeTestOggPage(0x02, 0, 1, pageSeq, [][]byte{head})); err != nil {
			return
		}
		pageSeq++
		tags := append([]byte("OpusTags"), make([]byte, 12)...)
		if _, err := pw.Write(makeTestOggPage(0x00, 0, 1, pageSeq, [][]byte{tags})); err != nil {
			return
		}
		pageSeq++

		var granule uint64
		ticker := time.NewTicker(2 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				granule += party.FrameSamples
				pkt := []byte{0xFC, byte(pageSeq & 0xFF), 0x42}
				if _, err := pw.Write(makeTestOggPage(0x00, int64(granule), 1, pageSeq, [][]byte{pkt})); err != nil {
					return
				}
				pageSeq++
			}
		}
	}()
	return pr, nil
}

func makeTestOggPage(headerType byte, granule int64, serial, seq uint32, packets [][]byte) []byte {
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

func newPartyTestServer(t *testing.T, mockMode bool, src party.StreamSource, timeLim *security.RateLimiter) (*Server, *store.Store, *icecast.Poller, *sse.Broker, *party.Hub) {
	t.Helper()
	tmp := t.TempDir()

	cfg := &config.Config{
		SiteName: "radio muega",
		Stations: []config.Station{
			{Slug: "alpha", Name: "ALPHA", Mount: "/listen/alpha"},
			{Slug: "beta", Name: "BETA", Mount: "/listen/beta"},
		},
		AllowedHosts:     []string{"muega.cc"},
		StateDir:         tmp,
		CacheDir:         tmp,
		InternalAPIToken: "internal-tok",
		AdminToken:       "admin-tok",
		MockMode:         mockMode,
		SSEKeepalive:     50 * time.Millisecond,
	}
	if err := cfg.NormalizeAndValidate(); err != nil {
		t.Fatalf("NormalizeAndValidate failed: %v", err)
	}
	if cfg.SSEMaxPerIP != 15 || cfg.PartyMaxPerIP != 12 || cfg.PartyMaxGlobal != 15 {
		t.Fatalf("unexpected default caps: SSEMaxPerIP=%d PartyMaxPerIP=%d PartyMaxGlobal=%d",
			cfg.SSEMaxPerIP, cfg.PartyMaxPerIP, cfg.PartyMaxGlobal)
	}

	st, err := store.Open(filepath.Join(tmp, "radio.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	broker := sse.NewBroker(sse.Options{
		MaxPerIP:  cfg.SSEMaxPerIP,
		MaxGlobal: cfg.SSEMaxGlobal,
		Keepalive: cfg.SSEKeepalive,
	})
	poller := icecast.NewPoller("", cfg.Stations, nil)

	hub := party.NewHub(party.Options{
		Stations:         cfg.Stations,
		Source:           src,
		MockMode:         mockMode,
		MaxPerIP:         cfg.PartyMaxPerIP,
		MaxGlobal:        cfg.PartyMaxGlobal,
		JoinReadyTimeout: 4 * time.Second,
		LongPollTimeout:  600 * time.Millisecond,
		RingCapacity:     4, // small ring in unit test so 410 Gone is fast to exercise
		AnchorOpts: party.AnchorOptions{
			WindowSamples:         party.FrameSamples * 2,
			RequiredStableWindows: 1,
			MaxDrainWaitMs:        50,
		},
	})
	hub.Start(context.Background())
	t.Cleanup(hub.Stop)

	srv, err := New(Dependencies{
		Config:           cfg,
		Store:            st,
		Poller:           poller,
		Broker:           broker,
		PartyHub:         hub,
		PartyTimeLimiter: timeLim,
		PartyJoinLimiter: security.NewRateLimiter(50, 50, 100, 100),
	})
	if err != nil {
		t.Fatal(err)
	}
	return srv, st, poller, broker, hub
}

func TestPartyEndpointsWireLongPollExpiredAndBans(t *testing.T) {
	timeLim := security.NewRateLimiter(0.01, 2, 10, 10)
	srv, st, _, _, _ := newPartyTestServer(t, false, &stubPartySource{usesTap: true}, timeLim)

	// 1. GET /api/party/time returns monotonic clock + epoch_id and enforces rate limit + Origin check.
	rBadOrig := httptest.NewRequest(http.MethodGet, "/api/party/time", nil)
	rBadOrig.Header.Set("Origin", "https://evil.example")
	wBadOrig := httptest.NewRecorder()
	srv.ServeHTTP(wBadOrig, rBadOrig)
	if wBadOrig.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for bad Origin on /api/party/time, got %d", wBadOrig.Code)
	}

	var epochID string
	for i := 0; i < 2; i++ {
		req := httptest.NewRequest(http.MethodGet, "/api/party/time", nil)
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("X-Real-IP", "198.51.100.20")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("time probe %d expected 200, got %d: %s", i, rec.Code, rec.Body.String())
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("expected Cache-Control: no-store, got %q", cc)
		}
		var ts party.TimeSnapshot
		if err := json.Unmarshal(rec.Body.Bytes(), &ts); err != nil {
			t.Fatalf("decode time snapshot failed: %v", err)
		}
		if ts.EpochID == "" || ts.WallMs <= 0 {
			t.Fatalf("unexpected time snapshot: %+v", ts)
		}
		epochID = ts.EpochID
	}
	// 3rd immediate probe exceeds burst=2 -> 429.
	rLimit := httptest.NewRequest(http.MethodGet, "/api/party/time", nil)
	rLimit.RemoteAddr = "127.0.0.1:1234"
	rLimit.Header.Set("X-Real-IP", "198.51.100.20")
	wLimit := httptest.NewRecorder()
	srv.ServeHTTP(wLimit, rLimit)
	if wLimit.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on /api/party/time rate limit, got %d", wLimit.Code)
	}

	// 2. POST /api/party/alpha/join returns sid + valid head_seq.
	rJoin := httptest.NewRequest(http.MethodPost, "/api/party/alpha/join", strings.NewReader(`{}`))
	rJoin.RemoteAddr = "127.0.0.1:1234"
	rJoin.Header.Set("X-Real-IP", "198.51.100.21")
	rJoin.Header.Set("Origin", "https://muega.cc")
	rJoin.Header.Set("Content-Type", "application/json")
	wJoin := httptest.NewRecorder()
	srv.ServeHTTP(wJoin, rJoin)
	if wJoin.Code != http.StatusOK {
		t.Fatalf("expected 200 on join, got %d: %s", wJoin.Code, wJoin.Body.String())
	}
	var joined party.JoinResult
	if err := json.Unmarshal(wJoin.Body.Bytes(), &joined); err != nil {
		t.Fatal(err)
	}
	if joined.SID == "" || joined.HeadSeq == 0 || joined.EpochID != epochID {
		t.Fatalf("unexpected join response: %+v", joined)
	}

	// 3. GET /api/party/alpha/seg/{head_seq} returns 200 OK with 32-byte wire payload.
	rSeg := httptest.NewRequest(http.MethodGet, "/api/party/alpha/seg/"+strconv.FormatUint(joined.HeadSeq, 10), nil)
	rSeg.RemoteAddr = "127.0.0.1:1234"
	rSeg.Header.Set("X-Real-IP", "198.51.100.21")
	rSeg.Header.Set("X-Party-Session", joined.SID)
	wSeg := httptest.NewRecorder()
	srv.ServeHTTP(wSeg, rSeg)
	if wSeg.Code != http.StatusOK {
		t.Fatalf("expected 200 on seg fetch, got %d: %s", wSeg.Code, wSeg.Body.String())
	}
	if ct := wSeg.Header().Get("Content-Type"); ct != "application/octet-stream" {
		t.Fatalf("expected application/octet-stream, got %q", ct)
	}
	decoded, err := party.DecodeSegmentWire(wSeg.Body.Bytes())
	if err != nil {
		t.Fatalf("DecodeSegmentWire failed: %v", err)
	}
	if decoded.Seq != joined.HeadSeq || len(decoded.Packets) != party.PacketsPerSegment {
		t.Fatalf("unexpected decoded segment: seq=%d pkts=%d", decoded.Seq, len(decoded.Packets))
	}

	// 4. Short long-poll for head_seq + 1 succeeds with 200 OK!
	nextSeq := decoded.Seq + 1
	rNext := httptest.NewRequest(http.MethodGet, "/api/party/alpha/seg/"+strconv.FormatUint(nextSeq, 10), nil)
	rNext.RemoteAddr = "127.0.0.1:1234"
	rNext.Header.Set("X-Real-IP", "198.51.100.21")
	rNext.Header.Set("X-Party-Session", joined.SID)
	wNext := httptest.NewRecorder()
	srv.ServeHTTP(wNext, rNext)
	if wNext.Code != http.StatusOK {
		t.Fatalf("expected 200 on long-poll next seg %d, got %d: %s", nextSeq, wNext.Code, wNext.Body.String())
	}

	// 5. Wait briefly so the 4-slot ring rolls past seq 1 -> requesting seq 1 must return 410 Gone + X-Party-Head-Seq.
	time.Sleep(350 * time.Millisecond)
	rOld := httptest.NewRequest(http.MethodGet, "/api/party/alpha/seg/1", nil)
	rOld.RemoteAddr = "127.0.0.1:1234"
	rOld.Header.Set("X-Real-IP", "198.51.100.21")
	rOld.Header.Set("X-Party-Session", joined.SID)
	wOld := httptest.NewRecorder()
	srv.ServeHTTP(wOld, rOld)
	if wOld.Code != http.StatusGone {
		t.Fatalf("expected 410 Gone for evicted seq 1, got %d: %s", wOld.Code, wOld.Body.String())
	}
	if headHdr := wOld.Header().Get("X-Party-Head-Seq"); headHdr == "" {
		t.Fatal("expected X-Party-Head-Seq header on 410 Gone")
	}

	// 6. Session from a different IP (e.g. Wi-Fi -> 5G handoff) returns 401 session_invalid.
	rOtherIP := httptest.NewRequest(http.MethodGet, "/api/party/alpha/seg/"+strconv.FormatUint(nextSeq, 10), nil)
	rOtherIP.RemoteAddr = "127.0.0.1:1234"
	rOtherIP.Header.Set("X-Real-IP", "198.51.100.99")
	rOtherIP.Header.Set("X-Party-Session", joined.SID)
	wOtherIP := httptest.NewRecorder()
	srv.ServeHTTP(wOtherIP, rOtherIP)
	if wOtherIP.Code != http.StatusUnauthorized || !strings.Contains(wOtherIP.Body.String(), `"session_invalid"`) {
		t.Fatalf("expected 401 session_invalid on IP change, got %d %s", wOtherIP.Code, wOtherIP.Body.String())
	}

	// 7. Banning the IP immediately blocks both segment fetch and new joins with 403 Forbidden.
	if err := st.BanIP(context.Background(), "198.51.100.21", "abuse", 0); err != nil {
		t.Fatal(err)
	}
	rBannedSeg := httptest.NewRequest(http.MethodGet, "/api/party/alpha/seg/"+strconv.FormatUint(nextSeq, 10), nil)
	rBannedSeg.RemoteAddr = "127.0.0.1:1234"
	rBannedSeg.Header.Set("X-Real-IP", "198.51.100.21")
	rBannedSeg.Header.Set("X-Party-Session", joined.SID)
	wBannedSeg := httptest.NewRecorder()
	srv.ServeHTTP(wBannedSeg, rBannedSeg)
	if wBannedSeg.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on banned IP segment fetch, got %d", wBannedSeg.Code)
	}

	// 8. Leave cleanly releases session (204).
	rLeave := httptest.NewRequest(http.MethodPost, "/api/party/leave", strings.NewReader(`{"sid":"`+joined.SID+`"}`))
	rLeave.RemoteAddr = "127.0.0.1:1234"
	rLeave.Header.Set("X-Real-IP", "198.51.100.21")
	rLeave.Header.Set("Origin", "https://muega.cc")
	rLeave.Header.Set("Content-Type", "application/json")
	wLeave := httptest.NewRecorder()
	srv.ServeHTTP(wLeave, rLeave)
	if wLeave.Code != http.StatusNoContent {
		t.Fatalf("expected 204 on leave, got %d", wLeave.Code)
	}
}

func TestPartyAccurateListenerCountsAndSSEMaxPerIP15(t *testing.T) {
	srv, _, poller, broker, _ := newPartyTestServer(t, false, &stubPartySource{usesTap: true}, nil)

	// Verify SSEMaxPerIP = 15 allows 15 same-IP SSE subscribers and rejects the 16th.
	subs := make([]*sse.Client, 0, 15)
	for i := 0; i < 15; i++ {
		c, err := broker.Subscribe("203.0.113.50")
		if err != nil {
			t.Fatalf("SSE subscribe %d/15 failed: %v", i+1, err)
		}
		subs = append(subs, c)
	}
	if _, err := broker.Subscribe("203.0.113.50"); err != sse.ErrTooManyPerIP {
		t.Fatalf("expected 16th SSE client from same IP to hit ErrTooManyPerIP, got %v", err)
	}
	t.Cleanup(func() {
		for _, c := range subs {
			broker.Unsubscribe(c)
		}
	})
	watcher := subs[0]

	// Seed Icecast with 3 normal listeners on alpha + 1 on beta.
	poller.SetSnapshot(icecast.Snapshot{
		ByStation: map[string]int{"alpha": 3, "beta": 1},
		Total:     4,
	})
	// Drain initial SSE broadcast.
	drainSSE(watcher)

	// Two clients join Party Mode on alpha (opening 1 internal Icecast tap).
	var sid1, sid2 string
	for idx, ip := range []string{"198.51.100.31", "198.51.100.32"} {
		rJoin := httptest.NewRequest(http.MethodPost, "/api/party/alpha/join", strings.NewReader(`{}`))
		rJoin.RemoteAddr = "127.0.0.1:1234"
		rJoin.Header.Set("X-Real-IP", ip)
		rJoin.Header.Set("Origin", "https://muega.cc")
		rJoin.Header.Set("Content-Type", "application/json")
		wJoin := httptest.NewRecorder()
		srv.ServeHTTP(wJoin, rJoin)
		if wJoin.Code != http.StatusOK {
			t.Fatalf("party join %d failed: %d %s", idx, wJoin.Code, wJoin.Body.String())
		}
		var res party.JoinResult
		_ = json.Unmarshal(wJoin.Body.Bytes(), &res)
		if idx == 0 {
			sid1 = res.SID
		} else {
			sid2 = res.SID
		}
	}

	// Icecast now reports 4 on alpha (3 normal + 1 internal Party tap) and 1 on beta.
	// Effective listeners MUST be: alpha = (4 - 1) + 2 = 5, beta = 1, total = 6!
	poller.SetSnapshot(icecast.Snapshot{
		ByStation: map[string]int{"alpha": 4, "beta": 1},
		Total:     5,
	})

	rState := httptest.NewRequest(http.MethodGet, "/api/state", nil)
	wState := httptest.NewRecorder()
	srv.ServeHTTP(wState, rState)
	if wState.Code != http.StatusOK {
		t.Fatalf("GET /api/state failed: %d", wState.Code)
	}
	var stResp stateResponse
	if err := json.Unmarshal(wState.Body.Bytes(), &stResp); err != nil {
		t.Fatal(err)
	}
	if stResp.TotalListeners != 6 || stResp.Stations[0].Listeners != 5 || stResp.Stations[1].Listeners != 1 {
		t.Fatalf("expected effective listeners total=6 alpha=5 beta=1, got total=%d stations=%+v",
			stResp.TotalListeners, stResp.Stations)
	}

	// Drain any earlier events, then have client 1 leave -> SSE MUST immediately broadcast alpha=4, total=5!
	drainSSE(watcher)
	rLeave := httptest.NewRequest(http.MethodPost, "/api/party/leave", strings.NewReader(`{"sid":"`+sid1+`"}`))
	rLeave.RemoteAddr = "127.0.0.1:1234"
	rLeave.Header.Set("X-Real-IP", "198.51.100.31")
	rLeave.Header.Set("Origin", "https://muega.cc")
	rLeave.Header.Set("Content-Type", "application/json")
	wLeave := httptest.NewRecorder()
	srv.ServeHTTP(wLeave, rLeave)
	if wLeave.Code != http.StatusNoContent {
		t.Fatalf("leave failed: %d", wLeave.Code)
	}

	select {
	case ev := <-watcher.Events():
		frame := string(ev)
		if !strings.Contains(frame, "event: listeners") || !strings.Contains(frame, `"alpha":4`) || !strings.Contains(frame, `"total":5`) {
			t.Fatalf("expected adjusted SSE listeners event (alpha=4, total=5), got %q", frame)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for SSE listeners update on party leave")
	}

	// Clean up client 2.
	rLeave2 := httptest.NewRequest(http.MethodPost, "/api/party/leave", strings.NewReader(`{"sid":"`+sid2+`"}`))
	rLeave2.RemoteAddr = "127.0.0.1:1234"
	rLeave2.Header.Set("X-Real-IP", "198.51.100.32")
	rLeave2.Header.Set("Origin", "https://muega.cc")
	rLeave2.Header.Set("Content-Type", "application/json")
	srv.ServeHTTP(httptest.NewRecorder(), rLeave2)
}

func TestPartyMockModeEndToEndWithRealFFmpeg(t *testing.T) {
	ffmpegBin, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg not in PATH; skipping MOCK_MODE real ffmpeg test")
	}
	src, err := party.NewMockOpusSource(ffmpegBin)
	if err != nil {
		t.Fatalf("NewMockOpusSource failed: %v", err)
	}

	srv, _, _, _, _ := newPartyTestServer(t, true, src, nil)

	rJoin := httptest.NewRequest(http.MethodPost, "/api/party/alpha/join", strings.NewReader(`{}`))
	rJoin.RemoteAddr = "127.0.0.1:1234"
	rJoin.Header.Set("Origin", "http://127.0.0.1:3100")
	rJoin.Header.Set("Content-Type", "application/json")
	wJoin := httptest.NewRecorder()
	srv.ServeHTTP(wJoin, rJoin)
	if wJoin.Code != http.StatusOK {
		t.Fatalf("MOCK_MODE party join failed: %d %s", wJoin.Code, wJoin.Body.String())
	}

	var joined party.JoinResult
	if err := json.Unmarshal(wJoin.Body.Bytes(), &joined); err != nil {
		t.Fatal(err)
	}
	if joined.SID == "" || joined.HeadSeq == 0 {
		t.Fatalf("unexpected MOCK_MODE join response: %+v", joined)
	}

	rSeg := httptest.NewRequest(http.MethodGet, "/api/party/alpha/seg/"+strconv.FormatUint(joined.HeadSeq, 10), nil)
	rSeg.RemoteAddr = "127.0.0.1:1234"
	rSeg.Header.Set("X-Party-Session", joined.SID)
	wSeg := httptest.NewRecorder()
	srv.ServeHTTP(wSeg, rSeg)
	if wSeg.Code != http.StatusOK {
		t.Fatalf("MOCK_MODE segment fetch failed: %d %s", wSeg.Code, wSeg.Body.String())
	}

	seg, err := party.DecodeSegmentWire(wSeg.Body.Bytes())
	if err != nil {
		t.Fatalf("decode MOCK_MODE wire segment failed: %v", err)
	}
	if seg.Flags&party.FlagMockMode == 0 {
		t.Fatalf("expected FlagMockMode set in MOCK_MODE segment, flags=%#x", seg.Flags)
	}
	if len(seg.Packets) != party.PacketsPerSegment {
		t.Fatalf("expected %d Opus packets per 500ms segment, got %d", party.PacketsPerSegment, len(seg.Packets))
	}

	// Fetch the next segment via short long-poll and verify sample-anchored 500ms monotonic progression.
	rSeg2 := httptest.NewRequest(http.MethodGet, "/api/party/alpha/seg/"+strconv.FormatUint(seg.Seq+1, 10), nil)
	rSeg2.RemoteAddr = "127.0.0.1:1234"
	rSeg2.Header.Set("X-Party-Session", joined.SID)
	wSeg2 := httptest.NewRecorder()
	srv.ServeHTTP(wSeg2, rSeg2)
	if wSeg2.Code != http.StatusOK {
		t.Fatalf("MOCK_MODE next segment long-poll failed: %d %s", wSeg2.Code, wSeg2.Body.String())
	}
	seg2, err := party.DecodeSegmentWire(wSeg2.Body.Bytes())
	if err != nil {
		t.Fatalf("decode MOCK_MODE wire segment 2 failed: %v", err)
	}
	if seg2.StartSample-seg.StartSample != party.SegmentSamples {
		t.Fatalf("expected %d sample step between segments, got %d", party.SegmentSamples, seg2.StartSample-seg.StartSample)
	}
	deltaMs := seg2.CaptureMonoMs - seg.CaptureMonoMs
	if deltaMs < 499.5 || deltaMs > 500.5 {
		t.Fatalf("expected sample-anchored ~500ms CaptureMonoMs step, got %.4f ms", deltaMs)
	}
}

func drainSSE(c *sse.Client) {
	for {
		select {
		case <-c.Events():
		default:
			return
		}
	}
}
