package extractor

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"radio-api/internal/metadata"
	"radio-api/internal/store"
)

const (
	DefaultWorkers          = 2
	DefaultQueueSize        = 256
	DefaultCmdTimeout       = 10 * time.Second
	DefaultR128Timeout      = 30 * time.Second
	TargetLUFS              = -18.0
	MaxAbsTrackGainDB       = 20.0
	maxNegativeCacheEntries = 4096
	missingCoverTTL         = 6 * time.Hour
)

var analysisBackoffSchedule = []time.Duration{
	5 * time.Minute,
	15 * time.Minute,
	1 * time.Hour,
	6 * time.Hour,
	24 * time.Hour,
}

var (
	eburIntegratedRe = regexp.MustCompile(`(?m)^\s*I:\s*(-?\d+(?:\.\d+)?)\s*LUFS\s*$`)
	eburLRARe        = regexp.MustCompile(`(?m)^\s*LRA:\s*(-?\d+(?:\.\d+)?)\s*LU\s*$`)
	eburFrameRe      = regexp.MustCompile(`t:\s*(\d+(?:\.\d+)?)\s+.*?M:\s*(-?\d+(?:\.\d+)?)`)
)

var (
	ErrPathOutsideRoot = errors.New("path resolves outside radio root directory")
	ErrBinaryNotFound  = errors.New("binary not configured or not found")
)

var fallbackImageExts = map[string]struct{}{
	".jpg":  {},
	".jpeg": {},
	".png":  {},
	".webp": {},
}

var fallbackBaseNames = []string{"cover", "folder", "front"}

// ProbeResult holds duration and tags returned by ffprobe.
type ProbeResult struct {
	DurationSec float64
	Artist      string
	Title       string
	Album       string
	BPM         *float64
	CamelotKey  string
}

// AcousticAnalysis holds single-pass loudness, cue, intro/outro, and energy measurements.
type AcousticAnalysis struct {
	IntegratedLUFS float64
	TrackGainDB    float64
	CueInSec       float64
	CueOutSec      float64
	IntroSec       float64
	OutroSec       float64
	Energy         float64
	FramesParsed   int
}

// Result holds the full enrichment result for a track.
type Result struct {
	TrackID         int64
	DurationSec     float64
	Artist          string
	Title           string
	Album           string
	CoverHash       string
	TrackGainDB     *float64
	CueInSec        *float64
	CueOutSec       *float64
	IntroSec        *float64
	OutroSec        *float64
	Energy          *float64
	BPM             *float64
	CamelotKey      string
	AnalysisVersion int
}

// Job represents a single track enrichment job for the bounded worker pool.
type Job struct {
	Track     store.Track
	OnSuccess func(Result)
}

// Extractor runs hardened, bounded ffmpeg/ffprobe media extraction.
type Extractor struct {
	radioRoot       string
	coversDir       string
	ffmpegBin       string
	ffprobeBin      string
	cmdTimeout      time.Duration
	workers         int
	nowFn           func() time.Time
	jobs            chan Job
	mu              sync.Mutex
	inFlight        map[string]struct{}
	coverFlight     map[string]*coverFlightEntry
	analysisBackoff map[string]backoffEntry
	missingCover    map[string]missingCoverEntry
	wg              sync.WaitGroup
	cancel          context.CancelFunc
	started         bool
}

type backoffEntry struct {
	failures  int
	nextRetry time.Time
}

type missingCoverEntry struct {
	expiresAt  time.Time
	dirModTime int64
}

type coverFlightEntry struct {
	done chan struct{}
	hash string
	err  error
}

// Options configures an Extractor instance.
type Options struct {
	RadioDir    string
	CacheDir    string
	FFmpegPath  string
	FFprobePath string
	Workers     int
	QueueSize   int
	CmdTimeout  time.Duration
	NowFn       func() time.Time
}

