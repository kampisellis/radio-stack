package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"radio-api/internal/config"
	"radio-api/internal/extractor"
	"radio-api/internal/icecast"
	"radio-api/internal/mock"
	"radio-api/internal/ntfy"
	"radio-api/internal/party"
	"radio-api/internal/scanner"
	"radio-api/internal/server"
	"radio-api/internal/sse"
	"radio-api/internal/store"
)

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := run(logger); err != nil {
		logger.Error("radio-api exited with error", "err", err)
		os.Exit(1)
	}
}

func run(logger *slog.Logger) error {
	var (
		listenAddr          string
		stationsConfigPath  string
		siteNameFlag        string
		allowedHostsFlag    string
		radioDir            string
		stateDir            string
		cacheDir            string
		frontendDir         string
		icecastURL          string
		ntfyURL             string
		ffmpegPath          string
		ffprobePath         string
		internalTokenFile   string
		adminTokenFile      string
		scanInterval        time.Duration
		stabilityAge        time.Duration
		icecastPollInterval time.Duration
		partyMaxPerIP       int
		partyMaxGlobal      int
		mockMode            bool
	)

	flag.StringVar(&listenAddr, "listen", envOrDefault("LISTEN_ADDR", "127.0.0.1:3100"), "HTTP listen address")
	flag.StringVar(&stationsConfigPath, "stations-config", os.Getenv("STATIONS_CONFIG"), "Path to stations.json configuration file")
	flag.StringVar(&siteNameFlag, "site-name", os.Getenv("SITE_NAME"), "Override central radio site_name from stations.json")
	flag.StringVar(&allowedHostsFlag, "allowed-hosts", os.Getenv("ALLOWED_HOSTS"), "Comma-separated list of allowed Host/Origin hostnames")
	flag.StringVar(&radioDir, "radio-dir", os.Getenv("RADIO_DIR"), "Root directory containing per-station audio subdirectories")
	flag.StringVar(&stateDir, "state-dir", firstEnv("STATE_DIR", "STATE_DIRECTORY"), "State directory for SQLite database")
	flag.StringVar(&cacheDir, "cache-dir", firstEnv("CACHE_DIR", "CACHE_DIRECTORY"), "Cache directory for extracted 300x300 WebP covers")
	flag.StringVar(&frontendDir, "frontend-dir", os.Getenv("FRONTEND_DIR"), "Optional static frontend directory to serve (directory listings disabled)")
	flag.StringVar(&icecastURL, "icecast-url", envOrDefault("ICECAST_URL", "http://127.0.0.1:8005/status-json.xsl"), "Icecast status-json.xsl URL")
	flag.StringVar(&ntfyURL, "ntfy-url", envOrDefault("NTFY_URL", "http://127.0.0.1:5055/radio-reports"), "ntfy topic URL for track reports")
	flag.StringVar(&ffmpegPath, "ffmpeg-path", os.Getenv("FFMPEG_PATH"), "Absolute path to ffmpeg binary (optional; resolves from PATH if empty)")
	flag.StringVar(&ffprobePath, "ffprobe-path", os.Getenv("FFPROBE_PATH"), "Absolute path to ffprobe binary (optional; resolves from PATH if empty)")
	flag.StringVar(&internalTokenFile, "internal-token-file", os.Getenv("INTERNAL_TOKEN_FILE"), "Path to file containing INTERNAL_API_TOKEN (overrides $CREDENTIALS_DIRECTORY/internal-token)")
	flag.StringVar(&adminTokenFile, "admin-token-file", os.Getenv("ADMIN_TOKEN_FILE"), "Path to file containing ADMIN_TOKEN (overrides $CREDENTIALS_DIRECTORY/admin-token)")
	flag.DurationVar(&scanInterval, "scan-interval", 2*time.Minute, "Recursive radio directory scan interval")
	flag.DurationVar(&stabilityAge, "stability-age", 10*time.Second, "Minimum file modification age before scanner admits a file")
	flag.DurationVar(&icecastPollInterval, "icecast-poll-interval", 2*time.Second, "Icecast status-json.xsl polling interval")
	flag.IntVar(&partyMaxPerIP, "party-max-per-ip", party.DefaultMaxPerIP, "Maximum concurrent Party Mode sessions per IP (IPv4 or IPv6 /64)")
	flag.IntVar(&partyMaxGlobal, "party-max-global", party.DefaultMaxGlobal, "Maximum concurrent Party Mode sessions globally")
	flag.BoolVar(&mockMode, "mock-mode", envBool("MOCK_MODE"), "Enable MOCK_MODE (local synthetic state + localhost/127.0.0.1 Origin/Host allowlist)")
	flag.Parse()

	if stationsConfigPath == "" {
		return errors.New("--stations-config (or STATIONS_CONFIG) is required")
	}

	sf, err := config.LoadStationsFile(stationsConfigPath)
	if err != nil {
		return err
	}

	siteName := sf.SiteName
	if strings.TrimSpace(siteNameFlag) != "" {
		siteName = strings.TrimSpace(siteNameFlag)
	}

	allowedHosts := append([]string(nil), sf.AllowedHosts...)
	if strings.TrimSpace(allowedHostsFlag) != "" {
		for _, part := range strings.Split(allowedHostsFlag, ",") {
			if p := strings.TrimSpace(part); p != "" {
				allowedHosts = append(allowedHosts, p)
			}
		}
	}

	if stateDir == "" {
		if mockMode {
			tmpDir, err := os.MkdirTemp("", "radio-api-mock-*")
			if err != nil {
				return fmt.Errorf("create mock state dir: %w", err)
			}
			defer os.RemoveAll(tmpDir)
			stateDir = tmpDir
			if cacheDir == "" {
				cacheDir = tmpDir
			}
		} else {
			return errors.New("--state-dir (or STATE_DIRECTORY) is required")
		}
	}

	credsDir := os.Getenv("CREDENTIALS_DIRECTORY")
	internalToken, err := config.ResolveSecret(internalTokenFile, credsDir, "internal-token", "INTERNAL_API_TOKEN")
	if err != nil {
		return fmt.Errorf("load internal token: %w", err)
	}
	adminToken, err := config.ResolveSecret(adminTokenFile, credsDir, "admin-token", "ADMIN_TOKEN")
	if err != nil {
		return fmt.Errorf("load admin token: %w", err)
	}

	cfg := &config.Config{
		ListenAddr:          listenAddr,
		SiteName:            siteName,
		Stations:            sf.Stations,
		AllowedHosts:        allowedHosts,
		RadioDir:            radioDir,
		StateDir:            stateDir,
		CacheDir:            cacheDir,
		FrontendDir:         frontendDir,
		IcecastURL:          icecastURL,
		NtfyURL:             ntfyURL,
		FFmpegPath:          ffmpegPath,
		FFprobePath:         ffprobePath,
		ScanInterval:        scanInterval,
		StabilityAge:        stabilityAge,
		IcecastPollInterval: icecastPollInterval,
		NtfyMinInterval:     5 * time.Minute,
		SSEKeepalive:        15 * time.Second,
		SSEMaxPerIP:         15,
		SSEMaxGlobal:        100,
		PartyMaxPerIP:       partyMaxPerIP,
		PartyMaxGlobal:      partyMaxGlobal,
		InternalAPIToken:    internalToken,
		AdminToken:          adminToken,
		MockMode:            mockMode,
	}
	if err := cfg.NormalizeAndValidate(); err != nil {
		return fmt.Errorf("invalid configuration: %w", err)
	}

	dbPath := filepath.Join(cfg.StateDir, "radio.db")
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()

	broker := sse.NewBroker(sse.Options{
		MaxPerIP:  cfg.SSEMaxPerIP,
		MaxGlobal: cfg.SSEMaxGlobal,
		Keepalive: cfg.SSEKeepalive,
	})

	poller := icecast.NewPoller(cfg.IcecastURL, cfg.Stations, nil)

	var partySource party.StreamSource
	if cfg.MockMode {
		src, err := party.NewMockOpusSource(cfg.FFmpegPath)
		if err != nil {
			logger.Warn("party mode disabled in MOCK_MODE (ffmpeg unavailable)", "err", err)
		} else {
			partySource = src
		}
	} else {
		src, err := party.NewFFmpegIcecastSource(cfg.FFmpegPath, cfg.IcecastURL)
		if err != nil {
			logger.Warn("party mode ingest disabled", "err", err)
		} else {
			partySource = src
		}
	}

	partyHub := party.NewHub(party.Options{
		Stations:  cfg.Stations,
		Source:    partySource,
		MockMode:  cfg.MockMode,
		MaxPerIP:  cfg.PartyMaxPerIP,
		MaxGlobal: cfg.PartyMaxGlobal,
		Logger:    logger,
	})

	var ext *extractor.Extractor
	if cfg.RadioDir != "" {
		ext, err = extractor.New(extractor.Options{
			RadioDir:    cfg.RadioDir,
			CacheDir:    cfg.CacheDir,
			FFmpegPath:  cfg.FFmpegPath,
			FFprobePath: cfg.FFprobePath,
			Workers:     extractor.DefaultWorkers,
		})
		if err != nil {
			return fmt.Errorf("init extractor: %w", err)
		}
	}

	notifier := ntfy.New(cfg.NtfyURL, cfg.NtfyMinInterval)

	sigCtx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	ctx, cancelAll := context.WithCancel(sigCtx)
	defer cancelAll()

	if ext != nil {
		ext.Start(ctx)
		defer ext.Stop()
	}
	partyHub.Start(ctx)
	defer partyHub.Stop()

	var bgWG sync.WaitGroup
	if cfg.MockMode {
		logger.Info("starting in MOCK_MODE", "site_name", cfg.SiteName, "stations", len(cfg.Stations))
		if err := mock.Seed(ctx, st, poller, cfg.Stations); err != nil {
			return fmt.Errorf("seed mock state: %w", err)
		}
	} else {
		if cfg.RadioDir != "" {
			sc := scanner.New(scanner.Options{
				RadioDir:     cfg.RadioDir,
				Stations:     cfg.Stations,
				Store:        st,
				Extractor:    ext,
				StabilityAge: cfg.StabilityAge,
				Logger:       logger,
			})
			bgWG.Add(1)
			go func() {
				defer bgWG.Done()
				sc.RunPeriodic(ctx, cfg.ScanInterval)
			}()
		}
		bgWG.Add(1)
		go func() {
			defer bgWG.Done()
			poller.Run(ctx, cfg.IcecastPollInterval)
		}()
	}

	// Periodic SQLite pruning + hourly orphan cover cache GC.
	slugs := make([]string, 0, len(cfg.Stations))
	for _, station := range cfg.Stations {
		slugs = append(slugs, station.Slug)
	}
	bgWG.Add(1)
	go func() {
		defer bgWG.Done()
		ticker := time.NewTicker(10 * time.Minute)
		defer ticker.Stop()
		ticks := 0
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if err := st.Prune(ctx, slugs); err != nil {
					logger.Warn("periodic sqlite prune failed", "err", err)
				}
				ticks++
				if ext != nil && ticks%6 == 0 {
					if active, err := st.ActiveCoverHashes(ctx); err == nil {
						if removed, gcErr := ext.PruneOrphanCovers(active, 10*time.Minute, time.Now()); gcErr != nil {
							logger.Warn("periodic cover cache gc failed", "err", gcErr)
						} else if removed > 0 {
							logger.Info("periodic cover cache gc completed", "removed", removed, "active", len(active))
						}
					}
				}
			}
		}
	}()

	srvHandler, err := server.New(server.Dependencies{
		Config:    cfg,
		Store:     st,
		Extractor: ext,
		Poller:    poller,
		Broker:    broker,
		Notifier:  notifier,
		PartyHub:  partyHub,
		Logger:    logger,
	})
	if err != nil {
		return err
	}

	httpServer := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           srvHandler,
		BaseContext:       func(net.Listener) context.Context { return ctx },
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 16,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Info("radio-api listening",
			"addr", cfg.ListenAddr,
			"site_name", cfg.SiteName,
			"stations", len(cfg.Stations),
			"frontend_dir", cfg.FrontendDir,
			"mock_mode", cfg.MockMode,
		)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	var runErr error
	select {
	case <-ctx.Done():
		logger.Info("shutting down radio-api")
		broker.Close()
		partyHub.Stop()
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := httpServer.Shutdown(shutCtx); err != nil {
			_ = httpServer.Close()
			runErr = err
		}
		<-errCh
	case err := <-errCh:
		runErr = err
	}

	cancelAll()
	broker.Close()
	partyHub.Stop()
	if ext != nil {
		ext.Stop()
	}
	bgWG.Wait()
	return runErr
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func firstEnv(keys ...string) string {
	for _, k := range keys {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	return ""
}

func envBool(key string) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	return v == "1" || v == "true" || v == "yes"
}
