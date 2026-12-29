package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"radio-api/internal/config"
	"radio-api/internal/extractor"
	"radio-api/internal/icecast"
	"radio-api/internal/metadata"
	"radio-api/internal/mock"
	"radio-api/internal/ntfy"
	"radio-api/internal/party"
	"radio-api/internal/security"
	"radio-api/internal/sse"
	"radio-api/internal/store"
)

const (
	maxPostBodyBytes = 4096 // 4 KiB strict limit on all POST bodies
	// Production CSP mirrored in MOCK_MODE so local browser verification enforces identical rules.
	mockModeCSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; media-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
)

var coverFilenamePattern = regexp.MustCompile(`^[a-f0-9]{16,64}\.webp$`)

// Server wires all HTTP endpoints for radio-api.
type Server struct {
	cfg              *config.Config
	store            *store.Store
	extractor        *extractor.Extractor
	poller           *icecast.Poller
	broker           *sse.Broker
	notifier         *ntfy.Notifier
	partyHub         *party.Hub
	chatLimiter      *security.RateLimiter
	heartLimiter     *security.RateLimiter
	repLimiter       *security.RateLimiter
	partyTimeLimiter *security.RateLimiter
	partyJoinLimiter *security.RateLimiter
	coversDir        string
	frontendRoot     string
	logger           *slog.Logger
	mux              *http.ServeMux

	listenerMu        sync.Mutex
	lastListenersSnap icecast.Snapshot
	hasListenersSnap  bool

	staticETagMu sync.RWMutex
	staticETags  map[string]staticETagEntry
}

type staticETagEntry struct {
	size    int64
	modTime int64
	etag    string
}

// Dependencies holds the collaborators injected into Server.
type Dependencies struct {
	Config           *config.Config
	Store            *store.Store
	Extractor        *extractor.Extractor
	Poller           *icecast.Poller
	Broker           *sse.Broker
	Notifier         *ntfy.Notifier
	PartyHub         *party.Hub
	ChatLimiter      *security.RateLimiter
	HeartLimiter     *security.RateLimiter
	RepLimiter       *security.RateLimiter
	PartyTimeLimiter *security.RateLimiter
	PartyJoinLimiter *security.RateLimiter
	Logger           *slog.Logger
}

// New constructs a Server and registers all routes.
func New(deps Dependencies) (*Server, error) {
	if deps.Config == nil {
		return nil, errors.New("config is required")
	}
	if deps.Store == nil {
		return nil, errors.New("store is required")
	}

	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}

	broker := deps.Broker
	if broker == nil {
		broker = sse.NewBroker(sse.Options{
			MaxPerIP:  deps.Config.SSEMaxPerIP,
			MaxGlobal: deps.Config.SSEMaxGlobal,
			Keepalive: deps.Config.SSEKeepalive,
		})
	}

	chatLim := deps.ChatLimiter
	if chatLim == nil {
		chatLim = security.NewRateLimiter(1.0/3.0, 3, 1.0, 20)
	}
	heartLim := deps.HeartLimiter
	if heartLim == nil {
		heartLim = security.NewRateLimiter(1.0/5.0, 3, 1.0, 20)
	}
	repLim := deps.RepLimiter
	if repLim == nil {
		repLim = security.NewRateLimiter(1.0/60.0, 2, 1.0/60.0, 4)
	}
	partyTimeLim := deps.PartyTimeLimiter
	if partyTimeLim == nil {
		partyTimeLim = security.NewRateLimiter(10.0, 60, 30.0, 120)
	}
	partyJoinLim := deps.PartyJoinLimiter
	if partyJoinLim == nil {
		partyJoinLim = security.NewRateLimiter(2.0, 20, 5.0, 40)
	}

	var coversDir string
	if deps.Config.CacheDir != "" {
		coversDir = filepath.Join(deps.Config.CacheDir, "covers")
	}

	var frontendRoot string
	if deps.Config.FrontendDir != "" {
		if r, err := filepath.EvalSymlinks(deps.Config.FrontendDir); err == nil {
			frontendRoot = filepath.Clean(r)
		} else {
			abs, err := filepath.Abs(deps.Config.FrontendDir)
			if err != nil {
				return nil, fmt.Errorf("resolve frontend dir: %w", err)
			}
			frontendRoot = filepath.Clean(abs)
		}
	}

	s := &Server{
		cfg:              deps.Config,
		store:            deps.Store,
		extractor:        deps.Extractor,
		poller:           deps.Poller,
		broker:           broker,
		notifier:         deps.Notifier,
		partyHub:         deps.PartyHub,
		chatLimiter:      chatLim,
		heartLimiter:     heartLim,
		repLimiter:       repLim,
		partyTimeLimiter: partyTimeLim,
		partyJoinLimiter: partyJoinLim,
		coversDir:        coversDir,
		frontendRoot:     frontendRoot,
		logger:           logger,
		mux:              http.NewServeMux(),
		staticETags:      make(map[string]staticETagEntry),
	}

	if s.poller != nil {
		s.poller.SetOnChange(func(icecast.Snapshot) {
			s.BroadcastListenersIfChanged()
		})
	}
	if s.partyHub != nil {
		s.partyHub.SetOnListenerChange(func() {
			s.BroadcastListenersIfChanged()
			if s.poller != nil {
				s.poller.TriggerPoll()
			}
		})
	}

	s.registerRoutes()
	return s, nil
}