// New creates an Extractor after validating binary paths and ensuring the covers cache directory exists.
func New(opts Options) (*Extractor, error) {
	if opts.FFmpegPath != "" && !filepath.IsAbs(opts.FFmpegPath) {
		return nil, fmt.Errorf("ffmpeg path must be absolute: %q", opts.FFmpegPath)
	}
	if opts.FFprobePath != "" && !filepath.IsAbs(opts.FFprobePath) {
		return nil, fmt.Errorf("ffprobe path must be absolute: %q", opts.FFprobePath)
	}

	ffmpegBin := opts.FFmpegPath
	if ffmpegBin == "" {
		if p, err := exec.LookPath("ffmpeg"); err == nil {
			ffmpegBin = p
		}
	}
	ffprobeBin := opts.FFprobePath
	if ffprobeBin == "" {
		if p, err := exec.LookPath("ffprobe"); err == nil {
			ffprobeBin = p
		}
	}

	var resolvedRoot string
	if opts.RadioDir != "" {
		if r, err := filepath.EvalSymlinks(opts.RadioDir); err == nil {
			resolvedRoot = filepath.Clean(r)
		} else {
			abs, err := filepath.Abs(opts.RadioDir)
			if err != nil {
				return nil, fmt.Errorf("resolve radio dir: %w", err)
			}
			resolvedRoot = filepath.Clean(abs)
		}
	}

	var coversDir string
	if opts.CacheDir != "" {
		coversDir = filepath.Join(opts.CacheDir, "covers")
		if err := os.MkdirAll(coversDir, 0o750); err != nil {
			return nil, fmt.Errorf("create covers cache dir: %w", err)
		}
	}

	workers := opts.Workers
	if workers <= 0 {
		workers = DefaultWorkers
	}
	if workers > DefaultWorkers {
		workers = DefaultWorkers
	}

	qSize := opts.QueueSize
	if qSize <= 0 {
		qSize = DefaultQueueSize
	}

	timeout := opts.CmdTimeout
	if timeout <= 0 {
		timeout = DefaultCmdTimeout
	}

	nowFn := opts.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}

	return &Extractor{
		radioRoot:       resolvedRoot,
		coversDir:       coversDir,
		ffmpegBin:       ffmpegBin,
		ffprobeBin:      ffprobeBin,
		cmdTimeout:      timeout,
		workers:         workers,
		nowFn:           nowFn,
		jobs:            make(chan Job, qSize),
		inFlight:        make(map[string]struct{}),
		coverFlight:     make(map[string]*coverFlightEntry),
		analysisBackoff: make(map[string]backoffEntry),
		missingCover:    make(map[string]missingCoverEntry),
	}, nil
}

// Start launches the bounded worker pool goroutines (max 2).
func (e *Extractor) Start(ctx context.Context) {
	e.mu.Lock()
	if e.started {
		e.mu.Unlock()
		return
	}
	wCtx, cancel := context.WithCancel(ctx)
	e.cancel = cancel
	e.started = true
	e.mu.Unlock()

	for i := 0; i < e.workers; i++ {
		e.wg.Add(1)
		go e.workerLoop(wCtx)
	}
}

// Stop stops the worker pool and waits for active workers to finish.
func (e *Extractor) Stop() {
	e.mu.Lock()
	cancel := e.cancel
	e.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	e.wg.Wait()
}

func trackCacheKey(tr store.Track) string {
	return fmt.Sprintf("%d:%d:%d", tr.ID, tr.FileSize, tr.ModTime)
}

func dirModTimeNano(absPath string) int64 {
	if absPath == "" {
		return 0
	}
	if st, err := os.Stat(filepath.Dir(absPath)); err == nil {
		return st.ModTime().UnixNano()
	}
	return 0
}

func (e *Extractor) now() time.Time {
	if e.nowFn != nil {
		return e.nowFn()
	}
	return time.Now()
}

func (e *Extractor) isAnalysisBackedOffLocked(key string, now time.Time) bool {
	b, ok := e.analysisBackoff[key]
	if !ok {
		return false
	}
	if !now.Before(b.nextRetry) {
		return false
	}
	return true
}

func (e *Extractor) recordAnalysisFailure(key string) {
	now := e.now()
	e.mu.Lock()
	defer e.mu.Unlock()
	b := e.analysisBackoff[key]
	b.failures++
	idx := b.failures - 1
	if idx >= len(analysisBackoffSchedule) {
		idx = len(analysisBackoffSchedule) - 1
	}
	b.nextRetry = now.Add(analysisBackoffSchedule[idx])
	e.analysisBackoff[key] = b
	if len(e.analysisBackoff) > maxNegativeCacheEntries {
		for k, v := range e.analysisBackoff {
			if !now.Before(v.nextRetry) || len(e.analysisBackoff) > maxNegativeCacheEntries {
				if k != key {
					delete(e.analysisBackoff, k)
				}
			}
			if len(e.analysisBackoff) <= maxNegativeCacheEntries/2 {
				break
			}
		}
	}
}

func (e *Extractor) clearAnalysisFailure(key string) {
	e.mu.Lock()
	delete(e.analysisBackoff, key)
	e.mu.Unlock()
}

func (e *Extractor) isCoverNegativelyCachedLocked(key string, curDirModTime int64, now time.Time) bool {
	m, ok := e.missingCover[key]
	if !ok {
		return false
	}
	if !now.Before(m.expiresAt) {
		delete(e.missingCover, key)
		return false
	}
	if curDirModTime != 0 && m.dirModTime != 0 && curDirModTime != m.dirModTime {
		delete(e.missingCover, key)
		return false
	}
	return true
}

