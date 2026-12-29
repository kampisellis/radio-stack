package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"radio-api/internal/config"
	"radio-api/internal/icecast"
	"radio-api/internal/mock"
	"radio-api/internal/ntfy"
	"radio-api/internal/party"
	"radio-api/internal/security"
	"radio-api/internal/sse"
	"radio-api/internal/store"
)

func newTestEnv(t *testing.T, mockMode bool, frontendDir string, ntfyEndpoint string) (*Server, *store.Store, *sse.Broker) {
	t.Helper()
	tmp := t.TempDir()

	cfg := &config.Config{
		SiteName: "unit test radio",
		Stations: []config.Station{
			{
				Slug:        "alpha",
				Name:        "ALPHA",
				Description: "Test Alpha Stream",
				Mount:       "/listen/alpha",
				Theme: config.Theme{
					Accent:   "#ff2a2a",
					Bg:       "#000000",
					MenuBg:   "#1a0000",
					MenuText: "#ff2a2a",
				},
			},
			{
				Slug:        "beta",
				Name:        "BETA",
				Description: "Test Beta Stream",
				Mount:       "/listen/beta",
				Badge:       "NEW",
				Theme: config.Theme{
					Accent:   "#8cff00",
					Bg:       "#000800",
					MenuBg:   "#8cff00",
					MenuText: "#000000",
				},
			},
		},
		AllowedHosts:     []string{"radio.unit.test", "lan.unit.test"},
		StateDir:         tmp,
		CacheDir:         tmp,
		FrontendDir:      frontendDir,
		InternalAPIToken: "internal-secret-token",
		AdminToken:       "admin-secret-token",
		MockMode:         mockMode,
		SSEKeepalive:     50 * time.Millisecond,
	}
	if err := cfg.NormalizeAndValidate(); err != nil {
		t.Fatalf("NormalizeAndValidate failed: %v", err)
	}

	st, err := store.Open(filepath.Join(tmp, "radio.db"))
	if err != nil {
		t.Fatalf("store.Open failed: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	broker := sse.NewBroker(sse.Options{
		MaxPerIP:  5,
		MaxGlobal: 50,
		Keepalive: 50 * time.Millisecond,
	})
	poller := icecast.NewPoller("", cfg.Stations, nil)

	var notifier *ntfy.Notifier
	if ntfyEndpoint != "" {
		notifier = ntfy.New(ntfyEndpoint, 5*time.Minute)
	}

	if mockMode {
		if err := mock.Seed(context.Background(), st, poller, cfg.Stations); err != nil {
			t.Fatalf("mock.Seed failed: %v", err)
		}
	}

	srv, err := New(Dependencies{
		Config:       cfg,
		Store:        st,
		Poller:       poller,
		Broker:       broker,
		Notifier:     notifier,
		ChatLimiter:  security.NewRateLimiter(10, 10, 50, 50),
		HeartLimiter: security.NewRateLimiter(10, 10, 50, 50),
		RepLimiter:   security.NewRateLimiter(10, 10, 50, 50),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}
	return srv, st, broker
}

func TestGetStateExposesConfigSiteNameAndStationThemes(t *testing.T) {
	srv, _, _ := newTestEnv(t, false, "", "")

	req := httptest.NewRequest(http.MethodGet, "/api/state", nil)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	var body struct {
		SiteName string `json:"site_name"`
		Stations []struct {
			Slug        string       `json:"slug"`
			Name        string       `json:"name"`
			Description string       `json:"description"`
			Mount       string       `json:"mount"`
			Badge       string       `json:"badge"`
			Theme       config.Theme `json:"theme"`
		} `json:"stations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal state failed: %v", err)
	}
	if body.SiteName != "unit test radio" {
		t.Fatalf("expected configured site_name 'unit test radio', got %q", body.SiteName)
	}
	if len(body.Stations) != 2 || body.Stations[0].Theme.Accent != "#ff2a2a" || body.Stations[1].Theme.MenuBg != "#8cff00" {
		t.Fatalf("unexpected stations in /api/state: %+v", body.Stations)
	}
	if body.Stations[0].Badge != "" || body.Stations[1].Badge != "NEW" {
		t.Fatalf("expected alpha badge '' and beta badge 'NEW', got %q and %q", body.Stations[0].Badge, body.Stations[1].Badge)
	}
	if strings.Contains(rec.Body.String(), `"slug":"alpha","name":"ALPHA","description":"Test Alpha Stream","mount":"/listen/alpha","badge"`) {
		t.Fatalf("expected empty badge to be omitted via omitempty: %s", rec.Body.String())
	}
}

func TestInternalNext204AnnotatedAndTrackLifecycle(t *testing.T) {
	srv, st, broker := newTestEnv(t, false, "", "")

	// 1. Unauthorized without token.
	rUnauth := httptest.NewRequest(http.MethodGet, "/api/internal/next/alpha", nil)
	wUnauth := httptest.NewRecorder()
	srv.ServeHTTP(wUnauth, rUnauth)
	if wUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", wUnauth.Code)
	}

	// 2. Empty station -> 204 No Content.
	rEmpty := httptest.NewRequest(http.MethodGet, "/api/internal/next/alpha", nil)
	rEmpty.Header.Set("Authorization", "Bearer internal-secret-token")
	wEmpty := httptest.NewRecorder()
	srv.ServeHTTP(wEmpty, rEmpty)
	if wEmpty.Code != http.StatusNoContent {
		t.Fatalf("expected 204 for empty station, got %d", wEmpty.Code)
	}

	// 3. Seed track into SQLite (backed by a real temp file so os.Stat succeeds)
	// and call /api/internal/next/alpha -> returns annotate URI with liq_normalize_track_gain, does NOT update now_playing!
	realFile := filepath.Join(t.TempDir(), "01.mp3")
	if err := os.WriteFile(realFile, []byte("fake-mp3-data"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := st.SyncStationTracks(context.Background(), "alpha", []store.ScannedTrackInput{
		{
			RelPath:  "Album/01.mp3",
			AbsPath:  realFile,
			FileSize: 13,
			ModTime:  1000,
			Artist:   "Band One",
			Title:    "Song One",
			Album:    "Album One",
		},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tracks, _ := st.ListStationTracks(context.Background(), "alpha")
	gain := -3.80
	_ = st.UpdateTrackEnrichment(context.Background(), tracks[0].ID, "", "", "", 212.5, "abcdef0123456789", &gain)

	rNext := httptest.NewRequest(http.MethodGet, "/api/internal/next/alpha", nil)
	rNext.Header.Set("Authorization", "Bearer internal-secret-token")
	wNext := httptest.NewRecorder()
	srv.ServeHTTP(wNext, rNext)
	if wNext.Code != http.StatusOK {
		t.Fatalf("expected 200 from next, got %d: %s", wNext.Code, wNext.Body.String())
	}
	annotated := wNext.Body.String()
	if !strings.HasPrefix(annotated, "annotate:") || !strings.HasSuffix(annotated, ":"+realFile) {
		t.Fatalf("unexpected annotated URI: %q", annotated)
	}
	if !strings.Contains(annotated, `liq_normalize_track_gain="-3.80 dB"`) {
		t.Fatalf("expected liq_normalize_track_gain in annotated URI: %q", annotated)
	}

	// Verify /next did NOT touch now_playing or play_history.
	if np, _ := st.GetNowPlaying(context.Background(), "alpha"); np != nil {
		t.Fatalf("GET /next must NOT update now_playing; got %+v", np)
	}

	// 4. Empty silence metadata POST /api/internal/track -> 204 No Content.
	rSilent := httptest.NewRequest(http.MethodPost, "/api/internal/track", strings.NewReader(`{"station":"alpha"}`))
	rSilent.Header.Set("Authorization", "Bearer internal-secret-token")
	rSilent.Header.Set("Content-Type", "application/json")
	wSilent := httptest.NewRecorder()
	srv.ServeHTTP(wSilent, rSilent)
	if wSilent.Code != http.StatusNoContent {
		t.Fatalf("expected 204 for empty silent metadata, got %d", wSilent.Code)
	}

	// 5. Real POST /api/internal/track updates now_playing (backfilling cached duration + cover) and broadcasts SSE!
	sub, err := broker.Subscribe("127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Unsubscribe(sub)

	payload, _ := json.Marshal(map[string]any{
		"station":  "alpha",
		"track_id": tracks[0].ID,
		"filename": realFile,
	})
	rTrack := httptest.NewRequest(http.MethodPost, "/api/internal/track", bytes.NewReader(payload))
	rTrack.Header.Set("Authorization", "Bearer internal-secret-token")
	rTrack.Header.Set("Content-Type", "application/json")
	wTrack := httptest.NewRecorder()
	srv.ServeHTTP(wTrack, rTrack)
	if wTrack.Code != http.StatusOK {
		t.Fatalf("expected 200 from /track, got %d: %s", wTrack.Code, wTrack.Body.String())
	}

	np, err := st.GetNowPlaying(context.Background(), "alpha")
	if err != nil || np == nil {
		t.Fatalf("expected now_playing updated, got np=%+v err=%v", np, err)
	}
	if np.Duration != 212.5 || np.Cover != "/covers/abcdef0123456789.webp" || np.Artist != "Band One" {
		t.Fatalf("unexpected now_playing values: %+v", np)
	}

	select {
	case ev := <-sub.Events():
		if !strings.Contains(string(ev), "event: track") {
			t.Fatalf("expected SSE track event, got %q", string(ev))
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for SSE track broadcast")
	}
}

func TestStaticFrontendDisablesDirectoryListings(t *testing.T) {
	frontDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(frontDir, "index.html"), []byte("<h1>Radio</h1>"), 0o644); err != nil {
		t.Fatal(err)
	}
	jsDir := filepath.Join(frontDir, "js")
	if err := os.MkdirAll(jsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(jsDir, "main.js"), []byte("console.log('ok');"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(frontDir, ".env"), []byte("SECRET=1"), 0o600); err != nil {
		t.Fatal(err)
	}
	robotsBody := "User-agent: *\nDisallow: /listen/\nDisallow: /api/\n\nUser-agent: GPTBot\nDisallow: /\n"
	if err := os.WriteFile(filepath.Join(frontDir, "robots.txt"), []byte(robotsBody), 0o644); err != nil {
		t.Fatal(err)
	}

	srv, _, _ := newTestEnv(t, false, frontDir, "")

	// Root "/" serves index.html.
	rRoot := httptest.NewRequest(http.MethodGet, "/", nil)
	wRoot := httptest.NewRecorder()
	srv.ServeHTTP(wRoot, rRoot)
	if wRoot.Code != http.StatusOK || !strings.Contains(wRoot.Body.String(), "<h1>Radio</h1>") {
		t.Fatalf("expected index.html at /, got %d %q", wRoot.Code, wRoot.Body.String())
	}

	// /robots.txt serves cleanly with 200 OK and text/plain.
	rRobots := httptest.NewRequest(http.MethodGet, "/robots.txt", nil)
	wRobots := httptest.NewRecorder()
	srv.ServeHTTP(wRobots, rRobots)
	if wRobots.Code != http.StatusOK {
		t.Fatalf("expected 200 for /robots.txt, got %d", wRobots.Code)
	}
	if ct := wRobots.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/plain") {
		t.Fatalf("expected text/plain Content-Type for /robots.txt, got %q", ct)
	}
	if got := wRobots.Body.String(); !strings.Contains(got, "Disallow: /listen/") || !strings.Contains(got, "Disallow: /api/") || !strings.Contains(got, "User-agent: GPTBot") {
		t.Fatalf("unexpected /robots.txt body: %q", got)
	}

	// Regular static asset works.
	rJS := httptest.NewRequest(http.MethodGet, "/js/main.js", nil)
	wJS := httptest.NewRecorder()
	srv.ServeHTTP(wJS, rJS)
	if wJS.Code != http.StatusOK || !strings.Contains(wJS.Body.String(), "console.log") {
		t.Fatalf("expected /js/main.js to serve, got %d", wJS.Code)
	}

	// Subdirectory without index.html MUST return 404 (no directory listing!).
	for _, dirPath := range []string{"/js/", "/js"} {
		rDir := httptest.NewRequest(http.MethodGet, dirPath, nil)
		wDir := httptest.NewRecorder()
		srv.ServeHTTP(wDir, rDir)
		if wDir.Code != http.StatusNotFound {
			t.Fatalf("directory %q must return 404 (directory listings disabled), got %d body=%q", dirPath, wDir.Code, wDir.Body.String())
		}
	}

	// Dotfile blocked.
	rDot := httptest.NewRequest(http.MethodGet, "/.env", nil)
	wDot := httptest.NewRecorder()
	srv.ServeHTTP(wDot, rDot)
	if wDot.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for dotfile, got %d", wDot.Code)
	}

	// Production mode leaves CSP to Caddy (no duplicate header from radio-api).
	if got := wRoot.Header().Get("Content-Security-Policy"); got != "" {
		t.Fatalf("expected empty CSP in non-mock mode, got %q", got)
	}

	// MOCK_MODE emits the exact production CSP (with 'wasm-unsafe-eval', no unsafe-inline/unsafe-eval).
	mockSrv, _, _ := newTestEnv(t, true, frontDir, "")
	rMock := httptest.NewRequest(http.MethodGet, "/", nil)
	wMock := httptest.NewRecorder()
	mockSrv.ServeHTTP(wMock, rMock)
	if wMock.Code != http.StatusOK {
		t.Fatalf("expected 200 in mock mode, got %d", wMock.Code)
	}
	wantCSP := "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; media-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
	if got := wMock.Header().Get("Content-Security-Policy"); got != wantCSP {
		t.Fatalf("expected MOCK_MODE CSP %q, got %q", wantCSP, got)
	}
}

func TestMockModeLocalhostOriginHostAndStreams(t *testing.T) {
	srv, _, _ := newTestEnv(t, true, "", "")

	// Chat works from http://127.0.0.1:3100 in MOCK_MODE.
	rChat := httptest.NewRequest(http.MethodPost, "/api/chat", strings.NewReader(`{"username":"tester","message":"hello local","station":"alpha"}`))
	rChat.RemoteAddr = "127.0.0.1:45678"
	rChat.Header.Set("Origin", "http://127.0.0.1:3100")
	rChat.Header.Set("Content-Type", "application/json")
	wChat := httptest.NewRecorder()
	srv.ServeHTTP(wChat, rChat)
	if wChat.Code != http.StatusCreated {
		t.Fatalf("expected 201 in MOCK_MODE chat from 127.0.0.1, got %d: %s", wChat.Code, wChat.Body.String())
	}

	// Hearts work from http://localhost:3100 in MOCK_MODE.
	rHeart := httptest.NewRequest(http.MethodPost, "/api/hearts", strings.NewReader(`{"station":"alpha","username":"tester"}`))
	rHeart.RemoteAddr = "127.0.0.1:45678"
	rHeart.Header.Set("Origin", "http://localhost:3100")
	rHeart.Header.Set("Content-Type", "application/json")
	wHeart := httptest.NewRecorder()
	srv.ServeHTTP(wHeart, rHeart)
	if wHeart.Code != http.StatusCreated {
		t.Fatalf("expected 201 in MOCK_MODE heart from localhost, got %d: %s", wHeart.Code, wHeart.Body.String())
	}

	// /streams.m3u allows 127.0.0.1:3100 with http:// in MOCK_MODE.
	rM3U := httptest.NewRequest(http.MethodGet, "/streams.m3u", nil)
	rM3U.Host = "127.0.0.1:3100"
	wM3U := httptest.NewRecorder()
	srv.ServeHTTP(wM3U, rM3U)
	if wM3U.Code != http.StatusOK || !strings.Contains(wM3U.Body.String(), "http://127.0.0.1:3100/listen/alpha") {
		t.Fatalf("unexpected MOCK_MODE m3u response: %d %q", wM3U.Code, wM3U.Body.String())
	}

	// /streams.json allows localhost:3100 with http:// in MOCK_MODE.
	rJSON := httptest.NewRequest(http.MethodGet, "/streams.json", nil)
	rJSON.Host = "localhost:3100"
	wJSON := httptest.NewRecorder()
	srv.ServeHTTP(wJSON, rJSON)
	if wJSON.Code != http.StatusOK || !strings.Contains(wJSON.Body.String(), "http://localhost:3100/listen/alpha") {
		t.Fatalf("unexpected MOCK_MODE streams.json: %d %q", wJSON.Code, wJSON.Body.String())
	}
}

func TestProductionPlaylistsEnforceHTTPSAndHostAllowlist(t *testing.T) {
	srv, _, _ := newTestEnv(t, false, "", "")

	// Allowed host gets explicit https://.
	rOK := httptest.NewRequest(http.MethodGet, "/streams.m3u", nil)
	rOK.Host = "radio.unit.test"
	wOK := httptest.NewRecorder()
	srv.ServeHTTP(wOK, rOK)
	if wOK.Code != http.StatusOK || !strings.Contains(wOK.Body.String(), "https://radio.unit.test/listen/alpha") {
		t.Fatalf("expected https URL for allowlisted host, got %d %q", wOK.Code, wOK.Body.String())
	}

	// Untrusted host and localhost rejected in production.
	for _, badHost := range []string{"evil.example.com", "localhost:3100", "127.0.0.1:3100"} {
		rBad := httptest.NewRequest(http.MethodGet, "/streams.m3u", nil)
		rBad.Host = badHost
		wBad := httptest.NewRecorder()
		srv.ServeHTTP(wBad, rBad)
		if wBad.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for untrusted Host %q, got %d", badHost, wBad.Code)
		}
	}
}

func TestProductionMuegaDomainHostAllowlistAndOrigin(t *testing.T) {
	tmp := t.TempDir()
	cfg := &config.Config{
		SiteName: "radio muega",
		Stations: []config.Station{
			{
				Slug:        "riot",
				Name:        "RIOT",
				Description: "Punk & Hard Rock",
				Mount:       "/listen/riot",
			},
		},
		AllowedHosts:     []string{"muega.cc", "radio.kampisellis.com"},
		StateDir:         tmp,
		CacheDir:         tmp,
		InternalAPIToken: "internal-secret-token",
		AdminToken:       "admin-secret-token",
		MockMode:         false,
	}
	if err := cfg.NormalizeAndValidate(); err != nil {
		t.Fatalf("NormalizeAndValidate failed: %v", err)
	}
	st, err := store.Open(filepath.Join(tmp, "radio.db"))
	if err != nil {
		t.Fatalf("store.Open failed: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	srv, err := New(Dependencies{
		Config:      cfg,
		Store:       st,
		ChatLimiter: security.NewRateLimiter(10, 10, 50, 50),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}

	for _, allowed := range []string{"muega.cc", "radio.kampisellis.com"} {
		req := httptest.NewRequest(http.MethodGet, "/streams.m3u", nil)
		req.Host = allowed
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		wantURL := "https://" + allowed + "/listen/riot"
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), wantURL) {
			t.Fatalf("expected 200 with %q for host %q, got %d %q", wantURL, allowed, rec.Code, rec.Body.String())
		}
	}

	for _, rejected := range []string{"radio.ikampi.dev", "evil.muega.cc", "localhost:3100"} {
		req := httptest.NewRequest(http.MethodGet, "/streams.json", nil)
		req.Host = rejected
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for untrusted host %q, got %d", rejected, rec.Code)
		}
	}

	// Origin check accepts https://muega.cc and rejects spoofed port or old domain.
	rGood := httptest.NewRequest(http.MethodPost, "/api/chat", strings.NewReader(`{"username":"dj","message":"hi","station":"riot"}`))
	rGood.RemoteAddr = "127.0.0.1:4321"
	rGood.Header.Set("X-Real-IP", "203.0.113.5")
	rGood.Header.Set("Origin", "https://muega.cc")
	rGood.Header.Set("Content-Type", "application/json")
	wGood := httptest.NewRecorder()
	srv.ServeHTTP(wGood, rGood)
	if wGood.Code != http.StatusCreated {
		t.Fatalf("expected 201 for Origin https://muega.cc, got %d: %s", wGood.Code, wGood.Body.String())
	}

	for _, badOrigin := range []string{"http://muega.cc", "https://muega.cc:8443", "https://radio.ikampi.dev"} {
		rBad := httptest.NewRequest(http.MethodPost, "/api/chat", strings.NewReader(`{"username":"dj","message":"hi","station":"riot"}`))
		rBad.RemoteAddr = "127.0.0.1:4321"
		rBad.Header.Set("X-Real-IP", "203.0.113.5")
		rBad.Header.Set("Origin", badOrigin)
		rBad.Header.Set("Content-Type", "application/json")
		wBad := httptest.NewRecorder()
		srv.ServeHTTP(wBad, rBad)
		if wBad.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for Origin %q, got %d", badOrigin, wBad.Code)
		}
	}
}

func TestPostMaxBytes4KiBAndAdminModerationAndIPv6Ban(t *testing.T) {
	var ntfyHits int
	ntfySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ntfyHits++
		_, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer ntfySrv.Close()

	srv, _, _ := newTestEnv(t, false, "", ntfySrv.URL+"/radio-reports")

	// Oversized (> 4 KiB) POST body rejected with 413.
	bigMsg := `{"username":"u","message":"` + strings.Repeat("a", 5000) + `"}`
	rBig := httptest.NewRequest(http.MethodPost, "/api/chat", strings.NewReader(bigMsg))
	rBig.RemoteAddr = "127.0.0.1:1234"
	rBig.Header.Set("X-Real-IP", "2001:db8:aaaa:bbbb::1")
	rBig.Header.Set("Origin", "https://radio.unit.test")
	rBig.Header.Set("Content-Type", "application/json")
	wBig := httptest.NewRecorder()
	srv.ServeHTTP(wBig, rBig)
	if wBig.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for >4KiB body, got %d: %s", wBig.Code, wBig.Body.String())
	}

	// Post a valid chat message from IPv6 client.
	rChat := httptest.NewRequest(http.MethodPost, "/api/chat", strings.NewReader(`{"username":"v6user","message":"hi","station":"alpha"}`))
	rChat.RemoteAddr = "127.0.0.1:1234"
	rChat.Header.Set("X-Real-IP", "2001:db8:aaaa:bbbb::1")
	rChat.Header.Set("Origin", "https://radio.unit.test")
	rChat.Header.Set("Content-Type", "application/json")
	wChat := httptest.NewRecorder()
	srv.ServeHTTP(wChat, rChat)
	if wChat.Code != http.StatusCreated {
		t.Fatalf("expected 201 chat, got %d: %s", wChat.Code, wChat.Body.String())
	}
	var created store.ChatMessage
	_ = json.Unmarshal(wChat.Body.Bytes(), &created)

	// Admin deletes single chat message.
	rDel := httptest.NewRequest(http.MethodDelete, "/api/admin/chat/1", nil)
	rDel.Header.Set("Authorization", "Bearer admin-secret-token")
	wDel := httptest.NewRecorder()
	srv.ServeHTTP(wDel, rDel)
	if wDel.Code != http.StatusOK {
		t.Fatalf("expected 200 admin delete chat, got %d: %s", wDel.Code, wDel.Body.String())
	}

	// Admin bans IPv6 address -> normalized to /64.
	rBan := httptest.NewRequest(http.MethodPost, "/api/admin/bans", strings.NewReader(`{"ip":"2001:db8:aaaa:bbbb::1","reason":"spam"}`))
	rBan.Header.Set("Authorization", "Bearer admin-secret-token")
	rBan.Header.Set("Content-Type", "application/json")
	wBan := httptest.NewRecorder()
	srv.ServeHTTP(wBan, rBan)
	if wBan.Code != http.StatusCreated || !strings.Contains(wBan.Body.String(), "2001:db8:aaaa:bbbb::/64") {
		t.Fatalf("expected 201 with /64 normalized ban, got %d: %s", wBan.Code, wBan.Body.String())
	}

	// Another address inside the same IPv6 /64 is now blocked (403).
	rBlocked := httptest.NewRequest(http.MethodPost, "/api/chat", strings.NewReader(`{"username":"v6user","message":"hi again"}`))
	rBlocked.RemoteAddr = "127.0.0.1:1234"
	rBlocked.Header.Set("X-Real-IP", "2001:db8:aaaa:bbbb::9999")
	rBlocked.Header.Set("Origin", "https://radio.unit.test")
	rBlocked.Header.Set("Content-Type", "application/json")
	wBlocked := httptest.NewRecorder()
	srv.ServeHTTP(wBlocked, rBlocked)
	if wBlocked.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for banned IPv6 /64 subnet, got %d", wBlocked.Code)
	}

	// Admin unbans the /64.
	rUnban := httptest.NewRequest(http.MethodDelete, "/api/admin/bans?ip=2001:db8:aaaa:bbbb::9999", nil)
	rUnban.Header.Set("Authorization", "Bearer admin-secret-token")
	wUnban := httptest.NewRecorder()
	srv.ServeHTTP(wUnban, rUnban)
	if wUnban.Code != http.StatusOK || !strings.Contains(wUnban.Body.String(), `"unbanned":true`) {
		t.Fatalf("expected unbanned=true, got %d: %s", wUnban.Code, wUnban.Body.String())
	}

	// Report endpoint hits ntfy once and throttles immediate second report with 429.
	rRep1 := httptest.NewRequest(http.MethodPost, "/api/report", strings.NewReader(`{"station":"alpha","reason":"offensive"}`))
	rRep1.RemoteAddr = "127.0.0.1:1234"
	rRep1.Header.Set("X-Real-IP", "198.51.100.7")
	rRep1.Header.Set("Origin", "https://radio.unit.test")
	rRep1.Header.Set("Content-Type", "application/json")
	wRep1 := httptest.NewRecorder()
	srv.ServeHTTP(wRep1, rRep1)
	if wRep1.Code != http.StatusAccepted || ntfyHits != 1 {
		t.Fatalf("expected 202 and 1 ntfy hit, got %d hits=%d body=%s", wRep1.Code, ntfyHits, wRep1.Body.String())
	}

	rRep2 := httptest.NewRequest(http.MethodPost, "/api/report", strings.NewReader(`{"station":"alpha","reason":"other","note":"glitched audio"}`))
	rRep2.RemoteAddr = "127.0.0.1:1234"
	rRep2.Header.Set("X-Real-IP", "198.51.100.8")
	rRep2.Header.Set("Origin", "https://radio.unit.test")
	rRep2.Header.Set("Content-Type", "application/json")
	wRep2 := httptest.NewRecorder()
	srv.ServeHTTP(wRep2, rRep2)
	if wRep2.Code != http.StatusTooManyRequests || ntfyHits != 1 {
		t.Fatalf("expected 429 on throttled report, got %d hits=%d", wRep2.Code, ntfyHits)
	}
}

func TestInternalNextSkipsMissingFilesAndReturns204WhenAllMissing(t *testing.T) {
	srv, st, _ := newTestEnv(t, false, "", "")
	tmp := t.TempDir()

	existingFile := filepath.Join(tmp, "exists.mp3")
	if err := os.WriteFile(existingFile, []byte("audio-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	missingFile := filepath.Join(tmp, "deleted-from-nas.mp3")

	_, err := st.SyncStationTracks(context.Background(), "alpha", []store.ScannedTrackInput{
		{RelPath: "missing.mp3", AbsPath: missingFile, FileSize: 100, ModTime: 1000, Artist: "Gone", Title: "Deleted"},
		{RelPath: "exists.mp3", AbsPath: existingFile, FileSize: 11, ModTime: 1000, Artist: "Alive", Title: "Present"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Next must skip the missing file (even if drawn first) and return existingFile.
	r1 := httptest.NewRequest(http.MethodGet, "/api/internal/next/alpha", nil)
	r1.Header.Set("Authorization", "Bearer internal-secret-token")
	w1 := httptest.NewRecorder()
	srv.ServeHTTP(w1, r1)
	if w1.Code != http.StatusOK || !strings.HasSuffix(w1.Body.String(), ":"+existingFile) {
		t.Fatalf("expected existingFile after skipping missing file, got %d %q", w1.Code, w1.Body.String())
	}

	// Now delete existingFile too -> next must skip stale rows and return 204 No Content.
	if err := os.Remove(existingFile); err != nil {
		t.Fatal(err)
	}
	r2 := httptest.NewRequest(http.MethodGet, "/api/internal/next/alpha", nil)
	r2.Header.Set("Authorization", "Bearer internal-secret-token")
	w2 := httptest.NewRecorder()
	srv.ServeHTTP(w2, r2)
	if w2.Code != http.StatusNoContent {
		t.Fatalf("expected 204 when all tracked files are missing on disk, got %d %q", w2.Code, w2.Body.String())
	}
}

func TestReportStructuredReasons(t *testing.T) {
	var lastBody string
	ntfySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		lastBody = string(b)
		w.WriteHeader(http.StatusOK)
	}))
	defer ntfySrv.Close()

	sendReport := func(t *testing.T, body string) *httptest.ResponseRecorder {
		t.Helper()
		srv, _, _ := newTestEnv(t, false, "", ntfySrv.URL+"/radio-reports")
		req := httptest.NewRequest(http.MethodPost, "/api/report", strings.NewReader(body))
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("X-Real-IP", "198.51.100.10")
		req.Header.Set("Origin", "https://radio.unit.test")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec
	}

	// 1. wrong_station with valid suggested_station -> 202 + includes suggested station in ntfy body.
	w1 := sendReport(t, `{"station":"alpha","reason":"wrong_station","suggested_station":"beta"}`)
	if w1.Code != http.StatusAccepted || !strings.Contains(lastBody, "Suggested station: beta") {
		t.Fatalf("expected 202 with suggested station in ntfy, got %d body=%q ntfy=%q", w1.Code, w1.Body.String(), lastBody)
	}

	// wrong_station without suggested_station or with same station -> 400.
	if w := sendReport(t, `{"station":"alpha","reason":"wrong_station"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for wrong_station missing suggested_station, got %d", w.Code)
	}
	if w := sendReport(t, `{"station":"alpha","reason":"wrong_station","suggested_station":"alpha"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for wrong_station with same station, got %d", w.Code)
	}

	// 2. offensive -> 202.
	if w := sendReport(t, `{"station":"alpha","reason":"offensive"}`); w.Code != http.StatusAccepted {
		t.Fatalf("expected 202 for offensive, got %d", w.Code)
	}

	// 3. other with note <= 200 chars -> 202; empty or > 200 chars -> 400.
	ok200 := strings.Repeat("x", 200)
	if w := sendReport(t, `{"station":"alpha","reason":"other","note":"`+ok200+`"}`); w.Code != http.StatusAccepted {
		t.Fatalf("expected 202 for other with 200-char note, got %d", w.Code)
	}
	if w := sendReport(t, `{"station":"alpha","reason":"other"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for other with empty note, got %d", w.Code)
	}
	tooLong := strings.Repeat("x", 201)
	if w := sendReport(t, `{"station":"alpha","reason":"other","note":"`+tooLong+`"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for other with 201-char note, got %d", w.Code)
	}

	// 4. Unknown reason -> 400.
	if w := sendReport(t, `{"station":"alpha","reason":"random_reason"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unknown reason, got %d", w.Code)
	}
}

func TestAdminClearHearts(t *testing.T) {
	srv, st, broker := newTestEnv(t, false, "", "")
	ctx := context.Background()

	// Seed station deck, now_playing, play_history, chat, and hearts.
	if _, err := st.SyncStationTracks(ctx, "alpha", []store.ScannedTrackInput{
		{RelPath: "01.mp3", AbsPath: "/radio/alpha/01.mp3", FileSize: 128, ModTime: 1000, Artist: "Band One", Title: "Song One"},
		{RelPath: "02.mp3", AbsPath: "/radio/alpha/02.mp3", FileSize: 128, ModTime: 1000, Artist: "Band Two", Title: "Song Two"},
		{RelPath: "03.mp3", AbsPath: "/radio/alpha/03.mp3", FileSize: 128, ModTime: 1000, Artist: "Band Three", Title: "Song Three"},
	}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.NextTrack(ctx, "alpha"); err != nil {
		t.Fatal(err)
	}
	deckBefore, err := st.DeckTrackIDs(ctx, "alpha")
	if err != nil || len(deckBefore) != 2 {
		t.Fatalf("expected 2 remaining deck entries, got %v err=%v", deckBefore, err)
	}
	if _, _, err := st.SetNowPlaying(ctx, store.NowPlaying{
		StationSlug: "alpha",
		Artist:      "Band One",
		Title:       "Song One",
		Duration:    200,
	}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AddChatMessage(ctx, "tester", "pre-launch test msg", "alpha", "198.51.100.1"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AddHeart(ctx, "alpha", "tester", "Band One", "Song One", "198.51.100.1"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AddHeart(ctx, "alpha", "anon", "Band Two", "Song Two", "198.51.100.2"); err != nil {
		t.Fatal(err)
	}

	// 1. Missing or invalid admin token -> 401 with Cache-Control: no-store, hearts untouched.
	for _, tok := range []string{"", "wrong-token"} {
		req := httptest.NewRequest(http.MethodDelete, "/api/admin/hearts", nil)
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 for token %q, got %d", tok, rec.Code)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("expected Cache-Control: no-store on 401, got %q", cc)
		}
	}
	if hearts, err := st.ListHearts(ctx, 50); err != nil || len(hearts) != 2 {
		t.Fatalf("unauthorized requests must not clear hearts: len=%d err=%v", len(hearts), err)
	}

	// 2. Authorized DELETE /api/admin/hearts clears hearts, sets Cache-Control: no-store,
	//    broadcasts SSE hearts_clear, and preserves chat, history, now_playing & station_decks.
	sub, err := broker.Subscribe("127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Unsubscribe(sub)

	rClearHearts := httptest.NewRequest(http.MethodDelete, "/api/admin/hearts", nil)
	rClearHearts.Header.Set("Authorization", "Bearer admin-secret-token")
	wClearHearts := httptest.NewRecorder()
	srv.ServeHTTP(wClearHearts, rClearHearts)
	if wClearHearts.Code != http.StatusOK {
		t.Fatalf("expected 200 from DELETE /api/admin/hearts, got %d: %s", wClearHearts.Code, wClearHearts.Body.String())
	}
	if cc := wClearHearts.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("expected Cache-Control: no-store on 200, got %q", cc)
	}
	if !strings.Contains(wClearHearts.Body.String(), `"cleared":true`) {
		t.Fatalf("expected {\"cleared\":true}, got %q", wClearHearts.Body.String())
	}

	select {
	case ev := <-sub.Events():
		frame := string(ev)
		if !strings.Contains(frame, "event: hearts_clear\n") || !strings.Contains(frame, `"cleared":true`) {
			t.Fatalf("expected SSE hearts_clear event, got %q", frame)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for SSE hearts_clear broadcast")
	}

	// Verify /api/state reflects empty hearts [] while preserving chat, history, now_playing, and station_decks.
	rState := httptest.NewRequest(http.MethodGet, "/api/state", nil)
	wState := httptest.NewRecorder()
	srv.ServeHTTP(wState, rState)
	if wState.Code != http.StatusOK {
		t.Fatalf("expected 200 from /api/state, got %d", wState.Code)
	}
	if !strings.Contains(wState.Body.String(), `"hearts":[]`) {
		t.Fatalf("expected \"hearts\":[] in /api/state, got %s", wState.Body.String())
	}
	var stResp stateResponse
	if err := json.Unmarshal(wState.Body.Bytes(), &stResp); err != nil {
		t.Fatalf("unmarshal /api/state failed: %v", err)
	}
	if len(stResp.Hearts) != 0 {
		t.Fatalf("expected 0 hearts, got %d", len(stResp.Hearts))
	}
	if len(stResp.Chat) != 1 {
		t.Fatalf("expected chat preserved (1 msg), got %d", len(stResp.Chat))
	}
	if len(stResp.History["alpha"]) != 1 {
		t.Fatalf("expected alpha play_history preserved (1 item), got %d", len(stResp.History["alpha"]))
	}
	if len(stResp.Stations) == 0 || stResp.Stations[0].NowPlaying == nil || stResp.Stations[0].NowPlaying.Title != "Song One" {
		t.Fatalf("expected now_playing preserved, got %+v", stResp.Stations)
	}
	deckAfter, err := st.DeckTrackIDs(ctx, "alpha")
	if err != nil || len(deckAfter) != len(deckBefore) || deckAfter[0] != deckBefore[0] || deckAfter[1] != deckBefore[1] {
		t.Fatalf("expected station_decks untouched: before=%v after=%v err=%v", deckBefore, deckAfter, err)
	}

	// 3. POST /api/admin/hearts/clear alias with X-Admin-Token also clears hearts & emits hearts_clear.
	if _, err := st.AddHeart(ctx, "alpha", "tester2", "Band One", "Song One", "198.51.100.3"); err != nil {
		t.Fatal(err)
	}
	rClearAlias := httptest.NewRequest(http.MethodPost, "/api/admin/hearts/clear", nil)
	rClearAlias.Header.Set("X-Admin-Token", "admin-secret-token")
	wClearAlias := httptest.NewRecorder()
	srv.ServeHTTP(wClearAlias, rClearAlias)
	if wClearAlias.Code != http.StatusOK || wClearAlias.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("expected 200 + no-store from POST /api/admin/hearts/clear, got %d cc=%q", wClearAlias.Code, wClearAlias.Header().Get("Cache-Control"))
	}
	select {
	case ev := <-sub.Events():
		if !strings.Contains(string(ev), "event: hearts_clear\n") {
			t.Fatalf("expected SSE hearts_clear event from alias, got %q", string(ev))
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for SSE hearts_clear from alias")
	}

	// 4. Clearing chat via DELETE /api/admin/chat leaves /api/state with both "chat":[] and "hearts":[],
	//    still preserving history and station_decks.
	rClearChat := httptest.NewRequest(http.MethodDelete, "/api/admin/chat", nil)
	rClearChat.Header.Set("X-Admin-Token", "admin-secret-token")
	wClearChat := httptest.NewRecorder()
	srv.ServeHTTP(wClearChat, rClearChat)
	if wClearChat.Code != http.StatusOK || wClearChat.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("expected 200 + no-store from DELETE /api/admin/chat, got %d", wClearChat.Code)
	}
	select {
	case ev := <-sub.Events():
		if !strings.Contains(string(ev), "event: chat_clear\n") {
			t.Fatalf("expected SSE chat_clear event, got %q", string(ev))
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for SSE chat_clear")
	}

	rState2 := httptest.NewRequest(http.MethodGet, "/api/state", nil)
	wState2 := httptest.NewRecorder()
	srv.ServeHTTP(wState2, rState2)
	if !strings.Contains(wState2.Body.String(), `"chat":[]`) || !strings.Contains(wState2.Body.String(), `"hearts":[]`) {
		t.Fatalf("expected empty chat and hearts in /api/state, got %s", wState2.Body.String())
	}
	if hist, err := st.GetHistory(ctx, "alpha", 10); err != nil || len(hist) != 1 {
		t.Fatalf("expected history still preserved after both clears, got len=%d err=%v", len(hist), err)
	}
}

func TestStaticFrontendETagAndNixEpochMtime(t *testing.T) {
	frontDir := t.TempDir()
	for _, sub := range []string{"js", "icons"} {
		if err := os.MkdirAll(filepath.Join(frontDir, sub), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	nixEpoch := time.Unix(1, 0).UTC() // Canonical Nix store mtime: Thu, 01 Jan 1970 00:00:01 GMT
	writeNixFile := func(rel, content string) {
		p := filepath.Join(frontDir, filepath.FromSlash(rel))
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, nixEpoch, nixEpoch); err != nil {
			t.Fatal(err)
		}
	}

	writeNixFile("index.html", "<!doctype html><html>v1</html>")
	writeNixFile("js/main.js", "console.log('v1');")
	writeNixFile("sw.js", "const CACHE='v1';")
	writeNixFile("manifest.json", `{"name":"radio muega"}`)
	writeNixFile("icons/icon-192.png", "png-bytes-v1")

	srv, _, _ := newTestEnv(t, false, frontDir, "")

	check := func(reqPath, wantCC string) string {
		r := httptest.NewRequest(http.MethodGet, reqPath, nil)
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s: expected 200, got %d", reqPath, w.Code)
		}
		etag := w.Header().Get("ETag")
		if etag == "" || !strings.HasPrefix(etag, `"`) {
			t.Fatalf("GET %s: expected strong ETag, got %q", reqPath, etag)
		}
		if lm := w.Header().Get("Last-Modified"); lm != "" {
			t.Fatalf("GET %s: expected Last-Modified omitted for Nix epoch mtime=1, got %q", reqPath, lm)
		}
		if cc := w.Header().Get("Cache-Control"); cc != wantCC {
			t.Fatalf("GET %s: expected Cache-Control %q, got %q", reqPath, wantCC, cc)
		}

		// Stale If-Modified-Since: 1970-01-01 00:00:01 GMT must NEVER return 304!
		rIMS := httptest.NewRequest(http.MethodGet, reqPath, nil)
		rIMS.Header.Set("If-Modified-Since", "Thu, 01 Jan 1970 00:00:01 GMT")
		wIMS := httptest.NewRecorder()
		srv.ServeHTTP(wIMS, rIMS)
		if wIMS.Code != http.StatusOK {
			t.Fatalf("GET %s with Nix 1970 If-Modified-Since: expected 200, got %d", reqPath, wIMS.Code)
		}

		// Matching If-None-Match returns fast 304 Not Modified.
		rINM := httptest.NewRequest(http.MethodGet, reqPath, nil)
		rINM.Header.Set("If-None-Match", etag)
		wINM := httptest.NewRecorder()
		srv.ServeHTTP(wINM, rINM)
		if wINM.Code != http.StatusNotModified {
			t.Fatalf("GET %s with matching ETag: expected 304, got %d", reqPath, wINM.Code)
		}
		return etag
	}

	etagRootV1 := check("/", "no-cache")
	etagMainV1 := check("/js/main.js", "no-cache")
	etagSWV1 := check("/sw.js", "no-cache")
	_ = check("/manifest.json", "no-cache")
	_ = check("/icons/icon-192.png", "public, max-age=604800")

	// Simulate a new Nix deploy: new frontend store directory with same mtime=1 but updated content.
	frontDirV2 := t.TempDir()
	if err := os.MkdirAll(filepath.Join(frontDirV2, "js"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeNixV2 := func(rel, content string) {
		p := filepath.Join(frontDirV2, filepath.FromSlash(rel))
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, nixEpoch, nixEpoch); err != nil {
			t.Fatal(err)
		}
	}
	writeNixV2("index.html", "<!doctype html><html>v2</html>")
	writeNixV2("js/main.js", "console.log('v2');")
	writeNixV2("sw.js", "const CACHE='v2';")

	srvV2, _, _ := newTestEnv(t, false, frontDirV2, "")
	for _, tc := range []struct {
		path    string
		oldETag string
		want    string
	}{
		{"/", etagRootV1, "v2"},
		{"/js/main.js", etagMainV1, "v2"},
		{"/sw.js", etagSWV1, "v2"},
	} {
		r := httptest.NewRequest(http.MethodGet, tc.path, nil)
		r.Header.Set("If-None-Match", tc.oldETag)
		w := httptest.NewRecorder()
		srvV2.ServeHTTP(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("deploy v2 %s with old ETag: expected 200, got %d", tc.path, w.Code)
		}
		if !strings.Contains(w.Body.String(), tc.want) {
			t.Fatalf("deploy v2 %s body missing %q: %q", tc.path, tc.want, w.Body.String())
		}
		if w.Header().Get("ETag") == tc.oldETag {
			t.Fatalf("deploy v2 %s ETag did not change", tc.path)
		}
	}
}

func TestGracefulShutdownWithActiveSSE(t *testing.T) {
	srv, _, broker := newTestEnv(t, false, "", "")

	rootCtx, cancelRoot := context.WithCancel(context.Background())
	defer cancelRoot()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	httpSrv := &http.Server{
		Handler:     srv,
		BaseContext: func(net.Listener) context.Context { return rootCtx },
	}
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- httpSrv.Serve(ln)
	}()

	// Open a live SSE connection and wait until the initial ": connected" comment arrives.
	resp, err := http.Get("http://" + ln.Addr().String() + "/api/events")
	if err != nil {
		t.Fatalf("GET /api/events failed: %v", err)
	}
	defer resp.Body.Close()
	buf := make([]byte, 32)
	if n, err := resp.Body.Read(buf); err != nil || !strings.Contains(string(buf[:n]), "connected") {
		t.Fatalf("expected initial SSE connected frame, got n=%d err=%v data=%q", n, err, string(buf[:n]))
	}

	// Trigger graceful shutdown sequence identical to main.go.
	start := time.Now()
	cancelRoot()
	broker.Close()
	shutCtx, shutCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer shutCancel()
	if err := httpSrv.Shutdown(shutCtx); err != nil {
		t.Fatalf("graceful Shutdown with active SSE failed: %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("graceful shutdown took too long (%v > 1s)", elapsed)
	}
	if err := <-serveDone; err != nil && err != http.ErrServerClosed {
		t.Fatalf("unexpected Serve error: %v", err)
	}
}

func TestBannedIPBlockedOnEventsAndPartyTime(t *testing.T) {
	tmp := t.TempDir()
	cfg := &config.Config{
		SiteName:         "unit test radio",
		Stations:         []config.Station{{Slug: "alpha", Name: "ALPHA", Mount: "/listen/alpha"}},
		AllowedHosts:     []string{"radio.unit.test"},
		StateDir:         tmp,
		CacheDir:         tmp,
		InternalAPIToken: "internal-secret",
		AdminToken:       "admin-secret",
	}
	if err := cfg.NormalizeAndValidate(); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(filepath.Join(tmp, "radio.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	hub := party.NewHub(party.Options{Stations: cfg.Stations})
	srv, err := New(Dependencies{
		Config:   cfg,
		Store:    st,
		PartyHub: hub,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Ban an IPv6 /64 via store.
	ipKey, ok := security.NormalizeIPKey("2001:db8:feed:cafe::1")
	if !ok {
		t.Fatal("failed to normalize IPv6")
	}
	if err := st.BanIP(context.Background(), ipKey, "abuse", 0); err != nil {
		t.Fatal(err)
	}

	// Different host inside same banned /64 must receive 403 on BOTH /api/events and /api/party/time.
	for _, ep := range []string{"/api/events", "/api/party/time"} {
		req := httptest.NewRequest(http.MethodGet, ep, nil)
		req.RemoteAddr = "127.0.0.1:4444"
		req.Header.Set("X-Real-IP", "2001:db8:feed:cafe::9999")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("GET %s for banned IPv6 /64: expected 403, got %d (%s)", ep, rec.Code, rec.Body.String())
		}
	}

	// Unbanned IP gets 200 on /api/party/time.
	reqOK := httptest.NewRequest(http.MethodGet, "/api/party/time", nil)
	reqOK.RemoteAddr = "127.0.0.1:4444"
	reqOK.Header.Set("X-Real-IP", "203.0.113.55")
	recOK := httptest.NewRecorder()
	srv.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("GET /api/party/time for unbanned IP: expected 200, got %d", recOK.Code)
	}
}