// ServeHTTP dispatches incoming requests.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mux.ServeHTTP(w, r)
}

func (s *Server) registerRoutes() {
	// Health
	s.mux.HandleFunc("GET /healthz", s.handleHealth)

	// Public API
	s.mux.HandleFunc("GET /api/state", s.handleGetState)
	s.mux.HandleFunc("GET /api/events", s.handleEvents)
	s.mux.HandleFunc("POST /api/chat", s.handlePostChat)
	s.mux.HandleFunc("POST /api/hearts", s.handlePostHeart)
	s.mux.HandleFunc("POST /api/report", s.handlePostReport)

	// Opt-in Party Mode API (Opus segmented sync)
	s.mux.HandleFunc("GET /api/party/time", s.handlePartyTime)
	s.mux.HandleFunc("POST /api/party/{station}/join", s.handlePartyJoin)
	s.mux.HandleFunc("POST /api/party/leave", s.handlePartyLeave)
	s.mux.HandleFunc("GET /api/party/{station}/seg/{seq}", s.handlePartySegment)

	// Playlists
	s.mux.HandleFunc("GET /streams.m3u", s.handleStreamsM3U)
	s.mux.HandleFunc("GET /streams.json", s.handleStreamsJSON)

	// Cover art cache
	s.mux.HandleFunc("GET /covers/{filename}", s.handleCover)

	// Internal Liquidsoap API
	s.mux.HandleFunc("GET /api/internal/next/{station}", s.handleInternalNext)
	s.mux.HandleFunc("POST /api/internal/track", s.handleInternalTrack)

	// Admin moderation API (API-only)
	s.mux.HandleFunc("DELETE /api/admin/chat/{id}", s.handleAdminDeleteChat)
	s.mux.HandleFunc("POST /api/admin/chat/clear", s.handleAdminClearChat)
	s.mux.HandleFunc("DELETE /api/admin/chat", s.handleAdminClearChat)
	s.mux.HandleFunc("POST /api/admin/hearts/clear", s.handleAdminClearHearts)
	s.mux.HandleFunc("DELETE /api/admin/hearts", s.handleAdminClearHearts)
	s.mux.HandleFunc("GET /api/admin/bans", s.handleAdminListBans)
	s.mux.HandleFunc("POST /api/admin/bans", s.handleAdminBanIP)
	s.mux.HandleFunc("DELETE /api/admin/bans", s.handleAdminUnbanIP)
	s.mux.HandleFunc("POST /api/admin/unban", s.handleAdminUnbanIP)

	// MOCK_MODE synthetic audio stream endpoint (never exposed in production)
	if s.cfg.MockMode {
		s.mux.HandleFunc("GET /listen/{slug}", s.handleMockListen)
	}

	// Static frontend (directory listings strictly disabled)
	s.mux.HandleFunc("/", s.handleStaticFrontend)
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

type stationStateView struct {
	Slug        string            `json:"slug"`
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Mount       string            `json:"mount"`
	Badge       string            `json:"badge,omitempty"`
	Theme       config.Theme      `json:"theme"`
	Listeners   int               `json:"listeners"`
	NowPlaying  *store.NowPlaying `json:"now_playing"`
}

type stateResponse struct {
	SiteName       string                         `json:"site_name"`
	MockMode       bool                           `json:"mock_mode"`
	TotalListeners int                            `json:"total_listeners"`
	Stations       []stationStateView             `json:"stations"`
	History        map[string][]store.HistoryItem `json:"history"`
	Chat           []store.ChatMessage            `json:"chat"`
	Hearts         []store.HeartItem              `json:"hearts"`
}

// EffectiveListeners returns the accurate listener counts across all stations:
// Icecast listeners minus any active internal Party tap (-1) plus active Party clients.
func (s *Server) EffectiveListeners() icecast.Snapshot {
	snap := icecast.Snapshot{ByStation: make(map[string]int, len(s.cfg.Stations))}
	if s.poller != nil {
		snap = s.poller.Snapshot()
	}
	if snap.ByStation == nil {
		snap.ByStation = make(map[string]int, len(s.cfg.Stations))
	}
	if s.partyHub == nil {
		return snap
	}

	deltas := s.partyHub.ListenerAdjustments()
	total := 0
	for _, st := range s.cfg.Stations {
		count := snap.ByStation[st.Slug]
		if d, ok := deltas[st.Slug]; ok {
			count -= d.InternalIcecastTap
			if count < 0 {
				count = 0
			}
			count += d.PartyClients
		}
		if count < 0 {
			count = 0
		}
		snap.ByStation[st.Slug] = count
		total += count
	}
	snap.Total = total
	return snap
}

// BroadcastListenersIfChanged recomputes effective listener counts and emits an
// SSE "listeners" event whenever the adjusted counts differ from the last broadcast.
func (s *Server) BroadcastListenersIfChanged() {
	if s.broker == nil {
		return
	}
	eff := s.EffectiveListeners()

	s.listenerMu.Lock()
	if s.hasListenersSnap && eff.Equal(s.lastListenersSnap) {
		s.listenerMu.Unlock()
		return
	}
	s.lastListenersSnap = eff.Clone()
	s.hasListenersSnap = true
	s.listenerMu.Unlock()

	s.broker.Broadcast("listeners", eff)
}

func (s *Server) handleGetState(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()

	nowPlayingMap, err := s.store.GetAllNowPlaying(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load station state")
		return
	}

	snap := s.EffectiveListeners()

	stations := make([]stationStateView, 0, len(s.cfg.Stations))
	history := make(map[string][]store.HistoryItem, len(s.cfg.Stations))

	for _, st := range s.cfg.Stations {
		stations = append(stations, stationStateView{
			Slug:        st.Slug,
			Name:        st.Name,
			Description: st.Description,
			Mount:       st.Mount,
			Badge:       st.Badge,
			Theme:       st.Theme,
			Listeners:   snap.ByStation[st.Slug],
			NowPlaying:  nowPlayingMap[st.Slug],
		})
		h, err := s.store.GetHistory(ctx, st.Slug, 25)
		if err != nil {
			h = []store.HistoryItem{}
		}
		history[st.Slug] = h
	}

	chat, err := s.store.ListChatMessages(ctx, 100)
	if err != nil {
		chat = []store.ChatMessage{}
	}
	hearts, err := s.store.ListHearts(ctx, 50)
	if err != nil {
		hearts = []store.HeartItem{}
	}

	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, stateResponse{
		SiteName:       s.cfg.SiteName,
		MockMode:       s.cfg.MockMode,
		TotalListeners: snap.Total,
		Stations:       stations,
		History:        history,
		Chat:           chat,
		Hearts:         hearts,
	})
}