func (e *Extractor) recordMissingCover(key string, dirModTime int64) {
	now := e.now()
	e.mu.Lock()
	defer e.mu.Unlock()
	e.missingCover[key] = missingCoverEntry{
		expiresAt:  now.Add(missingCoverTTL),
		dirModTime: dirModTime,
	}
	if len(e.missingCover) > maxNegativeCacheEntries {
		for k, v := range e.missingCover {
			if !now.Before(v.expiresAt) || len(e.missingCover) > maxNegativeCacheEntries {
				if k != key {
					delete(e.missingCover, k)
				}
			}
			if len(e.missingCover) <= maxNegativeCacheEntries/2 {
				break
			}
		}
	}
}

func (e *Extractor) clearMissingCover(key string) {
	e.mu.Lock()
	delete(e.missingCover, key)
	e.mu.Unlock()
}

// Enqueue submits a track enrichment job without blocking if the queue is full,
// if the track is already in-flight, or if all missing work is currently backed off / negatively cached.
func (e *Extractor) Enqueue(job Job) bool {
	key := trackCacheKey(job.Track)
	needsAnalysis := job.Track.DurationSec <= 0 ||
		job.Track.TrackGainDB == nil ||
		job.Track.CueInSec == nil ||
		job.Track.CueOutSec == nil ||
		job.Track.AnalysisVersion < store.CurrentAnalysisVersion
	needsCover := e.coversDir != "" && (job.Track.CoverHash == "" || !e.coverExists(job.Track.CoverHash))
	var curDirModTime int64
	if needsCover {
		curDirModTime = dirModTimeNano(job.Track.AbsPath)
	}

	now := e.now()
	e.mu.Lock()
	if _, dup := e.inFlight[key]; dup {
		e.mu.Unlock()
		return false
	}
	if needsAnalysis && e.isAnalysisBackedOffLocked(key, now) {
		needsAnalysis = false
	}
	if needsCover && e.isCoverNegativelyCachedLocked(key, curDirModTime, now) {
		needsCover = false
	}
	if !needsAnalysis && !needsCover {
		e.mu.Unlock()
		return false
	}
	e.inFlight[key] = struct{}{}
	e.mu.Unlock()

	select {
	case e.jobs <- job:
		return true
	default:
		e.mu.Lock()
		delete(e.inFlight, key)
		e.mu.Unlock()
		return false
	}
}

func (e *Extractor) workerLoop(ctx context.Context) {
	defer e.wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case job := <-e.jobs:
			key := trackCacheKey(job.Track)
			res, err := e.ProcessTrack(ctx, job.Track)
			e.mu.Lock()
			delete(e.inFlight, key)
			e.mu.Unlock()
			if err == nil && job.OnSuccess != nil {
				job.OnSuccess(res)
			}
		}
	}
}

// BuildCleanEnv constructs a minimal NixOS-safe environment for ffmpeg/ffprobe
// inheriting ONLY PATH from the process environment plus HOME=/tmp.
// No API secrets or tokens are ever leaked to child processes.
func BuildCleanEnv() []string {
	return []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=/tmp",
	}
}

// ValidatePathInRoot resolves symlinks on rootDir and targetPath and verifies
// that targetPath lies strictly inside rootDir without path traversal or control chars.
func ValidatePathInRoot(rootDir, targetPath string) (string, error) {
	if rootDir == "" || targetPath == "" {
		return "", ErrPathOutsideRoot
	}
	if strings.ContainsAny(targetPath, "\x00\r\n") {
		return "", ErrPathOutsideRoot
	}

	resolvedRoot, err := filepath.EvalSymlinks(rootDir)
	if err != nil {
		return "", fmt.Errorf("eval root symlinks: %w", err)
	}
	resolvedRoot = filepath.Clean(resolvedRoot)

	resolvedTarget, err := filepath.EvalSymlinks(targetPath)
	if err != nil {
		return "", fmt.Errorf("eval target symlinks: %w", err)
	}
	resolvedTarget = filepath.Clean(resolvedTarget)

	rel, err := filepath.Rel(resolvedRoot, resolvedTarget)
	if err != nil {
		return "", ErrPathOutsideRoot
	}
	if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", ErrPathOutsideRoot
	}
	return resolvedTarget, nil
}

