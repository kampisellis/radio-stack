package scanner

import (
	"context"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"radio-api/internal/config"
	"radio-api/internal/extractor"
	"radio-api/internal/metadata"
	"radio-api/internal/store"
)

// AllowedAudioExtensions is the strict allowlist of supported audio extensions.
var AllowedAudioExtensions = map[string]struct{}{
	".mp3":  {},
	".flac": {},
	".ogg":  {},
	".opus": {},
	".m4a":  {},
	".wav":  {},
}

type fileObservation struct {
	size    int64
	modTime int64
}

// Scanner recursively scans configured station subdirectories under RadioDir,
// enforces strict extension & symlink boundary rules, and performs file stability
// checks before admitting tracks into SQLite.
type Scanner struct {
	radioDir     string
	stations     []config.Station
	store        *store.Store
	extractor    *extractor.Extractor
	stabilityAge time.Duration
	nowFn        func() time.Time
	logger       *slog.Logger

	mu      sync.Mutex
	pending map[string]fileObservation
}

// Options configures a Scanner.
type Options struct {
	RadioDir     string
	Stations     []config.Station
	Store        *store.Store
	Extractor    *extractor.Extractor
	StabilityAge time.Duration
	NowFn        func() time.Time
	Logger       *slog.Logger
}

// New creates a Scanner.
func New(opts Options) *Scanner {
	nowFn := opts.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Scanner{
		radioDir:     opts.RadioDir,
		stations:     opts.Stations,
		store:        opts.Store,
		extractor:    opts.Extractor,
		stabilityAge: opts.StabilityAge,
		nowFn:        nowFn,
		logger:       logger,
		pending:      make(map[string]fileObservation),
	}
}

// ScanAll scans all configured stations once.
func (s *Scanner) ScanAll(ctx context.Context) error {
	if s.radioDir == "" {
		return nil
	}
	for _, st := range s.stations {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := s.ScanStation(ctx, st.Slug); err != nil {
			s.logger.Warn("station scan failed", "station", st.Slug, "err", err)
		}
	}
	return nil
}

// ScanStation scans `<radioDir>/<slug>` recursively and reconciles stable tracks into SQLite.
func (s *Scanner) ScanStation(ctx context.Context, stationSlug string) error {
	stationDir := filepath.Join(s.radioDir, stationSlug)

	info, err := os.Stat(stationDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if !info.IsDir() {
		return nil
	}

	now := s.nowFn()
	seenOnDisk := make(map[string]struct{})
	var stableInputs []store.ScannedTrackInput

	walkErr := filepath.WalkDir(stationDir, func(path string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			return nil
		}

		name := d.Name()
		if path != stationDir && strings.HasPrefix(name, ".") {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}

		ext := strings.ToLower(filepath.Ext(name))
		if _, allowed := AllowedAudioExtensions[ext]; !allowed {
			return nil
		}

		// Ensure symlinks resolve strictly within RadioDir.
		cleanAbs, err := extractor.ValidatePathInRoot(s.radioDir, path)
		if err != nil {
			return nil
		}

		fi, err := os.Stat(cleanAbs)
		if err != nil || fi.IsDir() {
			return nil
		}

		rel, err := filepath.Rel(stationDir, path)
		if err != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		seenOnDisk[rel] = struct{}{}

		// Stability check: ignore 0-byte files, files modified more recently than
		// stabilityAge, or files whose (size, modTime) changed since the last observation.
		if !s.isFileStable(cleanAbs, fi.Size(), fi.ModTime(), now) {
			return nil
		}

		meta := metadata.FromPath(rel)
		stableInputs = append(stableInputs, store.ScannedTrackInput{
			RelPath:  rel,
			AbsPath:  cleanAbs,
			FileSize: fi.Size(),
			ModTime:  fi.ModTime().UnixNano(),
			Artist:   meta.Artist,
			Title:    meta.Title,
			Album:    meta.Album,
		})
		return nil
	})
	if walkErr != nil {
		return walkErr
	}

	// Determine tracks removed from disk (only those genuinely absent from seenOnDisk,
	// so temporarily unstable files are NOT deleted).
	existingTracks, err := s.store.ListStationTracks(ctx, stationSlug)
	if err != nil {
		return err
	}
	var toRemove []string
	for _, t := range existingTracks {
		if _, present := seenOnDisk[t.RelPath]; !present {
			toRemove = append(toRemove, t.RelPath)
		}
	}

	syncRes, err := s.store.SyncStationTracks(ctx, stationSlug, stableInputs, toRemove)
	if err != nil {
		return err
	}

	// Enqueue background cover + duration + acoustic Auto-DJ extraction for newly added/updated tracks,
	// plus a bounded backfill batch for pre-existing library tracks missing v2 acoustic analysis.
	if s.extractor != nil {
		s.enqueueTracks(syncRes.Added)
		s.enqueueTracks(syncRes.Updated)
		s.enqueueBackfillForStation(ctx, stationSlug, 120)
	}

	return nil
}

func (s *Scanner) enqueueTracks(tracks []store.Track) {
	if s.extractor == nil || len(tracks) == 0 {
		return
	}
	for _, tr := range tracks {
		trackCopy := tr
		s.extractor.Enqueue(extractor.Job{
			Track: trackCopy,
			OnSuccess: func(res extractor.Result) {
				fallback := metadata.FromPath(trackCopy.RelPath)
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
				_ = s.store.UpdateTrackEnrichmentWithAnalysis(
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
			},
		})
	}
}

func (s *Scanner) enqueueBackfillForStation(ctx context.Context, stationSlug string, limit int) int {
	if s.extractor == nil {
		return 0
	}
	backfill, err := s.store.ListUnanalyzedTracks(ctx, stationSlug, limit)
	if err != nil || len(backfill) == 0 {
		return 0
	}
	s.enqueueTracks(backfill)
	return len(backfill)
}

func (s *Scanner) enqueueBackfillAll(ctx context.Context, perStation int) int {
	total := 0
	for _, st := range s.stations {
		if ctx.Err() != nil {
			return total
		}
		total += s.enqueueBackfillForStation(ctx, st.Slug, perStation)
	}
	return total
}

func (s *Scanner) isFileStable(absPath string, size int64, modTime, now time.Time) bool {
	if size <= 0 {
		return false
	}
	obs := fileObservation{
		size:    size,
		modTime: modTime.UnixNano(),
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	age := now.Sub(modTime)
	prev, wasPending := s.pending[absPath]

	// File was modified very recently (or mtime is in the future): hold until quiet window passes.
	if s.stabilityAge > 0 && age < s.stabilityAge {
		s.pending[absPath] = obs
		return false
	}

	// If previously marked pending and size/mtime changed since last check, it's still changing.
	if wasPending && prev != obs {
		s.pending[absPath] = obs
		return false
	}

	delete(s.pending, absPath)
	return true
}

// RunPeriodic starts the periodic background scanner loop until ctx is canceled.
// While unanalyzed tracks remain, a polite 45s backfill tick keeps the bounded 2-worker
// extractor queue fed until 100% of the library is analyzed, then drops to zero idle work.
func (s *Scanner) RunPeriodic(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = 2 * time.Minute
	}
	_ = s.ScanAll(ctx)

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	backfillTicker := time.NewTicker(45 * time.Second)
	defer backfillTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_ = s.ScanAll(ctx)
		case <-backfillTicker.C:
			_ = s.enqueueBackfillAll(ctx, 64)
		}
	}
}