func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	clientIP := security.ClientIP(r)
	ipKey, ok := security.NormalizeIPKey(clientIP)
	if !ok {
		ipKey = "unknown"
	}
	if banned, err := s.store.IsIPBanned(r.Context(), ipKey); err == nil && banned {
		writeError(w, http.StatusForbidden, "banned")
		return
	}
	s.broker.ServeHTTP(w, r, ipKey)
}

func (s *Server) handlePostChat(w http.ResponseWriter, r *http.Request) {
	ipKey, ok := s.validatePublicPost(w, r, s.chatLimiter)
	if !ok {
		return
	}

	var req struct {
		Username string `json:"username"`
		Message  string `json:"message"`
		Station  string `json:"station"`
	}
	if !decodeBoundedJSON(w, r, &req) {
		return
	}

	username := metadata.SanitizeSingleLine(req.Username)
	message := metadata.SanitizeSingleLine(req.Message)
	station := strings.ToLower(strings.TrimSpace(req.Station))

	if len([]rune(username)) < 1 || len([]rune(username)) > 24 {
		writeError(w, http.StatusBadRequest, "username must be 1-24 characters")
		return
	}
	if len([]rune(message)) < 1 || len([]rune(message)) > 280 {
		writeError(w, http.StatusBadRequest, "message must be 1-280 characters")
		return
	}
	if station != "" {
		if _, exists := s.cfg.StationBySlug(station); !exists {
			writeError(w, http.StatusBadRequest, "unknown station")
			return
		}
	}

	msg, err := s.store.AddChatMessage(r.Context(), username, message, station, ipKey)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to save message")
		return
	}

	s.broker.Broadcast("chat", msg)
	writeJSON(w, http.StatusCreated, msg)
}

func (s *Server) handlePostHeart(w http.ResponseWriter, r *http.Request) {
	ipKey, ok := s.validatePublicPost(w, r, s.heartLimiter)
	if !ok {
		return
	}

	var req struct {
		Station  string `json:"station"`
		Username string `json:"username"`
	}
	if !decodeBoundedJSON(w, r, &req) {
		return
	}

	st, exists := s.cfg.StationBySlug(req.Station)
	if !exists {
		writeError(w, http.StatusBadRequest, "unknown station")
		return
	}

	username := metadata.SanitizeSingleLine(req.Username)
	if username == "" {
		username = "anon"
	}
	if len([]rune(username)) > 24 {
		writeError(w, http.StatusBadRequest, "username must be at most 24 characters")
		return
	}

	np, err := s.store.GetNowPlaying(r.Context(), st.Slug)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read current track")
		return
	}
	if np == nil || (np.Title == "" && np.Artist == "") {
		writeError(w, http.StatusConflict, "no active track playing on station")
		return
	}

	heart, err := s.store.AddHeart(r.Context(), st.Slug, username, np.Artist, np.Title, ipKey)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to record heart")
		return
	}

	s.broker.Broadcast("heart", heart)
	writeJSON(w, http.StatusCreated, heart)
}