// ProcessTrack probes duration/tags/BPM/key, performs single-pass acoustic analysis
// (R128 track gain, cue-in/cue-out, intro/outro, energy), and extracts (or reuses cached) 300x300 WebP cover.
func (e *Extractor) ProcessTrack(ctx context.Context, track store.Track) (Result, error) {
	cleanPath, err := ValidatePathInRoot(e.radioRoot, track.AbsPath)
	if err != nil {
		return Result{}, err
	}

	res := Result{TrackID: track.ID}
	key := trackCacheKey(track)
	now := e.now()
	e.mu.Lock()
	analysisBlocked := e.isAnalysisBackedOffLocked(key, now)
	e.mu.Unlock()

	needProbe := track.DurationSec <= 0 || track.Artist == "" || track.Artist == "Unknown Artist" || (track.BPM == nil && track.CamelotKey == "" && track.CueInSec == nil)
	if needProbe && !analysisBlocked {
		if probed, err := e.Probe(ctx, cleanPath); err == nil {
			res.DurationSec = probed.DurationSec
			res.Artist = probed.Artist
			res.Title = probed.Title
			res.Album = probed.Album
			res.BPM = probed.BPM
			res.CamelotKey = probed.CamelotKey
		} else if e.ffmpegBin == "" && ctx.Err() == nil {
			e.recordAnalysisFailure(key)
		}
	}
	if res.DurationSec <= 0 {
		res.DurationSec = track.DurationSec
	}

	if track.TrackGainDB != nil && track.CueInSec != nil && track.CueOutSec != nil && track.AnalysisVersion >= store.CurrentAnalysisVersion {
		v := *track.TrackGainDB
		res.TrackGainDB = &v
		ci := *track.CueInSec
		co := *track.CueOutSec
		res.CueInSec = &ci
		res.CueOutSec = &co
		res.IntroSec = track.IntroSec
		res.OutroSec = track.OutroSec
		res.Energy = track.Energy
		res.AnalysisVersion = track.AnalysisVersion
	} else if e.ffmpegBin != "" && !analysisBlocked {
		if analysis, err := e.AnalyzeAudio(ctx, cleanPath, res.DurationSec); err == nil {
			g := analysis.TrackGainDB
			ci := analysis.CueInSec
			co := analysis.CueOutSec
			inS := analysis.IntroSec
			outS := analysis.OutroSec
			en := analysis.Energy
			res.TrackGainDB = &g
			res.CueInSec = &ci
			res.CueOutSec = &co
			res.IntroSec = &inS
			res.OutroSec = &outS
			res.Energy = &en
			if analysis.FramesParsed >= 4 {
				res.AnalysisVersion = store.CurrentAnalysisVersion
				e.clearAnalysisFailure(key)
			} else if ctx.Err() == nil {
				e.recordAnalysisFailure(key)
			}
		} else {
			if ctx.Err() == nil {
				e.recordAnalysisFailure(key)
			}
			if track.TrackGainDB != nil {
				v := *track.TrackGainDB
				res.TrackGainDB = &v
			}
		}
	}

	if track.CoverHash != "" && e.coverExists(track.CoverHash) {
		res.CoverHash = track.CoverHash
	} else if e.coversDir != "" {
		curDirModTime := dirModTimeNano(cleanPath)
		e.mu.Lock()
		coverBlocked := e.isCoverNegativelyCachedLocked(key, curDirModTime, e.now())
		e.mu.Unlock()
		if !coverBlocked {
			if hash, err := e.ExtractCover(ctx, track, cleanPath); err == nil {
				res.CoverHash = hash
				e.clearMissingCover(key)
			} else if ctx.Err() == nil {
				e.recordMissingCover(key, curDirModTime)
			}
		}
	}

	return res, nil
}

// AnalyzeAudio runs a single-pass `ffmpeg -af ebur128=framelog=verbose` over the track
// to compute integrated loudness gain (-18 LUFS), cue-in/cue-out silence bounds,
// natural intro/outro ramp lengths, and normalized perceptual energy.
func (e *Extractor) AnalyzeAudio(ctx context.Context, targetPath string, durationSec float64) (AcousticAnalysis, error) {
	if e.ffmpegBin == "" {
		return AcousticAnalysis{}, fmt.Errorf("ffmpeg: %w", ErrBinaryNotFound)
	}
	cleanPath, err := ValidatePathInRoot(e.radioRoot, targetPath)
	if err != nil {
		return AcousticAnalysis{}, err
	}

	timeout := DefaultR128Timeout
	if e.cmdTimeout > timeout {
		timeout = e.cmdTimeout
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.CommandContext(
		cctx,
		e.ffmpegBin,
		"-nostdin",
		"-hide_banner",
		"-loglevel", "info",
		"-protocol_whitelist", "file",
		"-i", "file:"+cleanPath,
		"-vn", "-sn", "-dn",
		"-af", "ebur128=framelog=info",
		"-f", "null",
		"-",
	)
	cmd.Env = BuildCleanEnv()

	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		return AcousticAnalysis{}, fmt.Errorf("ffmpeg ebur128 analysis failed: %w", err)
	}

	analysis, ok := ParseEbur128Verbose(stderr.Bytes(), durationSec)
	if !ok {
		return AcousticAnalysis{}, errors.New("ebur128 acoustic analysis summary not found")
	}
	return analysis, nil
}

