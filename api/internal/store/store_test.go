package store

import (
	"context"
	"fmt"
	mrand "math/rand"
	"path/filepath"
	"strings"
	"testing"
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