func (s *Server) handlePostReport(w http.ResponseWriter, r *http.Request) {
	ipKey, ok := s.validatePublicPost(w, r, s.repLimiter)
	if !ok {
		return
	}

	var req struct {
		Station          string `json:"station"`
		Reason           string `json:"reason"`
		SuggestedStation string `json:"suggested_station"`
		Note             string `json:"note"`
	}
	if !decodeBoundedJSON(w, r, &req) {
		return
	}

	st, exists := s.cfg.StationBySlug(req.Station)
	if !exists {
		writeError(w, http.StatusBadRequest, "unknown station")
		return
	}

	reason := strings.ToLower(ntfy.StripCRLF(req.Reason))
	note := ntfy.StripCRLF(req.Note)
	if len([]rune(note)) > 200 {
		writeError(w, http.StatusBadRequest, "note must be at most 200 characters")
		return
	}

	var suggestedSlug string
	switch reason {
	case "wrong_station":
		sug, ok := s.cfg.StationBySlug(req.SuggestedStation)
		if !ok {
			writeError(w, http.StatusBadRequest, "wrong_station requires a valid suggested_station")
			return
		}
		if sug.Slug == st.Slug {
			writeError(w, http.StatusBadRequest, "suggested_station must differ from current station")
			return
		}
		suggestedSlug = sug.Slug
	case "offensive":
		// Note is optional (<= 200 chars already checked).
	case "other":
		if len([]rune(note)) == 0 {
			writeError(w, http.StatusBadRequest, "other reason requires a note (1-200 characters)")
			return
		}
	default:
		writeError(w, http.StatusBadRequest, "reason must be one of: wrong_station, offensive, other")
		return
	}

	var artist, title string
	if np, err := s.store.GetNowPlaying(r.Context(), st.Slug); err == nil && np != nil {
		artist = np.Artist
		title = np.Title
	}

	if s.notifier != nil {
		err := s.notifier.Send(r.Context(), ntfy.Report{
			Station:          st.Slug,
			Reason:           reason,
			SuggestedStation: suggestedSlug,
			Note:             note,
			Artist:           artist,
			Title:            title,
			Client:           ipKey,
		})
		if err != nil {
			if errors.Is(err, ntfy.ErrThrottled) {
				writeError(w, http.StatusTooManyRequests, "report notifications are rate limited; try again later")
				return
			}
			if !s.cfg.MockMode {
				s.logger.Warn("failed to deliver ntfy report", "err", err)
				writeError(w, http.StatusBadGateway, "failed to deliver report")
				return
			}
		}
	}

	writeJSON(w, http.StatusAccepted, map[string]string{"status": "reported"})
}

func (s *Server) handlePartyTime(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if s.partyHub == nil {
		writeError(w, http.StatusServiceUnavailable, "party mode unavailable")
		return
	}
	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" && !s.cfg.ValidateOrigin(origin) {
		writeError(w, http.StatusForbidden, "invalid Origin")
		return
	}
	clientIP := security.ClientIP(r)
	ipKey, ok := security.NormalizeIPKey(clientIP)
	if !ok {
		ipKey = "unknown"
	}
	if banned, err := s.store.IsIPBanned(r.Context(), ipKey); err == nil && banned {
		writeError(w, http.StatusForbidden, "banned")
		return
	}
	if s.partyTimeLimiter != nil && !s.partyTimeLimiter.Allow(clientIP) {
		writeError(w, http.StatusTooManyRequests, "rate limit exceeded")
		return
	}
	writeJSON(w, http.StatusOK, s.partyHub.TimeSnapshot())
}

func (s *Server) handlePartyJoin(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if s.partyHub == nil {
		writeError(w, http.StatusServiceUnavailable, "party mode unavailable")
		return
	}
	ipKey, ok := s.validatePublicPost(w, r, s.partyJoinLimiter)
	if !ok {
		return
	}

	var req struct {
		PrevSID string `json:"prev_sid"`
	}
	if !decodeBoundedJSON(w, r, &req) {
		return
	}

	res, err := s.partyHub.Join(r.Context(), r.PathValue("station"), ipKey, req.PrevSID)
	if err != nil {
		switch {
		case errors.Is(err, party.ErrUnknownStation):
			writeError(w, http.StatusNotFound, "unknown station")
		case errors.Is(err, party.ErrTooManyPerIP):
			writeError(w, http.StatusTooManyRequests, "per-IP party listener limit reached")
		case errors.Is(err, party.ErrTooManyGlobal):
			writeError(w, http.StatusServiceUnavailable, "party capacity reached")
		default:
			writeError(w, http.StatusServiceUnavailable, "party stream unavailable; retry shortly")
		}
		return
	}

	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handlePartyLeave(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if s.partyHub == nil {
		writeError(w, http.StatusServiceUnavailable, "party mode unavailable")
		return
	}
	if !s.cfg.ValidateOrigin(r.Header.Get("Origin")) {
		writeError(w, http.StatusForbidden, "invalid or missing Origin")
		return
	}
	if !security.IsJSONContentType(r) {
		writeError(w, http.StatusUnsupportedMediaType, "Content-Type must be application/json")
		return
	}

	var req struct {
		SID string `json:"sid"`
	}
	if !decodeBoundedJSON(w, r, &req) {
		return
	}

	clientIP := security.ClientIP(r)
	ipKey, ok := security.NormalizeIPKey(clientIP)
	if !ok {
		ipKey = "unknown"
	}
	s.partyHub.Leave(req.SID, ipKey)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handlePartySegment(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if s.partyHub == nil {
		writeError(w, http.StatusServiceUnavailable, "party mode unavailable")
		return
	}
	w.Header().Set("X-Party-Epoch-ID", s.partyHub.EpochID())

	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" && !s.cfg.ValidateOrigin(origin) {
		writeError(w, http.StatusForbidden, "invalid Origin")
		return
	}

	clientIP := security.ClientIP(r)
	ipKey, ok := security.NormalizeIPKey(clientIP)
	if !ok {
		ipKey = "unknown"
	}
	if banned, err := s.store.IsIPBanned(r.Context(), ipKey); err == nil && banned {
		writeError(w, http.StatusForbidden, "banned")
		return
	}

	seq, err := strconv.ParseUint(strings.TrimSpace(r.PathValue("seq")), 10, 64)
	if err != nil || seq == 0 {
		writeError(w, http.StatusBadRequest, "invalid segment sequence")
		return
	}

	sid := strings.TrimSpace(r.Header.Get("X-Party-Session"))
	if sid == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{
			"error": "missing party session",
			"code":  "session_invalid",
		})
		return
	}

	seg, status, headSeq, err := s.partyHub.TouchAndGetSegment(r.Context(), r.PathValue("station"), sid, ipKey, seq)
	if headSeq > 0 {
		w.Header().Set("X-Party-Head-Seq", strconv.FormatUint(headSeq, 10))
	}
	if err != nil {
		switch {
		case errors.Is(err, party.ErrUnknownStation):
			writeError(w, http.StatusNotFound, "unknown station")
		case errors.Is(err, party.ErrInvalidSession):
			writeJSON(w, http.StatusUnauthorized, map[string]string{
				"error": "invalid or expired party session",
				"code":  "session_invalid",
			})
		case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
			return
		default:
			writeError(w, http.StatusServiceUnavailable, "party stream unavailable")
		}
		return
	}

	switch status {
	case party.SegFound:
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.Itoa(len(seg.Wire)))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(seg.Wire)
	case party.SegExpired:
		writeJSON(w, http.StatusGone, map[string]any{
			"error":    "segment expired",
			"head_seq": headSeq,
		})
	case party.SegNotYet:
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error":    "segment not yet available",
			"head_seq": headSeq,
		})
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{
			"error":    "segment out of range",
			"head_seq": headSeq,
		})
	}
}