type loudnessFrame struct {
	tSec float64
	mLU  float64
}

// ParseEbur128Verbose parses single-pass `ffmpeg -af ebur128=framelog=verbose` stderr output
// into loudness gain, cue-in/cue-out timestamps, intro/outro durations, and energy (0..1).
func ParseEbur128Verbose(stderr []byte, durationSec float64) (AcousticAnalysis, bool) {
	lufs, gainDB, ok := ParseEbur128Output(stderr)
	if !ok {
		return AcousticAnalysis{}, false
	}

	text := string(stderr)
	var lra float64 = 7.0
	if idx := strings.LastIndex(text, "Summary:"); idx >= 0 {
		if m := eburLRARe.FindStringSubmatch(text[idx:]); len(m) == 2 {
			if v, err := strconv.ParseFloat(m[1], 64); err == nil && !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 {
				lra = v
			}
		}
	}

	rawMatches := eburFrameRe.FindAllStringSubmatch(text, -1)
	frames := make([]loudnessFrame, 0, len(rawMatches))
	peakM := -70.0
	for _, m := range rawMatches {
		if len(m) != 3 {
			continue
		}
		ts, err1 := strconv.ParseFloat(m[1], 64)
		mVal, err2 := strconv.ParseFloat(m[2], 64)
		if err1 != nil || err2 != nil || math.IsNaN(ts) || math.IsNaN(mVal) {
			continue
		}
		frames = append(frames, loudnessFrame{tSec: ts, mLU: mVal})
		if mVal > peakM {
			peakM = mVal
		}
	}

	totalDur := durationSec
	if len(frames) > 0 && frames[len(frames)-1].tSec > totalDur {
		totalDur = frames[len(frames)-1].tSec
	}

	// Normalized energy (0.0 .. 1.0): combines integrated loudness density and dynamic range.
	// -26 LUFS => ~0.15 (chill ambient), -14 LUFS => ~0.75, -8 LUFS => ~0.95 (high energy).
	loudScore := clamp01((lufs + 30.0) / 22.0)
	dynBoost := clamp01(1.0 - (lra / 22.0)) // tighter LRA = denser sustained energy
	energy := math.Round(clamp01(loudScore*0.78+dynBoost*0.22)*1000) / 1000

	cueIn := 0.0
	cueOut := totalDur
	introSec := 2.0
	outroSec := 4.0

	if len(frames) >= 4 && totalDur > 0 {
		// Thresholds tuned to trim BOTH digital silence AND inaudible fadeout/reverb tails
		// so Liquidsoap cross() always overlaps real audible music with zero dead gap.
		inThresh := math.Max(-40.0, math.Min(-30.0, lufs-20.0))
		outThresh := math.Max(-36.0, math.Min(-22.0, lufs-14.0))
		bodyThresh := math.Max(-30.0, lufs-5.0)

		// Find cue-in: first frame crossing inThresh, stepped back 0.12s for clean transient attack.
		for _, f := range frames {
			if f.mLU >= inThresh {
				cueIn = math.Max(0, f.tSec-0.12)
				break
			}
		}
		if cueIn > totalDur*0.18 {
			cueIn = 0
		}

		// Find cue-out: last frame above outThresh, stepped forward 0.20s for natural tail.
		for i := len(frames) - 1; i >= 0; i-- {
			if frames[i].mLU >= outThresh {
				cueOut = math.Min(totalDur, frames[i].tSec+0.20)
				break
			}
		}
		if cueOut <= cueIn+6.0 {
			cueOut = totalDur
		}

		// Intro length: time from cueIn until track reaches full body loudness (lufs - 5 dB).
		for _, f := range frames {
			if f.tSec >= cueIn && f.mLU >= bodyThresh {
				introSec = f.tSec - cueIn
				break
			}
		}
		introSec = math.Round(math.Max(1.0, math.Min(12.0, introSec))*100) / 100

		// Outro length: duration from last full-body loudness frame until cueOut.
		lastBodyT := cueOut - 3.0
		for i := len(frames) - 1; i >= 0; i-- {
			if frames[i].tSec <= cueOut && frames[i].mLU >= bodyThresh {
				lastBodyT = frames[i].tSec
				break
			}
		}
		outroSec = math.Round(math.Max(2.0, math.Min(14.0, cueOut-lastBodyT))*100) / 100
		cueIn = math.Round(cueIn*100) / 100
		cueOut = math.Round(cueOut*100) / 100
	}

	return AcousticAnalysis{
		IntegratedLUFS: lufs,
		TrackGainDB:    gainDB,
		CueInSec:       cueIn,
		CueOutSec:      cueOut,
		IntroSec:       introSec,
		OutroSec:       outroSec,
		Energy:         energy,
		FramesParsed:   len(frames),
	}, true
}

