package store

import (
	"context"
	"fmt"
	mrand "math/rand"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSQLitePragmas(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "radio.db")
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	defer st.Close()

	var journalMode string
	if err := st.DB().QueryRow("PRAGMA journal_mode;").Scan(&journalMode); err != nil {
		t.Fatal(err)
	}
	if strings.ToLower(journalMode) != "wal" {
		t.Fatalf("expected journal_mode=wal, got %q", journalMode)
	}

	var busyTimeout int
	if err := st.DB().QueryRow("PRAGMA busy_timeout;").Scan(&busyTimeout); err != nil {
		t.Fatal(err)
	}
	if busyTimeout != 5000 {
		t.Fatalf("expected busy_timeout=5000, got %d", busyTimeout)
	}

	var synchronous int
	if err := st.DB().QueryRow("PRAGMA synchronous;").Scan(&synchronous); err != nil {
		t.Fatal(err)
	}
	// NORMAL == 1
	if synchronous != 1 {
		t.Fatalf("expected synchronous=1 (NORMAL), got %d", synchronous)
	}
}

func TestPersistentDeckArtistAlbumSpacingAndIncrementalInsert(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "deck.db")

	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	st.SetRandSource(mrand.NewSource(42))

	// Empty station returns ErrNoTracks.
	if _, err := st.NextTrack(ctx, "riot"); err != ErrNoTracks {
		t.Fatalf("expected ErrNoTracks for empty station, got %v", err)
	}

	// Seed 12 tracks across 4 artists / 4 albums (3 tracks each).
	var inputs []ScannedTrackInput
	for a := 1; a <= 4; a++ {
		for k := 1; k <= 3; k++ {
			rel := fmt.Sprintf("Artist%d/Album%d/0%d.mp3", a, a, k)
			inputs = append(inputs, ScannedTrackInput{
				RelPath:  rel,
				AbsPath:  "/radio/riot/" + rel,
				FileSize: 1024,
				ModTime:  1000,
				Artist:   fmt.Sprintf("Artist %d", a),
				Album:    fmt.Sprintf("Album %d", a),
				Title:    fmt.Sprintf("Track %d-%d", a, k),
			})
		}
	}
	if _, err := st.SyncStationTracks(ctx, "riot", inputs, nil); err != nil {
		t.Fatalf("SyncStationTracks failed: %v", err)
	}

	// Pop 4 tracks and verify NextTrack NEVER mutates now_playing or play_history,
	// and enforces artist/album spacing.
	var popped []*Track
	for i := 0; i < 4; i++ {
		tr, err := st.NextTrack(ctx, "riot")
		if err != nil {
			t.Fatalf("NextTrack %d failed: %v", i, err)
		}
		popped = append(popped, tr)
	}

	if np, err := st.GetNowPlaying(ctx, "riot"); err != nil || np != nil {
		t.Fatalf("NextTrack must NOT update now_playing; got np=%+v err=%v", np, err)
	}
	if hist, err := st.GetHistory(ctx, "riot", 10); err != nil || len(hist) != 0 {
		t.Fatalf("NextTrack must NOT update play_history; got len=%d err=%v", len(hist), err)
	}

	for i := 1; i < len(popped); i++ {
		if popped[i].Artist == popped[i-1].Artist {
			t.Fatalf("adjacent tracks share artist %q: %+v -> %+v", popped[i].Artist, popped[i-1], popped[i])
		}
		if popped[i].Album == popped[i-1].Album {
			t.Fatalf("adjacent tracks share album %q: %+v -> %+v", popped[i].Album, popped[i-1], popped[i])
		}
	}

	// Verify persistence across SQLite close + reopen!
	beforeReopen, err := st.DeckTrackIDs(ctx, "riot")
	if err != nil {
		t.Fatal(err)
	}
	if len(beforeReopen) != 8 {
		t.Fatalf("expected 8 remaining tracks in persistent deck, got %d", len(beforeReopen))
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	st2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen failed: %v", err)
	}
	defer st2.Close()
	st2.SetRandSource(mrand.NewSource(99))

	afterReopen, err := st2.DeckTrackIDs(ctx, "riot")
	if err != nil {
		t.Fatal(err)
	}
	if len(afterReopen) != len(beforeReopen) {
		t.Fatalf("deck length changed across restart: %d vs %d", len(beforeReopen), len(afterReopen))
	}
	for i := range beforeReopen {
		if beforeReopen[i] != afterReopen[i] {
			t.Fatalf("deck order changed across restart at index %d", i)
		}
	}

	// Incremental drop: add 2 new tracks while 8 remain in the deck.
	// Deck must grow to 10 without wiping/re-adding already popped tracks!
	inputs = append(inputs,
		ScannedTrackInput{
			RelPath: "Artist5/Album5/01.mp3", AbsPath: "/radio/riot/Artist5/Album5/01.mp3",
			FileSize: 2048, ModTime: 2000, Artist: "Artist 5", Album: "Album 5", Title: "Fresh 1",
		},
		ScannedTrackInput{
			RelPath: "Artist6/Album6/01.mp3", AbsPath: "/radio/riot/Artist6/Album6/01.mp3",
			FileSize: 2048, ModTime: 2000, Artist: "Artist 6", Album: "Album 6", Title: "Fresh 2",
		},
	)
	res, err := st2.SyncStationTracks(ctx, "riot", inputs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Added) != 2 {
		t.Fatalf("expected 2 newly added tracks, got %d", len(res.Added))
	}

	afterDrop, err := st2.DeckTrackIDs(ctx, "riot")
	if err != nil {
		t.Fatal(err)
	}
	if len(afterDrop) != 10 {
		t.Fatalf("expected 8 existing + 2 new = 10 tracks in deck without reset, got %d", len(afterDrop))
	}

	// Drain all 10 remaining tracks: none of the first 4 already-popped tracks should reappear before deck exhausts.
	poppedSet := make(map[int64]bool)
	for _, tr := range popped {
		poppedSet[tr.ID] = true
	}
	for i := 0; i < 10; i++ {
		tr, err := st2.NextTrack(ctx, "riot")
		if err != nil {
			t.Fatalf("drain %d failed: %v", i, err)
		}
		if poppedSet[tr.ID] {
			t.Fatalf("already-popped track %d reappeared before deck exhausted (deck was reset!)", tr.ID)
		}
	}
}