func (s *Server) handleStreamsM3U(w http.ResponseWriter, r *http.Request) {
	host, scheme, ok := s.cfg.ValidateHost(r.Host)
	if !ok {
		writeError(w, http.StatusBadRequest, "untrusted host header")
		return
	}

	var b strings.Builder
	b.WriteString("#EXTM3U\n")
	for _, st := range s.cfg.Stations {
		title := metadata.SanitizeSingleLine(fmt.Sprintf("%s — %s (%s)", s.cfg.SiteName, st.Name, st.Description))
		b.WriteString(fmt.Sprintf("#EXTINF:-1,%s\n", title))
		b.WriteString(fmt.Sprintf("%s://%s%s\n", scheme, host, st.Mount))
	}

	w.Header().Set("Content-Type", "audio/x-mpegurl; charset=utf-8")
	w.Header().Set("Content-Disposition", `inline; filename="streams.m3u"`)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(b.String()))
}

func (s *Server) handleStreamsJSON(w http.ResponseWriter, r *http.Request) {
	host, scheme, ok := s.cfg.ValidateHost(r.Host)
	if !ok {
		writeError(w, http.StatusBadRequest, "untrusted host header")
		return
	}

	type streamEntry struct {
		Slug        string       `json:"slug"`
		Name        string       `json:"name"`
		Description string       `json:"description"`
		URL         string       `json:"url"`
		Badge       string       `json:"badge,omitempty"`
		Theme       config.Theme `json:"theme"`
	}

	out := make([]streamEntry, 0, len(s.cfg.Stations))
	for _, st := range s.cfg.Stations {
		out = append(out, streamEntry{
			Slug:        st.Slug,
			Name:        st.Name,
			Description: st.Description,
			URL:         fmt.Sprintf("%s://%s%s", scheme, host, st.Mount),
			Badge:       st.Badge,
			Theme:       st.Theme,
		})
	}

	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"site_name": s.cfg.SiteName,
		"streams":   out,
	})
}

func (s *Server) handleCover(w http.ResponseWriter, r *http.Request) {
	if s.coversDir == "" {
		http.NotFound(w, r)
		return
	}
	name := r.PathValue("filename")
	if !coverFilenamePattern.MatchString(name) {
		http.NotFound(w, r)
		return
	}

	fullPath := filepath.Join(s.coversDir, name)
	f, err := os.Open(fullPath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		http.NotFound(w, r)
		return
	}

	w.Header().Set("Content-Type", "image/webp")
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, name, fi.ModTime(), f)
}

func (s *Server) handleInternalNext(w http.ResponseWriter, r *http.Request) {
	tok := security.ExtractToken(r, "X-Internal-Token")
	if !security.VerifyToken(s.cfg.InternalAPIToken, tok) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	st, exists := s.cfg.StationBySlug(r.PathValue("station"))
	if !exists {
		writeError(w, http.StatusNotFound, "unknown station")
		return
	}

	ctx := r.Context()
	var track *store.Track
	const maxMissingSkip = 128
	for i := 0; i < maxMissingSkip; i++ {
		cand, err := s.store.NextTrack(ctx, st.Slug)
		if err != nil {
			if errors.Is(err, store.ErrNoTracks) {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			writeError(w, http.StatusInternalServerError, "failed to select next track")
			return
		}
		fi, statErr := os.Stat(cand.AbsPath)
		if statErr != nil || fi.IsDir() || fi.Size() == 0 {
			// Skip missing/removed files and prune stale track row from SQLite.
			_ = s.store.DeleteTrack(ctx, cand.ID)
			continue
		}
		track = cand
		break
	}
	if track == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	// Non-blocking pre-warm of cover art, ffprobe duration, R128 gain & Auto-DJ cue/energy analysis before on_track fires.
	if s.extractor != nil && (track.DurationSec <= 0 || track.CoverHash == "" || track.TrackGainDB == nil || track.CueInSec == nil || track.CueOutSec == nil || track.AnalysisVersion < store.CurrentAnalysisVersion) {
		trCopy := *track
		s.extractor.Enqueue(extractor.Job{
			Track: trCopy,
			OnSuccess: func(res extractor.Result) {
				_ = s.applyTrackEnrichment(trCopy, res)
			},
		})
	}

	var cueIn, cueOut, introSec, outroSec *float64
	if track.AnalysisVersion >= store.CurrentAnalysisVersion {
		cueIn = track.CueInSec
		cueOut = track.CueOutSec
		introSec = track.IntroSec
		outroSec = track.OutroSec
	}
	dj := metadata.ComputeDJAnnotations(
		track.StationSlug,
		track.DurationSec,
		cueIn,
		cueOut,
		introSec,
		outroSec,
	)

	annotated, err := metadata.BuildLiquidsoapAnnotateWithDJ(
		track.ID,
		track.StationSlug,
		track.RelPath,
		track.Artist,
		track.Title,
		track.Album,
		track.TrackGainDB,
		&dj,
		track.AbsPath,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to format track annotation")
		return
	}

	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(annotated))
}

