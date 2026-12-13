package scanner

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"radio-api/internal/config"
	"radio-api/internal/store"
)

func TestScannerExtensionFilterSymlinkGuardAndStabilityCheck(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	radioDir := filepath.Join(tmp, "Radio")
	stationDir := filepath.Join(radioDir, "riot")
	albumDir := filepath.Join(stationDir, "Band - Debut")
	if err := os.MkdirAll(albumDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Hidden dotdir should be skipped entirely.
	dotDir := filepath.Join(stationDir, ".hidden")
	if err := os.MkdirAll(dotDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Outside file symlinked into stationDir must be ignored.
	outsideFile := filepath.Join(tmp, "secret.mp3")
	if err := os.WriteFile(outsideFile, []byte("secret-audio"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(stationDir, "escape.mp3")); err != nil {
		t.Fatal(err)
	}

	// Non-audio & hidden files must be ignored.
	for _, ignored := range []string{
		filepath.Join(stationDir, "playlist.m3u"),
		filepath.Join(stationDir, "radio.pls"),
		filepath.Join(stationDir, "album.cue"),
		filepath.Join(stationDir, ".dotfile.mp3"),
		filepath.Join(dotDir, "inside-hidden.mp3"),
		filepath.Join(stationDir, "empty.mp3"), // 0 bytes -> unstable/ignored
	} {
		data := []byte("non-empty")
		if filepath.Base(ignored) == "empty.mp3" {
			data = nil
		}
		if err := os.WriteFile(ignored, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)

	// 1. Old stable file -> admitted on first scan.
	stableFile := filepath.Join(albumDir, "01 - Stable Song.flac")
	if err := os.WriteFile(stableFile, []byte("flac-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	oldTime := now.Add(-30 * time.Second)
	if err := os.Chtimes(stableFile, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	// 2. Freshly dropped file (age 2s < stabilityAge 10s) -> held back on first scan.
	freshFile := filepath.Join(albumDir, "02 - Copying Over SMB.mp3")
	if err := os.WriteFile(freshFile, []byte("part1"), 0o644); err != nil {
		t.Fatal(err)
	}
	freshTime := now.Add(-2 * time.Second)
	if err := os.Chtimes(freshFile, freshTime, freshTime); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(filepath.Join(tmp, "radio.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	sc := New(Options{
		RadioDir:     radioDir,
		Stations:     []config.Station{{Slug: "riot", Name: "RIOT"}},
		Store:        st,
		StabilityAge: 10 * time.Second,
		NowFn:        func() time.Time { return now },
	})

	// Scan 1: only stableFile admitted.
	if err := sc.ScanAll(ctx); err != nil {
		t.Fatal(err)
	}
	tracks, err := st.ListStationTracks(ctx, "riot")
	if err != nil {
		t.Fatal(err)
	}
	if len(tracks) != 1 || tracks[0].Title != "Stable Song" {
		t.Fatalf("expected only 1 stable track on scan 1, got %+v", tracks)
	}

	// Simulate SMB file still growing: advance clock 15s, but append bytes (size changed!).
	now = now.Add(15 * time.Second)
	if err := os.WriteFile(freshFile, []byte("part1+part2"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Keep mtime older than stabilityAge to test the pending (size, modTime) change guard specifically.
	midTime := now.Add(-12 * time.Second)
	if err := os.Chtimes(freshFile, midTime, midTime); err != nil {
		t.Fatal(err)
	}

	// Scan 2: freshFile size changed since pending observation -> still held back!
	if err := sc.ScanAll(ctx); err != nil {
		t.Fatal(err)
	}
	tracks, err = st.ListStationTracks(ctx, "riot")
	if err != nil {
		t.Fatal(err)
	}
	if len(tracks) != 1 {
		t.Fatalf("expected still-growing file to be held back on scan 2, got %d tracks", len(tracks))
	}

	// Scan 3: file unchanged and older than stabilityAge -> now admitted!
	now = now.Add(5 * time.Second)
	if err := sc.ScanAll(ctx); err != nil {
		t.Fatal(err)
	}
	tracks, err = st.ListStationTracks(ctx, "riot")
	if err != nil {
		t.Fatal(err)
	}
	if len(tracks) != 2 {
		t.Fatalf("expected 2 stable tracks on scan 3, got %+v", tracks)
	}

	// Delete stableFile and rescan -> removed from SQLite.
	if err := os.Remove(stableFile); err != nil {
		t.Fatal(err)
	}
	if err := sc.ScanAll(ctx); err != nil {
		t.Fatal(err)
	}
	tracks, err = st.ListStationTracks(ctx, "riot")
	if err != nil {
		t.Fatal(err)
	}
	if len(tracks) != 1 || tracks[0].Title != "Copying Over SMB" {
		t.Fatalf("expected deleted track removed from DB, got %+v", tracks)
	}
}