func TestPruningLimitsHistoryAndChat(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "prune.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	for i := 0; i < 120; i++ {
		_, _, err := st.SetNowPlaying(ctx, NowPlaying{
			StationSlug: "riot",
			Artist:      "Band",
			Title:       fmt.Sprintf("Track %d", i),
			Duration:    180,
		}, true)
		if err != nil {
			t.Fatal(err)
		}
	}
	hist, err := st.GetHistory(ctx, "riot", 200)
	if err != nil {
		t.Fatal(err)
	}
	if len(hist) != MaxHistoryPerStation {
		t.Fatalf("expected history pruned to %d, got %d", MaxHistoryPerStation, len(hist))
	}

	for i := 0; i < 230; i++ {
		if _, err := st.AddChatMessage(ctx, "user", fmt.Sprintf("msg %d", i), "riot", "127.0.0.1"); err != nil {
			t.Fatal(err)
		}
	}
	msgs, err := st.ListChatMessages(ctx, 250)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != MaxChatMessages {
		t.Fatalf("expected chat pruned to %d, got %d", MaxChatMessages, len(msgs))
	}
}

func TestClearHeartsPreservesHistoryDecksAndChat(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "hearts.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	if _, err := st.SyncStationTracks(ctx, "riot", []ScannedTrackInput{
		{RelPath: "a.mp3", AbsPath: "/radio/riot/a.mp3", FileSize: 100, ModTime: 1000, Artist: "Band A", Title: "Song A"},
		{RelPath: "b.mp3", AbsPath: "/radio/riot/b.mp3", FileSize: 100, ModTime: 1000, Artist: "Band B", Title: "Song B"},
		{RelPath: "c.mp3", AbsPath: "/radio/riot/c.mp3", FileSize: 100, ModTime: 1000, Artist: "Band C", Title: "Song C"},
	}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.NextTrack(ctx, "riot"); err != nil {
		t.Fatal(err)
	}
	deckBefore, err := st.DeckTrackIDs(ctx, "riot")
	if err != nil || len(deckBefore) != 2 {
		t.Fatalf("expected 2 remaining deck tracks, got %v err=%v", deckBefore, err)
	}

	if _, _, err := st.SetNowPlaying(ctx, NowPlaying{
		StationSlug: "riot",
		Artist:      "Band A",
		Title:       "Song A",
		Duration:    180,
	}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AddChatMessage(ctx, "dj", "hello", "riot", "127.0.0.1"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AddHeart(ctx, "riot", "listener", "Band A", "Song A", "127.0.0.1"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AddHeart(ctx, "riot", "anon", "Band B", "Song B", "127.0.0.1"); err != nil {
		t.Fatal(err)
	}

	if err := st.ClearHearts(ctx); err != nil {
		t.Fatalf("ClearHearts failed: %v", err)
	}

	hearts, err := st.ListHearts(ctx, 50)
	if err != nil || len(hearts) != 0 {
		t.Fatalf("expected 0 hearts after ClearHearts, got %d err=%v", len(hearts), err)
	}
	msgs, err := st.ListChatMessages(ctx, 50)
	if err != nil || len(msgs) != 1 {
		t.Fatalf("expected chat untouched (1 message), got %d err=%v", len(msgs), err)
	}
	hist, err := st.GetHistory(ctx, "riot", 50)
	if err != nil || len(hist) != 1 {
		t.Fatalf("expected history untouched (1 entry), got %d err=%v", len(hist), err)
	}
	np, err := st.GetNowPlaying(ctx, "riot")
	if err != nil || np == nil || np.Title != "Song A" {
		t.Fatalf("expected now_playing untouched, got %+v err=%v", np, err)
	}
	deckAfter, err := st.DeckTrackIDs(ctx, "riot")
	if err != nil || len(deckAfter) != len(deckBefore) || deckAfter[0] != deckBefore[0] || deckAfter[1] != deckBefore[1] {
		t.Fatalf("expected station_decks untouched: before=%v after=%v err=%v", deckBefore, deckAfter, err)
	}
}

func TestTwentyFourHourNoRepeatLikedExceptionAndSmallLibraryFallback(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "norepeat.db")

	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	st, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	st.SetRandSource(mrand.NewSource(7))
	st.SetNowFunc(func() time.Time { return now })

	inputs := []ScannedTrackInput{
		{RelPath: "a.flac", AbsPath: "/radio/groove/a.flac", FileSize: 100, ModTime: 1, Artist: "Artist A", Title: "Song A", Album: "Alb A"},
		{RelPath: "b.flac", AbsPath: "/radio/groove/b.flac", FileSize: 100, ModTime: 1, Artist: "Artist B", Title: "Song B", Album: "Alb B"},
		{RelPath: "c.flac", AbsPath: "/radio/groove/c.flac", FileSize: 100, ModTime: 1, Artist: "Artist C", Title: "Song C", Album: "Alb C"},
	}
	if _, err := st.SyncStationTracks(ctx, "groove", inputs, nil); err != nil {
		t.Fatal(err)
	}

	// Play first 2 tracks 10 minutes apart.
	t1, err := st.NextTrack(ctx, "groove")
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(10 * time.Minute)
	t2, err := st.NextTrack(ctx, "groove")
	if err != nil {
		t.Fatal(err)
	}
	if t2.ID == t1.ID {
		t.Fatalf("unexpected immediate repeat: %d", t1.ID)
	}

	// Close & reopen DB (simulating service restart) — last_played_at must persist!
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	st, err = Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	st.SetRandSource(mrand.NewSource(99))
	st.SetNowFunc(func() time.Time { return now })

	// 3rd call must return the only remaining unplayed track (never repeating t1 or t2 within 24h).
	now = now.Add(10 * time.Minute)
	t3, err := st.NextTrack(ctx, "groove")
	if err != nil {
		t.Fatal(err)
	}
	if t3.ID == t1.ID || t3.ID == t2.ID {
		t.Fatalf("24h no-repeat violated across restart: got %d (already played %d, %d)", t3.ID, t1.ID, t2.ID)
	}

	// All 3 tracks were now played within 20 minutes (small library <24h).
	// NextTrack must safely fall back to the least-recently-played track (t1) rather than failing!
	now = now.Add(10 * time.Minute)
	t4, err := st.NextTrack(ctx, "groove")
	if err != nil {
		t.Fatalf("small-library fallback failed: %v", err)
	}
	if t4.ID != t1.ID {
		t.Fatalf("expected least-recently-played fallback t1 (%d), got %d", t1.ID, t4.ID)
	}

	// Now heart t2 and advance 50 minutes (>45m liked anti-spam guard, still <24h for everyone):
	// t2 is now exempt from 24h cooldown and MUST be preferred over non-liked t3 (which is still <24h)!
	if _, err := st.AddHeart(ctx, "groove", "listener", t2.Artist, t2.Title, "127.0.0.1"); err != nil {
		t.Fatal(err)
	}
	now = now.Add(50 * time.Minute)
	t5, err := st.NextTrack(ctx, "groove")
	if err != nil {
		t.Fatal(err)
	}
	if t5.ID != t2.ID {
		t.Fatalf("expected liked track t2 (%d) to bypass 24h cooldown after 45m, got %d", t2.ID, t5.ID)
	}

	// Immediately calling NextTrack 5 minutes later must NOT spam liked track t2 back-to-back (<45m guard).
	now = now.Add(5 * time.Minute)
	t6, err := st.NextTrack(ctx, "groove")
	if err != nil {
		t.Fatal(err)
	}
	if t6.ID == t2.ID {
		t.Fatalf("liked anti-spam guard failed: t2 (%d) played back-to-back within 5m", t2.ID)
	}

	// Advance 25 hours: all tracks age out of 24h cooldown and re-enter full-deck rotation cleanly.
	now = now.Add(25 * time.Hour)
	seen := make(map[int64]bool)
	for i := 0; i < 3; i++ {
		tr, err := st.NextTrack(ctx, "groove")
		if err != nil {
			t.Fatal(err)
		}
		seen[tr.ID] = true
		now = now.Add(5 * time.Minute)
	}
	if len(seen) != 3 {
		t.Fatalf("expected all 3 tracks to rotate after 24h window elapsed, got %d unique", len(seen))
	}
}

func TestSmartAutoDJHarmonicAndEnergyFlow(t *testing.T) {
	eLow, eMid, eHigh := 0.25, 0.55, 0.90
	bpm128, bpm126, bpm90 := 128.0, 126.0, 90.0
	prev := &Track{ID: 1, Artist: "DJ A", Album: "A1", Energy: &eHigh, BPM: &bpm128, CamelotKey: "8A"}

	compatible := Track{ID: 2, Artist: "DJ B", Album: "B1", Energy: &eHigh, BPM: &bpm126, CamelotKey: "9A"}
	clashing := Track{ID: 3, Artist: "DJ C", Album: "C1", Energy: &eLow, BPM: &bpm90, CamelotKey: "2B"}
	medium := Track{ID: 4, Artist: "DJ D", Album: "D1", Energy: &eMid, BPM: &bpm126, CamelotKey: "8B"}

	if djTransitionCost(prev, compatible) >= djTransitionCost(prev, clashing) {
		t.Fatalf("expected compatible track cost (%d) < clashing (%d)",
			djTransitionCost(prev, compatible), djTransitionCost(prev, clashing))
	}
	if djTransitionCost(prev, compatible) >= djTransitionCost(prev, medium) {
		t.Fatalf("expected exact energy+harmonic match (%d) < medium (%d)",
			djTransitionCost(prev, compatible), djTransitionCost(prev, medium))
	}
}

func TestPrefetchBoundaryAvoidsBackToBackRepeatInTwoTrackLibrary(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "prefetch.db")

	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	st, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	st.SetRandSource(mrand.NewSource(11))
	st.SetNowFunc(func() time.Time { return now })

	inputs := []ScannedTrackInput{
		{RelPath: "a.mp3", AbsPath: "/radio/fuzz/a.mp3", FileSize: 100, ModTime: 1, Artist: "Artist A", Title: "Song A", Album: "Album A"},
		{RelPath: "b.mp3", AbsPath: "/radio/fuzz/b.mp3", FileSize: 100, ModTime: 1, Artist: "Artist B", Title: "Song B", Album: "Album B"},
	}
	if _, err := st.SyncStationTracks(ctx, "fuzz", inputs, nil); err != nil {
		t.Fatal(err)
	}

	// Track 1 starts playing and is recorded in station_state.
	first, err := st.NextTrack(ctx, "fuzz")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.SetNowPlaying(ctx, NowPlaying{
		TrackID:     first.ID,
		StationSlug: "fuzz",
		Artist:      first.Artist,
		Title:       first.Title,
		Album:       first.Album,
		Duration:    180,
		StartedAtMs: now.UnixMilli(),
	}, true); err != nil {
		t.Fatal(err)
	}

	// Liquidsoap prefetch=2 requests Track 2 while Track 1 is still in station_state.
	now = now.Add(5 * time.Second)
	second, err := st.NextTrack(ctx, "fuzz")
	if err != nil {
		t.Fatal(err)
	}
	if second.ID == first.ID {
		t.Fatalf("prefetch 1 repeated track %d", first.ID)
	}

	// Liquidsoap requests the NEXT track while station_state STILL holds Track 1!
	// Previously loadLastPlayedBoundaryTx used station_state (Track 1) and swapped Track 2 back to front (Track 2 -> Track 2).
	now = now.Add(5 * time.Second)
	third, err := st.NextTrack(ctx, "fuzz")
	if err != nil {
		t.Fatal(err)
	}
	if third.ID == second.ID {
		t.Fatalf("prefetch=2 boundary bug: repeated prefetched track %d back-to-back (sequence: %d -> %d -> %d)",
			second.ID, first.ID, second.ID, third.ID)
	}

	// Same-second consecutive NextTrack calls must also alternate cleanly without repeats.
	fourth, err := st.NextTrack(ctx, "fuzz")
	if err != nil {
		t.Fatal(err)
	}
	if fourth.ID == third.ID {
		t.Fatalf("same-second NextTrack repeated track %d back-to-back", third.ID)
	}

	// Close & reopen DB (losing in-memory lastSelected): persisted tracks.last_played_at > station_state.started_at_ms must still hold.
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	st2, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()
	st2.SetNowFunc(func() time.Time { return now.Add(5 * time.Second) })
	now = now.Add(5 * time.Second)

	// fourth was selected at T+10s (> station_state T+0s); next selection at T+15s must not repeat fourth.
	// Ensure fourth has strictly greater last_played_at than third before reopen check by advancing clock above.
	fifth, err := st2.NextTrack(ctx, "fuzz")
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(5 * time.Second)
	sixth, err := st2.NextTrack(ctx, "fuzz")
	if err != nil {
		t.Fatal(err)
	}
	if sixth.ID == fifth.ID {
		t.Fatalf("post-reopen NextTrack repeated track %d back-to-back", fifth.ID)
	}
}