func (s *Server) handleInternalTrack(w http.ResponseWriter, r *http.Request) {
	tok := security.ExtractToken(r, "X-Internal-Token")
	if !security.VerifyToken(s.cfg.InternalAPIToken, tok) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	if !security.IsJSONContentType(r) {
		writeError(w, http.StatusUnsupportedMediaType, "Content-Type must be application/json")
		return
	}

	var req struct {
		Station     string  `json:"station"`
		TrackID     int64   `json:"track_id"`
		Filename    string  `json:"filename"`
		RelPath     string  `json:"rel_path"`
		Artist      string  `json:"artist"`
		Title       string  `json:"title"`
		Album       string  `json:"album"`
		Duration    float64 `json:"duration"`
		EffDuration float64 `json:"eff_duration"`
	}
	if !decodeBoundedJSON(w, r, &req) {
		return
	}

	st, exists := s.cfg.StationBySlug(req.Station)
	if !exists {
		writeError(w, http.StatusNotFound, "unknown station")
		return
	}

	req.Artist = metadata.SanitizeSingleLine(req.Artist)
	req.Title = metadata.SanitizeSingleLine(req.Title)
	req.Album = metadata.SanitizeSingleLine(req.Album)
	req.Filename = strings.TrimSpace(req.Filename)
	req.RelPath = strings.TrimSpace(req.RelPath)

	// Ignore silent fallback (mksafe) events carrying empty metadata.
	if req.TrackID <= 0 && req.Filename == "" && req.RelPath == "" && req.Artist == "" && req.Title == "" {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	ctx := r.Context()
	var dbTrack *store.Track
	if req.TrackID > 0 {
		if t, err := s.store.GetTrackByID(ctx, req.TrackID); err == nil && t.StationSlug == st.Slug {
			dbTrack = t
		}
	}
	if dbTrack == nil && (req.Filename != "" || req.RelPath != "") {
		if t, err := s.store.GetTrackByPath(ctx, st.Slug, req.Filename, req.RelPath); err == nil {
			dbTrack = t
		}
	}

	var fallback metadata.TrackMeta
	switch {
	case dbTrack != nil:
		fallback = metadata.TrackMeta{
			Artist: dbTrack.Artist,
			Title:  dbTrack.Title,
			Album:  dbTrack.Album,
		}
	case req.RelPath != "":
		fallback = metadata.FromPath(req.RelPath)
	case req.Filename != "":
		fallback = metadata.FromPath(filepath.Base(req.Filename))
	default:
		fallback = metadata.TrackMeta{Artist: "Unknown Artist", Title: "Untitled Track"}
	}

	merged := metadata.Merge(metadata.TrackMeta{
		Artist: req.Artist,
		Title:  req.Title,
		Album:  req.Album,
	}, fallback)

	duration := req.EffDuration
	if duration <= 0 {
		duration = req.Duration
	}
	if duration <= 0 && dbTrack != nil && dbTrack.DurationSec > 0 {
		dj := metadata.ComputeDJAnnotations(
			dbTrack.StationSlug,
			dbTrack.DurationSec,
			dbTrack.CueInSec,
			dbTrack.CueOutSec,
			dbTrack.IntroSec,
			dbTrack.OutroSec,
		)
		if dj.EffectiveDuration > 0 {
			duration = dj.EffectiveDuration
		} else {
			duration = dbTrack.DurationSec
		}
	}

	cover := ""
	if dbTrack != nil && dbTrack.CoverHash != "" {
		cover = "/covers/" + dbTrack.CoverHash + ".webp"
	}

	var trackID int64
	if dbTrack != nil {
		trackID = dbTrack.ID
	}

	now := time.Now().UTC()
	np, hist, err := s.store.SetNowPlaying(ctx, store.NowPlaying{
		TrackID:     trackID,
		StationSlug: st.Slug,
		Artist:      merged.Artist,
		Title:       merged.Title,
		Album:       merged.Album,
		Cover:       cover,
		Duration:    duration,
		StartedAt:   now.Format(time.RFC3339),
		StartedAtMs: now.UnixMilli(),
	}, true)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update now playing")
		return
	}

	s.broker.Broadcast("track", map[string]any{
		"station":     st.Slug,
		"now_playing": np,
		"history":     hist,
	})

	// If cover or duration wasn't ready yet, extract asynchronously and broadcast enrichment.
	if s.extractor != nil && dbTrack != nil && (duration <= 0 || cover == "" || dbTrack.AnalysisVersion < store.CurrentAnalysisVersion) {
		trCopy := *dbTrack
		stationSlug := st.Slug
		s.extractor.Enqueue(extractor.Job{
			Track: trCopy,
			OnSuccess: func(res extractor.Result) {
				if err := s.applyTrackEnrichment(trCopy, res); err == nil {
					if updated, err := s.store.GetNowPlaying(context.Background(), stationSlug); err == nil && updated != nil && updated.TrackID == trCopy.ID {
						s.broker.Broadcast("track", map[string]any{
							"station":     stationSlug,
							"now_playing": updated,
						})
					}
				}
			},
		})
	}

	writeJSON(w, http.StatusOK, np)
}