func clamp01(v float64) float64 {
	if math.IsNaN(v) || v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

// MeasureR128Gain calculates integrated loudness via `ffmpeg -af ebur128=framelog=quiet`
// inside the bounded worker pool with `-protocol_whitelist file` and clean cmd.Env,
// returning the track gain in dB relative to TargetLUFS (-18.0 LUFS).
func (e *Extractor) MeasureR128Gain(ctx context.Context, targetPath string) (float64, error) {
	if e.ffmpegBin == "" {
		return 0, fmt.Errorf("ffmpeg: %w", ErrBinaryNotFound)
	}
	cleanPath, err := ValidatePathInRoot(e.radioRoot, targetPath)
	if err != nil {
		return 0, err
	}

	timeout := DefaultR128Timeout
	if e.cmdTimeout > timeout {
		timeout = e.cmdTimeout
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.CommandContext(
		cctx,
		e.ffmpegBin,
		"-nostdin",
		"-hide_banner",
		"-loglevel", "info",
		"-protocol_whitelist", "file",
		"-i", "file:"+cleanPath,
		"-vn", "-sn", "-dn",
		"-af", "ebur128=framelog=quiet",
		"-f", "null",
		"-",
	)
	cmd.Env = BuildCleanEnv()

	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		return 0, fmt.Errorf("ffmpeg ebur128 failed: %w", err)
	}

	_, gainDB, ok := ParseEbur128Output(stderr.Bytes())
	if !ok {
		return 0, errors.New("ebur128 summary integrated loudness not found")
	}
	return gainDB, nil
}

// ParseEbur128Output parses ffmpeg `ebur128` stderr output and returns the integrated
// loudness (LUFS) and computed gain (dB) needed to reach TargetLUFS (-18.0 LUFS).
func ParseEbur128Output(stderr []byte) (integratedLUFS float64, gainDB float64, ok bool) {
	text := string(stderr)
	// Prefer the Summary block at the end of stderr so per-frame logs cannot interfere.
	if idx := strings.LastIndex(text, "Summary:"); idx >= 0 {
		text = text[idx:]
	}
	matches := eburIntegratedRe.FindAllStringSubmatch(text, -1)
	if len(matches) == 0 {
		return 0, 0, false
	}
	raw := matches[len(matches)-1][1]
	lufs, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(lufs) || math.IsInf(lufs, 0) {
		return 0, 0, false
	}
	// Reject digital silence (-70 LUFS floor) to avoid huge noise-floor amplification.
	if lufs <= -69.5 || lufs > 12.0 {
		return 0, 0, false
	}

	gain := TargetLUFS - lufs
	if gain > MaxAbsTrackGainDB {
		gain = MaxAbsTrackGainDB
	} else if gain < -MaxAbsTrackGainDB {
		gain = -MaxAbsTrackGainDB
	}
	gain = math.Round(gain*100) / 100
	return lufs, gain, true
}

// Probe runs ffprobe on a validated file path inside radioRoot and parses duration and tags.
func (e *Extractor) Probe(ctx context.Context, targetPath string) (ProbeResult, error) {
	if e.ffprobeBin == "" {
		return ProbeResult{}, fmt.Errorf("ffprobe: %w", ErrBinaryNotFound)
	}
	cleanPath, err := ValidatePathInRoot(e.radioRoot, targetPath)
	if err != nil {
		return ProbeResult{}, err
	}

	cctx, cancel := context.WithTimeout(ctx, e.cmdTimeout)
	defer cancel()

	cmd := exec.CommandContext(
		cctx,
		e.ffprobeBin,
		"-v", "error",
		"-protocol_whitelist", "file",
		"-show_entries", "format=duration:format_tags=artist,album_artist,title,album,bpm,tbpm,initialkey,key,tkey:stream_tags=artist,album_artist,title,album,bpm,tbpm,initialkey,key,tkey",
		"-of", "json",
		"file:"+cleanPath,
	)
	cmd.Env = BuildCleanEnv()

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		return ProbeResult{}, fmt.Errorf("ffprobe failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}

	return ParseFFprobeOutput(stdout.Bytes())
}

// ParseFFprobeOutput parses ffprobe JSON output into ProbeResult.
func ParseFFprobeOutput(raw []byte) (ProbeResult, error) {
	var payload struct {
		Format struct {
			Duration string            `json:"duration"`
			Tags     map[string]string `json:"tags"`
		} `json:"format"`
		Streams []struct {
			Tags map[string]string `json:"tags"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return ProbeResult{}, fmt.Errorf("parse ffprobe json: %w", err)
	}

	var res ProbeResult
	if d := strings.TrimSpace(payload.Format.Duration); d != "" && !strings.EqualFold(d, "N/A") {
		if val, err := strconv.ParseFloat(d, 64); err == nil && !math.IsNaN(val) && !math.IsInf(val, 0) && val > 0 {
			res.DurationSec = val
		}
	}

	// Merge tags from format first, then streams (case-insensitive keys for FLAC/Vorbis).
	readTags := func(tags map[string]string) {
		for k, v := range tags {
			val := metadata.SanitizeSingleLine(v)
			if val == "" {
				continue
			}
			switch strings.ToLower(k) {
			case "artist", "album_artist":
				if res.Artist == "" || strings.ToLower(k) == "artist" {
					res.Artist = val
				}
			case "title":
				if res.Title == "" {
					res.Title = val
				}
			case "album":
				if res.Album == "" {
					res.Album = val
				}
			case "bpm", "tbpm":
				if res.BPM == nil {
					if v, err := strconv.ParseFloat(strings.TrimSpace(val), 64); err == nil && !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 40 && v <= 260 {
						rounded := math.Round(v*10) / 10
						res.BPM = &rounded
					}
				}
			case "initialkey", "key", "tkey":
				if res.CamelotKey == "" {
					if cam := metadata.NormalizeCamelotKey(val); cam != "" {
						res.CamelotKey = cam
					}
				}
			}
		}
	}

	readTags(payload.Format.Tags)
	for _, s := range payload.Streams {
		readTags(s.Tags)
	}

	return res, nil
}

// ExtractCover extracts a 300x300 WebP cover image to CacheDirectory with deduplication
// by album directory (for nested albums) or file hash (for loose singles in station root),
// falling back to cover.*/folder.*/front.* in the album directory if no embedded art exists.
func (e *Extractor) ExtractCover(ctx context.Context, track store.Track, targetPath string) (string, error) {
	if e.ffmpegBin == "" {
		return "", fmt.Errorf("ffmpeg: %w", ErrBinaryNotFound)
	}
	if e.coversDir == "" {
		return "", errors.New("covers cache dir not configured")
	}

	cleanPath, err := ValidatePathInRoot(e.radioRoot, targetPath)
	if err != nil {
		return "", err
	}

	coverKey := e.computeCoverKey(track, cleanPath)
	if e.coverExists(coverKey) {
		return coverKey, nil
	}

	// Deduplicate concurrent cover extraction for the same album/file key.
	e.mu.Lock()
	if inflight, ok := e.coverFlight[coverKey]; ok {
		e.mu.Unlock()
		select {
		case <-inflight.done:
			return inflight.hash, inflight.err
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	entry := &coverFlightEntry{done: make(chan struct{})}
	e.coverFlight[coverKey] = entry
	e.mu.Unlock()

	defer func() {
		e.mu.Lock()
		delete(e.coverFlight, coverKey)
		e.mu.Unlock()
		close(entry.done)
	}()

	outPath := filepath.Join(e.coversDir, coverKey+".webp")

	// 1. Try embedded artwork in the audio file.
	if err := e.runFFmpegCover(ctx, cleanPath, outPath); err == nil {
		entry.hash = coverKey
		return coverKey, nil
	}

	// 2. Fallback to cover.* / folder.* / front.* in the track's directory.
	fallbackImg, err := e.findFallbackCover(filepath.Dir(cleanPath))
	if err != nil || fallbackImg == "" {
		entry.err = errors.New("no embedded or folder cover found")
		return "", entry.err
	}

	if err := e.runFFmpegCover(ctx, fallbackImg, outPath); err != nil {
		entry.err = err
		return "", err
	}

	entry.hash = coverKey
	return coverKey, nil
}

func (e *Extractor) computeCoverKey(track store.Track, cleanPath string) string {
	dir := filepath.ToSlash(filepath.Dir(track.RelPath))
	h := sha256.New()
	if dir != "." && dir != "" && dir != "/" {
		// Album subdirectory: deduplicate cover across all tracks in the same album folder.
		h.Write([]byte("album:"))
		h.Write([]byte(track.StationSlug))
		h.Write([]byte(":"))
		h.Write([]byte(dir))
		// Include fallback cover mtime if present so replacing cover.jpg refreshes cache key.
		if fb, err := e.findFallbackCover(filepath.Dir(cleanPath)); err == nil && fb != "" {
			if st, err := os.Stat(fb); err == nil {
				h.Write([]byte(fmt.Sprintf(":%s:%d:%d", filepath.Base(fb), st.Size(), st.ModTime().UnixNano())))
			}
		}
	} else {
		// Loose single directly in station root: hash per track file so singles do not collide.
		h.Write([]byte("track:"))
		h.Write([]byte(track.StationSlug))
		h.Write([]byte(":"))
		h.Write([]byte(track.RelPath))
		h.Write([]byte(fmt.Sprintf(":%d:%d", track.FileSize, track.ModTime)))
	}
	return hex.EncodeToString(h.Sum(nil))[:32]
}

func (e *Extractor) findFallbackCover(dir string) (string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", err
	}
	byLower := make(map[string]string, len(entries))
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		ext := strings.ToLower(filepath.Ext(name))
		if _, ok := fallbackImageExts[ext]; !ok {
			continue
		}
		stem := strings.ToLower(strings.TrimSuffix(name, filepath.Ext(name)))
		if _, exists := byLower[stem]; !exists {
			byLower[stem] = filepath.Join(dir, name)
		}
	}

	for _, candidate := range fallbackBaseNames {
		if p, ok := byLower[candidate]; ok {
			clean, err := ValidatePathInRoot(e.radioRoot, p)
			if err == nil {
				return clean, nil
			}
		}
	}
	return "", nil
}

func (e *Extractor) runFFmpegCover(ctx context.Context, cleanInputPath, finalOutPath string) error {
	cctx, cancel := context.WithTimeout(ctx, e.cmdTimeout)
	defer cancel()

	tmpFile, err := os.CreateTemp(e.coversDir, "cover-*.tmp.webp")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	_ = tmpFile.Close()
	defer os.Remove(tmpPath)

	cmd := exec.CommandContext(
		cctx,
		e.ffmpegBin,
		"-nostdin",
		"-hide_banner",
		"-loglevel", "error",
		"-y",
		"-protocol_whitelist", "file",
		"-i", "file:"+cleanInputPath,
		"-an", "-sn", "-dn",
		"-map", "0:v:0",
		"-frames:v", "1",
		"-vf", "scale=300:300:force_original_aspect_ratio=increase,crop=300:300",
		"-c:v", "libwebp",
		"-quality", "80",
		tmpPath,
	)
	cmd.Env = BuildCleanEnv()

	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		return fmt.Errorf("ffmpeg cover extraction failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}

	info, err := os.Stat(tmpPath)
	if err != nil || info.Size() == 0 {
		return errors.New("ffmpeg produced empty cover output")
	}
	if err := os.Chmod(tmpPath, 0o640); err != nil {
		return err
	}
	return os.Rename(tmpPath, finalOutPath)
}

func (e *Extractor) coverExists(hash string) bool {
	if e.coversDir == "" || hash == "" {
		return false
	}
	info, err := os.Stat(filepath.Join(e.coversDir, hash+".webp"))
	return err == nil && !info.IsDir() && info.Size() > 0
}

// PruneOrphanCovers deletes cached .webp files in coversDir that are not present in
// activeHashes, not currently being extracted, and older than minAge relative to now.
func (e *Extractor) PruneOrphanCovers(activeHashes map[string]struct{}, minAge time.Duration, now time.Time) (int, error) {
	if e.coversDir == "" {
		return 0, nil
	}
	if now.IsZero() {
		now = e.now()
	}
	if minAge < 0 {
		minAge = 0
	}

	entries, err := os.ReadDir(e.coversDir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	removed := 0
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		if !strings.HasSuffix(name, ".webp") {
			continue
		}
		isTmp := strings.HasSuffix(name, ".tmp.webp")
		hash := strings.TrimSuffix(name, ".webp")
		if !isTmp {
			if _, keep := activeHashes[hash]; keep {
				continue
			}
			e.mu.Lock()
			_, inflight := e.coverFlight[hash]
			e.mu.Unlock()
			if inflight {
				continue
			}
		}

		info, err := ent.Info()
		if err != nil || info.IsDir() {
			continue
		}
		if minAge > 0 && now.Sub(info.ModTime()) < minAge {
			continue
		}

		if err := os.Remove(filepath.Join(e.coversDir, name)); err == nil {
			removed++
		}
	}
	return removed, nil
}
