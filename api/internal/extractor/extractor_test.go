package extractor

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"radio-api/internal/store"
)

func TestValidatePathInRootRejectsTraversalAndSymlinkEscape(t *testing.T) {
	tmp := t.TempDir()
	radioDir := filepath.Join(tmp, "Radio")
	stationDir := filepath.Join(radioDir, "riot")
	if err := os.MkdirAll(stationDir, 0o755); err != nil {
		t.Fatal(err)
	}

	insideFile := filepath.Join(stationDir, "song.mp3")
	if err := os.WriteFile(insideFile, []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(tmp, "outside.mp3")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	escapeLink := filepath.Join(stationDir, "escape.mp3")
	if err := os.Symlink(outsideFile, escapeLink); err != nil {
		t.Fatal(err)
	}

	// Valid inside path passes.
	if got, err := ValidatePathInRoot(radioDir, insideFile); err != nil || got == "" {
		t.Fatalf("expected inside path to pass, got (%q, %v)", got, err)
	}

	// Traversal path rejected.
	if _, err := ValidatePathInRoot(radioDir, filepath.Join(stationDir, "..", "..", "outside.mp3")); err == nil {
		t.Fatal("expected traversal path to be rejected")
	}

	// Symlink escaping Radio/ rejected.
	if _, err := ValidatePathInRoot(radioDir, escapeLink); err == nil {
		t.Fatal("expected symlink escaping Radio/ to be rejected")
	}

	// Radio root directory itself rejected as a target file.
	if _, err := ValidatePathInRoot(radioDir, radioDir); err == nil {
		t.Fatal("expected radioDir root itself to be rejected")
	}
}

func TestCleanEnvNeverLeaksSecrets(t *testing.T) {
	t.Setenv("INTERNAL_API_TOKEN", "super-secret-internal")
	t.Setenv("ADMIN_TOKEN", "super-secret-admin")
	t.Setenv("CUSTOM_SECRET_VAR", "must-not-leak")

	env := BuildCleanEnv()
	if len(env) != 2 {
		t.Fatalf("expected exactly 2 env entries (PATH + HOME), got %v", env)
	}
	hasPath := false
	hasHomeTmp := false
	for _, kv := range env {
		if strings.HasPrefix(kv, "PATH=") {
			hasPath = true
		}
		if kv == "HOME=/tmp" {
			hasHomeTmp = true
		}
		if strings.Contains(kv, "super-secret") || strings.Contains(kv, "must-not-leak") {
			t.Fatalf("secret leaked into clean env: %q", kv)
		}
	}
	if !hasPath || !hasHomeTmp {
		t.Fatalf("expected PATH and HOME=/tmp in clean env, got %v", env)
	}

	// End-to-end test: invoke a stub ffprobe script and inspect its actual runtime environment!
	tmp := t.TempDir()
	radioDir := filepath.Join(tmp, "Radio")
	stationDir := filepath.Join(radioDir, "riot")
	if err := os.MkdirAll(stationDir, 0o755); err != nil {
		t.Fatal(err)
	}
	trackPath := filepath.Join(stationDir, "a.mp3")
	if err := os.WriteFile(trackPath, []byte("dummy"), 0o644); err != nil {
		t.Fatal(err)
	}

	envDumpFile := filepath.Join(tmp, "child.env")
	stubFFprobe := filepath.Join(tmp, "stub-ffprobe.sh")
	script := "#!/bin/sh\nenv > \"" + envDumpFile + "\"\necho '{\"format\":{\"duration\":\"123.45\",\"tags\":{\"artist\":\"Stub Artist\",\"title\":\"Stub Title\"}}}'\n"
	if err := os.WriteFile(stubFFprobe, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	ext, err := New(Options{
		RadioDir:    radioDir,
		CacheDir:    filepath.Join(tmp, "cache"),
		FFprobePath: stubFFprobe,
	})
	if err != nil {
		t.Fatalf("New extractor failed: %v", err)
	}

	res, err := ext.Probe(context.Background(), trackPath)
	if err != nil {
		t.Fatalf("Probe failed: %v", err)
	}
	if res.DurationSec != 123.45 || res.Artist != "Stub Artist" {
		t.Fatalf("unexpected probe result: %+v", res)
	}

	dumped, err := os.ReadFile(envDumpFile)
	if err != nil {
		t.Fatalf("read child env dump: %v", err)
	}
	envText := string(dumped)
	if strings.Contains(envText, "INTERNAL_API_TOKEN") || strings.Contains(envText, "ADMIN_TOKEN") || strings.Contains(envText, "CUSTOM_SECRET_VAR") {
		t.Fatalf("API tokens leaked to child process env:\n%s", envText)
	}
	if !strings.Contains(envText, "HOME=/tmp") || !strings.Contains(envText, "PATH=") {
		t.Fatalf("expected HOME=/tmp and PATH= in child env:\n%s", envText)
	}
}

func TestParseFFprobeOutput(t *testing.T) {
	raw := []byte(`{
		"format": {
			"duration": "245.678",
			"tags": {
				"ARTIST": "Fugazi",
				"TITLE": "Waiting Room",
				"ALBUM": "13 Songs"
			}
		}
	}`)
	res, err := ParseFFprobeOutput(raw)
	if err != nil {
		t.Fatalf("ParseFFprobeOutput failed: %v", err)
	}
	if res.DurationSec != 245.678 || res.Artist != "Fugazi" || res.Title != "Waiting Room" || res.Album != "13 Songs" {
		t.Fatalf("unexpected parsed result: %+v", res)
	}

	// N/A duration should yield 0 without error.
	resNA, err := ParseFFprobeOutput([]byte(`{"format":{"duration":"N/A"},"streams":[{"tags":{"title":"Stream Only"}}]}`))
	if err != nil {
		t.Fatalf("ParseFFprobeOutput N/A failed: %v", err)
	}
	if resNA.DurationSec != 0 || resNA.Title != "Stream Only" {
		t.Fatalf("unexpected N/A parse result: %+v", resNA)
	}
}

func TestRealFFmpegProbeAndCoverFallbackExtraction(t *testing.T) {
	ffmpegBin, err1 := exec.LookPath("ffmpeg")
	ffprobeBin, err2 := exec.LookPath("ffprobe")
	if err1 != nil || err2 != nil {
		t.Skip("ffmpeg/ffprobe not in PATH; skipping integration check")
	}

	tmp := t.TempDir()
	radioDir := filepath.Join(tmp, "Radio")
	albumDir := filepath.Join(radioDir, "pulse", "TestAlbum")
	if err := os.MkdirAll(albumDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Generate a 2-second test audio WAV with ffmpeg.
	trackPath := filepath.Join(albumDir, "01 - Track.wav")
	cmdAudio := exec.Command(ffmpegBin, "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", trackPath)
	if out, err := cmdAudio.CombinedOutput(); err != nil {
		t.Fatalf("generate test audio failed: %v (%s)", err, string(out))
	}

	// Generate a 600x400 PNG fallback cover in the album folder.
	coverSrc := filepath.Join(albumDir, "cover.png")
	cmdImg := exec.Command(ffmpegBin, "-y", "-f", "lavfi", "-i", "color=c=red:s=600x400:d=1", "-frames:v", "1", coverSrc)
	if out, err := cmdImg.CombinedOutput(); err != nil {
		t.Fatalf("generate test cover failed: %v (%s)", err, string(out))
	}

	cacheDir := filepath.Join(tmp, "cache")
	ext, err := New(Options{
		RadioDir:    radioDir,
		CacheDir:    cacheDir,
		FFmpegPath:  ffmpegBin,
		FFprobePath: ffprobeBin,
		Workers:     2,
	})
	if err != nil {
		t.Fatalf("New extractor failed: %v", err)
	}

	track := store.Track{
		ID:          1,
		StationSlug: "pulse",
		RelPath:     "TestAlbum/01 - Track.wav",
		AbsPath:     trackPath,
		FileSize:    1000,
		ModTime:     1000,
	}

	res, err := ext.ProcessTrack(context.Background(), track)
	if err != nil {
		t.Fatalf("ProcessTrack failed: %v", err)
	}
	if res.DurationSec < 1.8 || res.DurationSec > 2.2 {
		t.Fatalf("expected ~2.0s duration from ffprobe, got %f", res.DurationSec)
	}
	if res.TrackGainDB == nil || *res.TrackGainDB < 2.0 || *res.TrackGainDB > 6.0 {
		t.Fatalf("expected ~3.8 dB R128 track gain from ffmpeg ebur128 on sine WAV, got %v", res.TrackGainDB)
	}
	if res.CoverHash == "" {
		t.Fatal("expected non-empty CoverHash from fallback cover.png")
	}

	webpPath := filepath.Join(cacheDir, "covers", res.CoverHash+".webp")
	fi, err := os.Stat(webpPath)
	if err != nil || fi.Size() == 0 {
		t.Fatalf("expected non-empty cached WebP cover at %s, err=%v", webpPath, err)
	}

	// Second track in the same album directory should reuse the exact same cover hash (deduplicated!).
	track2Path := filepath.Join(albumDir, "02 - Track.wav")
	if err := os.WriteFile(track2Path, []byte("stub"), 0o644); err != nil {
		t.Fatal(err)
	}
	track2 := store.Track{
		ID:          2,
		StationSlug: "pulse",
		RelPath:     "TestAlbum/02 - Track.wav",
		AbsPath:     track2Path,
	}
	hash2, err := ext.ExtractCover(context.Background(), track2, track2Path)
	if err != nil {
		t.Fatalf("ExtractCover track2 failed: %v", err)
	}
	if hash2 != res.CoverHash {
		t.Fatalf("expected album cover deduplication: %q != %q", hash2, res.CoverHash)
	}
}

func TestWorkerPoolBoundsConcurrencyToMaxTwo(t *testing.T) {
	tmp := t.TempDir()
	radioDir := filepath.Join(tmp, "Radio")
	stationDir := filepath.Join(radioDir, "riot")
	if err := os.MkdirAll(stationDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Stub ffprobe that sleeps 40ms so concurrent calls overlap.
	stub := filepath.Join(tmp, "slow-ffprobe.sh")
	if err := os.WriteFile(stub, []byte("#!/bin/sh\nsleep 0.04\necho '{\"format\":{\"duration\":\"10.0\"}}'\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Requesting 8 workers must still be clamped to DefaultWorkers (2).
	ext, err := New(Options{
		RadioDir:    radioDir,
		FFprobePath: stub,
		Workers:     8,
	})
	if err != nil {
		t.Fatal(err)
	}
	if ext.workers != 2 {
		t.Fatalf("expected worker pool clamped to 2, got %d", ext.workers)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ext.Start(ctx)
	defer ext.Stop()

	var doneCount atomic.Int32
	var wg sync.WaitGroup
	for i := 1; i <= 4; i++ {
		p := filepath.Join(stationDir, "track-"+string(rune('0'+i))+".mp3")
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		wg.Add(1)
		ext.Enqueue(Job{
			Track: store.Track{ID: int64(i), StationSlug: "riot", RelPath: filepath.Base(p), AbsPath: p},
			OnSuccess: func(r Result) {
				doneCount.Add(1)
				wg.Done()
			},
		})
	}

	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for worker pool jobs")
	}
	if doneCount.Load() != 4 {
		t.Fatalf("expected 4 completed jobs, got %d", doneCount.Load())
	}
}

func TestParseEbur128Output(t *testing.T) {
	// Typical ffmpeg ebur128 output for a loud track (-14.2 LUFS -> -3.80 dB to hit -18.0 LUFS).
	loudOut := []byte(`
[Parsed_ebur128_0 @ 0x55] Summary:

  Integrated loudness:
    I:         -14.2 LUFS
    Threshold: -24.3 LUFS

  Loudness range:
    LRA:         6.1 LU
`)
	lufs, gain, ok := ParseEbur128Output(loudOut)
	if !ok || lufs != -14.2 || gain != -3.8 {
		t.Fatalf("expected (-14.2, -3.8, true), got (%v, %v, %v)", lufs, gain, ok)
	}

	// Quiet track (-21.8 LUFS -> +3.80 dB to hit -18.0 LUFS).
	quietOut := []byte(`
[Parsed_ebur128_0 @ 0x55] Summary:
  Integrated loudness:
    I:         -21.8 LUFS
`)
	lufs2, gain2, ok2 := ParseEbur128Output(quietOut)
	if !ok2 || lufs2 != -21.8 || gain2 != 3.8 {
		t.Fatalf("expected (-21.8, 3.8, true), got (%v, %v, %v)", lufs2, gain2, ok2)
	}

	// Digital silence (-70.0 LUFS) must be rejected so we never apply extreme gain.
	silentOut := []byte(`
[Parsed_ebur128_0 @ 0x55] Summary:
  Integrated loudness:
    I:         -70.0 LUFS
`)
	if _, _, ok := ParseEbur128Output(silentOut); ok {
		t.Fatal("expected -70.0 LUFS silence to be rejected")
	}

	// Missing summary returns ok=false.
	if _, _, ok := ParseEbur128Output([]byte("no loudness info")); ok {
		t.Fatal("expected ok=false for missing ebur128 summary")
	}
}

func TestParseEbur128VerboseAnalysis(t *testing.T) {
	// Synthetic verbose ebur128 trace: 1.5s silence -> 2.5s intro -> full body (-14 LUFS) -> 4s outro -> 2s silence.
	sample := []byte(`
[Parsed_ebur128_0 @ 0x55] t: 0.5   TARGET:-23 LUFS    M: -68.0 S: -70.0     I: -70.0 LUFS       LRA:  0.0 LU
[Parsed_ebur128_0 @ 0x55] t: 1.5   TARGET:-23 LUFS    M: -32.0 S: -50.0     I: -45.0 LUFS       LRA:  1.0 LU
[Parsed_ebur128_0 @ 0x55] t: 4.0   TARGET:-23 LUFS    M: -14.0 S: -18.0     I: -16.0 LUFS       LRA:  5.0 LU
[Parsed_ebur128_0 @ 0x55] t: 120.0 TARGET:-23 LUFS    M: -13.5 S: -14.0     I: -14.2 LUFS       LRA:  6.0 LU
[Parsed_ebur128_0 @ 0x55] t: 173.0 TARGET:-23 LUFS    M: -14.5 S: -14.2     I: -14.2 LUFS       LRA:  6.0 LU
[Parsed_ebur128_0 @ 0x55] t: 175.0 TARGET:-23 LUFS    M: -24.0 S: -18.0     I: -14.2 LUFS       LRA:  6.0 LU
[Parsed_ebur128_0 @ 0x55] t: 177.5 TARGET:-23 LUFS    M: -33.0 S: -26.0     I: -14.2 LUFS       LRA:  6.0 LU
[Parsed_ebur128_0 @ 0x55] t: 179.0 TARGET:-23 LUFS    M: -65.0 S: -50.0     I: -14.2 LUFS       LRA:  6.0 LU
[Parsed_ebur128_0 @ 0x55] Summary:
  Integrated loudness:
    I:         -14.2 LUFS
  Loudness range:
    LRA:         6.0 LU
`)
	an, ok := ParseEbur128Verbose(sample, 180.0)
	if !ok {
		t.Fatal("expected ParseEbur128Verbose to succeed")
	}
	if an.TrackGainDB != -3.8 {
		t.Fatalf("expected gain -3.8 dB, got %.2f", an.TrackGainDB)
	}
	if an.CueInSec < 1.2 || an.CueInSec > 1.5 {
		t.Fatalf("expected cue_in near 1.38s, got %.2f", an.CueInSec)
	}
	// With tighter outThresh (lufs-14 = -28.2 LUFS), -33.0 tail is trimmed cleanly at 175.20s.
	if an.CueOutSec < 175.0 || an.CueOutSec > 175.5 {
		t.Fatalf("expected cue_out near 175.20s, got %.2f", an.CueOutSec)
	}
	if an.IntroSec < 2.0 || an.IntroSec > 3.5 {
		t.Fatalf("expected intro ~2.62s, got %.2f", an.IntroSec)
	}
	if an.OutroSec < 2.0 || an.OutroSec > 3.5 {
		t.Fatalf("expected outro ~2.20s, got %.2f", an.OutroSec)
	}
	if an.FramesParsed != 8 {
		t.Fatalf("expected 8 parsed frames, got %d", an.FramesParsed)
	}
	if an.Energy < 0.65 || an.Energy > 0.90 {
		t.Fatalf("expected high energy for -14.2 LUFS track, got %.3f", an.Energy)
	}
}

func TestAnalyzeAudioRealFFmpegSilenceTrim(t *testing.T) {
	ffmpegPath, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg not found in PATH")
	}
	tmp := t.TempDir()
	radioDir := filepath.Join(tmp, "Radio")
	stationDir := filepath.Join(radioDir, "groove")
	if err := os.MkdirAll(stationDir, 0o755); err != nil {
		t.Fatal(err)
	}
	wavPath := filepath.Join(stationDir, "silence_padded.wav")
	// 1.5s leading silence + 8.0s 220Hz tone + 3.0s trailing silence = 12.5s total
	cmd := exec.Command(
		ffmpegPath, "-nostdin", "-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo:d=1.5",
		"-f", "lavfi", "-i", "sine=frequency=220:duration=8.0",
		"-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo:d=3.0",
		"-filter_complex", "[1:a]aformat=sample_rates=44100:channel_layouts=stereo[mid];[0:a][mid][2:a]concat=n=3:v=0:a=1[out]",
		"-map", "[out]", wavPath,
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg generate wav failed: %v (%s)", err, string(out))
	}

	ext, err := New(Options{RadioDir: radioDir, FFmpegPath: ffmpegPath})
	if err != nil {
		t.Fatal(err)
	}
	an, err := ext.AnalyzeAudio(context.Background(), wavPath, 12.5)
	if err != nil {
		t.Fatalf("AnalyzeAudio failed: %v", err)
	}
	if an.FramesParsed < 80 {
		t.Fatalf("expected >=80 parsed ebur128 frames (regression check for framelog=info), got %d", an.FramesParsed)
	}
	if an.CueInSec < 1.1 || an.CueInSec > 2.0 {
		t.Fatalf("expected CueInSec trimming ~1.5s leading silence, got %.2f", an.CueInSec)
	}
	if an.CueOutSec < 9.2 || an.CueOutSec > 10.2 {
		t.Fatalf("expected CueOutSec trimming ~3.0s trailing silence near 9.5s, got %.2f", an.CueOutSec)
	}
}

func TestParseFFprobeBPMAndKey(t *testing.T) {
	raw := []byte(`{"format":{"duration":"210.5","tags":{"ARTIST":"Koxbox","TITLE":"Fuel On","BPM":"138.5","INITIALKEY":"Am"}}}`)
	res, err := ParseFFprobeOutput(raw)
	if err != nil {
		t.Fatal(err)
	}
	if res.BPM == nil || *res.BPM != 138.5 {
		t.Fatalf("expected BPM 138.5, got %v", res.BPM)
	}
	if res.CamelotKey != "8A" {
		t.Fatalf("expected CamelotKey 8A, got %q", res.CamelotKey)
	}
}

func TestPruneOrphanCovers(t *testing.T) {
	tmp := t.TempDir()
	cacheDir := filepath.Join(tmp, "cache")
	ext, err := New(Options{RadioDir: tmp, CacheDir: cacheDir})
	if err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 20, 14, 0, 0, 0, time.UTC)
	coversDir := filepath.Join(cacheDir, "covers")
	mkFile := func(name string, age time.Duration) string {
		p := filepath.Join(coversDir, name)
		if err := os.WriteFile(p, []byte("webp-bytes"), 0o640); err != nil {
			t.Fatal(err)
		}
		ts := now.Add(-age)
		if err := os.Chtimes(p, ts, ts); err != nil {
			t.Fatal(err)
		}
		return p
	}

	activePath := mkFile("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.webp", 2*time.Hour)
	oldOrphanPath := mkFile("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.webp", 25*time.Minute)
	freshOrphanPath := mkFile("cccccccccccccccccccccccccccccccc.webp", 2*time.Minute)
	nonWebpPath := mkFile("notes.txt", 3*time.Hour)

	active := map[string]struct{}{
		"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": {},
	}
	removed, err := ext.PruneOrphanCovers(active, 10*time.Minute, now)
	if err != nil {
		t.Fatalf("PruneOrphanCovers failed: %v", err)
	}
	if removed != 1 {
		t.Fatalf("expected exactly 1 orphan removed, got %d", removed)
	}
	if _, err := os.Stat(oldOrphanPath); !os.IsNotExist(err) {
		t.Fatalf("expected old orphan deleted, stat err=%v", err)
	}
	for _, keep := range []string{activePath, freshOrphanPath, nonWebpPath} {
		if _, err := os.Stat(keep); err != nil {
			t.Fatalf("expected %s preserved, stat err=%v", keep, err)
		}
	}
}

func TestNegativeCacheAndBoundedBackoffPreventsFFmpegLoop(t *testing.T) {
	tmp := t.TempDir()
	radioDir := filepath.Join(tmp, "Radio")
	albumDir := filepath.Join(radioDir, "asphalt", "CoverlessAlbum")
	if err := os.MkdirAll(albumDir, 0o755); err != nil {
		t.Fatal(err)
	}
	corruptPath := filepath.Join(albumDir, "corrupt.mp3")
	if err := os.WriteFile(corruptPath, []byte("not-audio"), 0o644); err != nil {
		t.Fatal(err)
	}
	coverlessPath := filepath.Join(albumDir, "good_no_cover.mp3")
	if err := os.WriteFile(coverlessPath, []byte("audio-without-art"), 0o644); err != nil {
		t.Fatal(err)
	}

	ffmpegCallsFile := filepath.Join(tmp, "ffmpeg.calls")
	stubFFmpeg := filepath.Join(tmp, "stub-ffmpeg.sh")
	if err := os.WriteFile(stubFFmpeg, []byte("#!/bin/sh\necho x >> \""+ffmpegCallsFile+"\"\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	stubFFprobe := filepath.Join(tmp, "stub-ffprobe.sh")
	if err := os.WriteFile(stubFFprobe, []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	countCalls := func() int {
		b, err := os.ReadFile(ffmpegCallsFile)
		if err != nil {
			return 0
		}
		return len(strings.Split(strings.TrimSpace(string(b)), "\n"))
	}

	now := time.Date(2026, 12, 20, 14, 0, 0, 0, time.UTC)
	ext, err := New(Options{
		RadioDir:    radioDir,
		CacheDir:    filepath.Join(tmp, "cache"),
		FFmpegPath:  stubFFmpeg,
		FFprobePath: stubFFprobe,
		NowFn:       func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Corrupt/failing track: ProcessTrack records analysis backoff & missing cover.
	corruptTrack := store.Track{
		ID:          101,
		StationSlug: "asphalt",
		RelPath:     "CoverlessAlbum/corrupt.mp3",
		AbsPath:     corruptPath,
		FileSize:    9,
		ModTime:     1000,
	}
	if _, err := ext.ProcessTrack(context.Background(), corruptTrack); err != nil {
		t.Fatalf("ProcessTrack returned unexpected error: %v", err)
	}
	callsAfterFirst := countCalls()
	if callsAfterFirst == 0 {
		t.Fatal("expected initial ffmpeg attempt on corrupt track")
	}

	// Repeated Enqueue within 5m backoff window MUST return false and spawn 0 extra ffmpeg processes.
	for i := 0; i < 5; i++ {
		if ext.Enqueue(Job{Track: corruptTrack}) {
			t.Fatalf("expected corrupt track Enqueue #%d suppressed during 5m backoff", i+1)
		}
	}
	if countCalls() != callsAfterFirst {
		t.Fatalf("expected 0 extra ffmpeg calls during backoff, got %d vs %d", countCalls(), callsAfterFirst)
	}

	// Advance clock 6m (>5m first backoff): Enqueue is now allowed again (and fails -> backs off 15m).
	now = now.Add(6 * time.Minute)
	if _, err := ext.ProcessTrack(context.Background(), corruptTrack); err != nil {
		t.Fatal(err)
	}
	now = now.Add(10 * time.Minute) // still within 15m second backoff
	if ext.Enqueue(Job{Track: corruptTrack}) {
		t.Fatal("expected corrupt track suppressed during 15m second backoff")
	}

	// 2. Analyzed v2 track without cover art: fails cover once, then negative cache blocks repeated spawns.
	gain, cueIn, cueOut := -2.0, 0.2, 179.0
	coverlessTrack := store.Track{
		ID:              202,
		StationSlug:     "asphalt",
		RelPath:         "CoverlessAlbum/good_no_cover.mp3",
		AbsPath:         coverlessPath,
		FileSize:        17,
		ModTime:         2000,
		Artist:          "Artist",
		Title:           "No Cover",
		DurationSec:     180,
		TrackGainDB:     &gain,
		CueInSec:        &cueIn,
		CueOutSec:       &cueOut,
		AnalysisVersion: store.CurrentAnalysisVersion,
	}
	if _, err := ext.ProcessTrack(context.Background(), coverlessTrack); err != nil {
		t.Fatal(err)
	}
	callsAfterCoverless := countCalls()
	if ext.Enqueue(Job{Track: coverlessTrack}) {
		t.Fatal("expected coverless track suppressed by negative cover cache")
	}
	if countCalls() != callsAfterCoverless {
		t.Fatalf("expected 0 extra ffmpeg calls on cached coverless track")
	}

	// Updating album directory mtime (e.g. user adds cover.jpg) invalidates negative cover cache.
	futureDirTime := time.Now().Add(2 * time.Minute)
	if err := os.Chtimes(albumDir, futureDirTime, futureDirTime); err != nil {
		t.Fatal(err)
	}
	if !ext.Enqueue(Job{Track: coverlessTrack}) {
		t.Fatal("expected directory mtime change to invalidate negative cover cache")
	}
}