func (s *Server) applyTrackEnrichment(tr store.Track, res extractor.Result) error {
	fallback := metadata.FromPath(tr.RelPath)
	merged := metadata.Merge(metadata.TrackMeta{
		Artist: res.Artist,
		Title:  res.Title,
		Album:  res.Album,
	}, fallback)
	var analysis *store.TrackAnalysis
	if res.CueInSec != nil || res.CueOutSec != nil || res.Energy != nil || res.BPM != nil || res.CamelotKey != "" || res.AnalysisVersion > 0 {
		analysis = &store.TrackAnalysis{
			CueInSec:        res.CueInSec,
			CueOutSec:       res.CueOutSec,
			IntroSec:        res.IntroSec,
			OutroSec:        res.OutroSec,
			Energy:          res.Energy,
			BPM:             res.BPM,
			CamelotKey:      res.CamelotKey,
			AnalysisVersion: res.AnalysisVersion,
		}
	}
	return s.store.UpdateTrackEnrichmentWithAnalysis(
		context.Background(),
		res.TrackID,
		merged.Artist,
		merged.Title,
		merged.Album,
		res.DurationSec,
		res.CoverHash,
		res.TrackGainDB,
		analysis,
	)
}

func (s *Server) handleAdminDeleteChat(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "invalid chat message id")
		return
	}
	deleted, err := s.store.DeleteChatMessage(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to delete message")
		return
	}
	if !deleted {
		writeError(w, http.StatusNotFound, "message not found")
		return
	}
	s.broker.Broadcast("chat_delete", map[string]int64{"id": id})
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}

func (s *Server) handleAdminClearChat(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	if err := s.store.ClearChat(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to clear chat")
		return
	}
	s.broker.Broadcast("chat_clear", map[string]bool{"cleared": true})
	writeJSON(w, http.StatusOK, map[string]bool{"cleared": true})
}

func (s *Server) handleAdminClearHearts(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	if err := s.store.ClearHearts(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to clear hearts")
		return
	}
	s.broker.Broadcast("hearts_clear", map[string]bool{"cleared": true})
	writeJSON(w, http.StatusOK, map[string]bool{"cleared": true})
}

func (s *Server) handleAdminListBans(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	bans, err := s.store.ListBans(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list bans")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bans": bans})
}

func (s *Server) handleAdminBanIP(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	if !security.IsJSONContentType(r) {
		writeError(w, http.StatusUnsupportedMediaType, "Content-Type must be application/json")
		return
	}
	var req struct {
		IP              string `json:"ip"`
		Reason          string `json:"reason"`
		DurationMinutes int64  `json:"duration_minutes"`
	}
	if !decodeBoundedJSON(w, r, &req) {
		return
	}
	ipKey, ok := security.NormalizeIPKey(req.IP)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid ip address")
		return
	}
	var expiresAt int64
	if req.DurationMinutes > 0 {
		expiresAt = time.Now().UTC().Add(time.Duration(req.DurationMinutes) * time.Minute).Unix()
	}
	reason := metadata.SanitizeSingleLine(req.Reason)
	if len([]rune(reason)) > 200 {
		reason = string([]rune(reason)[:200])
	}
	if err := s.store.BanIP(r.Context(), ipKey, reason, expiresAt); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to ban ip")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"banned": true,
		"ip_key": ipKey,
		"reason": reason,
	})
}

func (s *Server) handleAdminUnbanIP(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	rawIP := strings.TrimSpace(r.URL.Query().Get("ip"))
	if rawIP == "" {
		if !security.IsJSONContentType(r) {
			writeError(w, http.StatusBadRequest, "provide ?ip= query parameter or JSON body with ip")
			return
		}
		var req struct {
			IP string `json:"ip"`
		}
		if !decodeBoundedJSON(w, r, &req) {
			return
		}
		rawIP = strings.TrimSpace(req.IP)
	}
	ipKey, ok := security.NormalizeIPKey(rawIP)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid ip address")
		return
	}
	removed, err := s.store.UnbanIP(r.Context(), ipKey)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to unban ip")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"unbanned": removed,
		"ip_key":   ipKey,
	})
}

func (s *Server) handleMockListen(w http.ResponseWriter, r *http.Request) {
	slug := strings.ToLower(strings.TrimSpace(r.PathValue("slug")))
	idx := -1
	for i, st := range s.cfg.Stations {
		if st.Slug == slug {
			idx = i
			break
		}
	}
	if idx < 0 {
		http.NotFound(w, r)
		return
	}
	mock.ServeMockAudioStream(w, r, idx)
}

// handleStaticFrontend serves static frontend files from --frontend-dir with
// directory listings strictly disabled (404 for directories without index.html).
func (s *Server) handleStaticFrontend(w http.ResponseWriter, r *http.Request) {
	if s.frontendRoot == "" {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	reqPath := r.URL.Path
	if strings.HasPrefix(reqPath, "/api/") || reqPath == "/api" || strings.HasPrefix(reqPath, "/covers/") {
		http.NotFound(w, r)
		return
	}

	clean := path.Clean("/" + reqPath)
	rel := strings.TrimPrefix(clean, "/")

	// Block dotfiles and any suspicious segments.
	if rel != "" {
		for _, seg := range strings.Split(rel, "/") {
			if seg == "" || seg == "." || seg == ".." || strings.HasPrefix(seg, ".") {
				http.NotFound(w, r)
				return
			}
		}
	}

	target := s.frontendRoot
	if rel != "" {
		target = filepath.Join(s.frontendRoot, filepath.FromSlash(rel))
	}

	info, err := os.Stat(target)
	if err != nil {
		http.NotFound(w, r)
		return
	}

	if info.IsDir() {
		indexPath := filepath.Join(target, "index.html")
		idxInfo, err := os.Stat(indexPath)
		if err != nil || idxInfo.IsDir() {
			// Directory listings are strictly disabled.
			http.NotFound(w, r)
			return
		}
		target = indexPath
	}

	// Verify resolved symlinks remain inside frontendRoot.
	resolvedTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	relResolved, err := filepath.Rel(s.frontendRoot, resolvedTarget)
	if err != nil || relResolved == ".." || strings.HasPrefix(relResolved, ".."+string(filepath.Separator)) || filepath.IsAbs(relResolved) {
		http.NotFound(w, r)
		return
	}

	f, err := os.Open(resolvedTarget)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		http.NotFound(w, r)
		return
	}

	etag, err := s.staticFileETag(resolvedTarget, fi, f)
	if err != nil {
		http.Error(w, "failed to read static asset", http.StatusInternalServerError)
		return
	}

	relSlash := filepath.ToSlash(relResolved)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("ETag", etag)
	switch {
	case relSlash == "sw.js":
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Service-Worker-Allowed", "/")
	case relSlash == "manifest.json":
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
	case strings.HasPrefix(relSlash, "icons/") ||
		strings.HasPrefix(relSlash, "assets/") ||
		strings.HasPrefix(relSlash, "vendor/") ||
		relSlash == "favicon.ico":
		w.Header().Set("Cache-Control", "public, max-age=604800")
	default:
		w.Header().Set("Cache-Control", "no-cache")
	}
	if s.cfg.MockMode {
		w.Header().Set("Content-Security-Policy", mockModeCSP)
	}

	// Nix store files have canonical mtime=1 (1970-01-01T00:00:01Z), which breaks
	// If-Modified-Since revalidation across deploys. Omit Last-Modified in that case
	// and rely strictly on our deterministic content SHA-256 ETag.
	modTime := fi.ModTime()
	if modTime.Unix() <= 1 {
		modTime = time.Time{}
	}
	http.ServeContent(w, r, fi.Name(), modTime, f)
}

func (s *Server) staticFileETag(resolvedPath string, fi os.FileInfo, f *os.File) (string, error) {
	size := fi.Size()
	modNano := fi.ModTime().UnixNano()

	s.staticETagMu.RLock()
	if entry, ok := s.staticETags[resolvedPath]; ok && entry.size == size && entry.modTime == modNano {
		s.staticETagMu.RUnlock()
		return entry.etag, nil
	}
	s.staticETagMu.RUnlock()

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	etag := fmt.Sprintf("\"%s\"", hex.EncodeToString(h.Sum(nil))[:24])

	s.staticETagMu.Lock()
	s.staticETags[resolvedPath] = staticETagEntry{
		size:    size,
		modTime: modNano,
		etag:    etag,
	}
	s.staticETagMu.Unlock()
	return etag, nil
}

func (s *Server) validatePublicPost(w http.ResponseWriter, r *http.Request, limiter *security.RateLimiter) (string, bool) {
	if !s.cfg.ValidateOrigin(r.Header.Get("Origin")) {
		writeError(w, http.StatusForbidden, "invalid or missing Origin")
		return "", false
	}
	if !security.IsJSONContentType(r) {
		writeError(w, http.StatusUnsupportedMediaType, "Content-Type must be application/json")
		return "", false
	}

	clientIP := security.ClientIP(r)
	ipKey, ok := security.NormalizeIPKey(clientIP)
	if !ok {
		ipKey = "unknown"
	}

	if banned, err := s.store.IsIPBanned(r.Context(), ipKey); err == nil && banned {
		writeError(w, http.StatusForbidden, "banned")
		return "", false
	}

	if limiter != nil && !limiter.Allow(clientIP) {
		writeError(w, http.StatusTooManyRequests, "rate limit exceeded")
		return "", false
	}

	return ipKey, true
}

func (s *Server) requireAdmin(w http.ResponseWriter, r *http.Request) bool {
	w.Header().Set("Cache-Control", "no-store")
	tok := security.ExtractToken(r, "X-Admin-Token")
	if !security.VerifyToken(s.cfg.AdminToken, tok) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return false
	}
	return true
}

func decodeBoundedJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxPostBodyBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "request body exceeds 4 KiB limit")
			return false
		}
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return false
	}
	// Ensure no trailing junk after first JSON object.
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		writeError(w, http.StatusBadRequest, "unexpected trailing JSON data")
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}
