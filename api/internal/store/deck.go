package store

import (
	"context"
	"database/sql"
	"errors"
	mrand "math/rand"
	"strings"
	"time"
)

// SyncStationTracks reconciles scanned stable files for a station against SQLite.
//   - Removed files are deleted from `tracks` (cascading from `station_decks`).
//   - Changed files (size or mtime changed) reset duration/cover_hash so they are re-probed.
//   - Newly added files are inserted into `tracks` AND spliced into an existing non-empty
//     `station_decks` queue at random spacing-aware positions WITHOUT resetting the deck.
func (s *Store) SyncStationTracks(ctx context.Context, stationSlug string, scanned []ScannedTrackInput, removeRelPaths []string) (SyncResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var result SyncResult
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return result, err
	}
	defer tx.Rollback()

	existing := make(map[string]Track)
	rows, err := tx.QueryContext(ctx, `
		SELECT id, station_slug, rel_path, abs_path, file_size, mod_time,
		       artist, title, album, duration_sec, cover_hash, track_gain_db
		FROM tracks WHERE station_slug = ?`, stationSlug)
	if err != nil {
		return result, err
	}
	for rows.Next() {
		t, err := scanTrack(rows)
		if err != nil {
			rows.Close()
			return result, err
		}
		existing[t.RelPath] = t
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return result, err
	}

	now := time.Now().Unix()

	for _, rel := range removeRelPaths {
		if t, ok := existing[rel]; ok {
			if _, err := tx.ExecContext(ctx, `DELETE FROM tracks WHERE id = ?`, t.ID); err != nil {
				return result, err
			}
			delete(existing, rel)
			result.Removed++
		}
	}

	var addedTracks []Track
	for _, in := range scanned {
		cur, exists := existing[in.RelPath]
		if !exists {
			res, err := tx.ExecContext(ctx, `
				INSERT INTO tracks (station_slug, rel_path, abs_path, file_size, mod_time, artist, title, album, duration_sec, cover_hash, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?)`,
				stationSlug, in.RelPath, in.AbsPath, in.FileSize, in.ModTime, in.Artist, in.Title, in.Album, now)
			if err != nil {
				return result, err
			}
			id, _ := res.LastInsertId()
			t := Track{
				ID:          id,
				StationSlug: stationSlug,
				RelPath:     in.RelPath,
				AbsPath:     in.AbsPath,
				FileSize:    in.FileSize,
				ModTime:     in.ModTime,
				Artist:      in.Artist,
				Title:       in.Title,
				Album:       in.Album,
			}
			addedTracks = append(addedTracks, t)
			result.Added = append(result.Added, t)
			continue
		}

		if cur.FileSize != in.FileSize || cur.ModTime != in.ModTime || cur.AbsPath != in.AbsPath {
			if _, err := tx.ExecContext(ctx, `
				UPDATE tracks
				SET abs_path = ?, file_size = ?, mod_time = ?, artist = ?, title = ?, album = ?,
				    duration_sec = 0, cover_hash = '', track_gain_db = NULL, updated_at = ?
				WHERE id = ?`,
				in.AbsPath, in.FileSize, in.ModTime, in.Artist, in.Title, in.Album, now, cur.ID); err != nil {
				return result, err
			}
			cur.AbsPath = in.AbsPath
			cur.FileSize = in.FileSize
			cur.ModTime = in.ModTime
			cur.Artist = in.Artist
			cur.Title = in.Title
			cur.Album = in.Album
			cur.DurationSec = 0
			cur.CoverHash = ""
			cur.TrackGainDB = nil
			result.Updated = append(result.Updated, cur)
		}
	}

	// If tracks were added and a non-empty deck already exists for this station,
	// splice the new tracks into random positions in the remaining deck without resetting it.
	if len(addedTracks) > 0 {
		deckTracks, err := loadDeckTx(ctx, tx, stationSlug)
		if err != nil {
			return result, err
		}
		if len(deckTracks) > 0 {
			merged := spliceIntoDeck(deckTracks, addedTracks, s.rng)
			if err := replaceDeckTx(ctx, tx, stationSlug, merged); err != nil {
				return result, err
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return result, err
	}
	return result, nil
}

// NextTrack pops the next track from the station's persistent SQLite deck.
// If the deck is empty, it generates a fresh Fisher-Yates shuffled deck with
// artist/album spacing (avoiding boundary repeats from the last played track)
// and persists it to `station_decks` before popping the head.
// This NEVER modifies `station_state` (now_playing) or `play_history`.
func (s *Store) NextTrack(ctx context.Context, stationSlug string) (*Track, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	// Try popping the head of the existing persistent deck.
	var pos int
	var t Track
	var gain sql.NullFloat64
	err = tx.QueryRowContext(ctx, `
		SELECT d.position, t.id, t.station_slug, t.rel_path, t.abs_path, t.file_size, t.mod_time,
		       t.artist, t.title, t.album, t.duration_sec, t.cover_hash, t.track_gain_db
		FROM station_decks d
		JOIN tracks t ON t.id = d.track_id
		WHERE d.station_slug = ?
		ORDER BY d.position ASC
		LIMIT 1`, stationSlug).Scan(
		&pos, &t.ID, &t.StationSlug, &t.RelPath, &t.AbsPath, &t.FileSize, &t.ModTime,
		&t.Artist, &t.Title, &t.Album, &t.DurationSec, &t.CoverHash, &gain)

	if err == nil {
		if gain.Valid {
			v := gain.Float64
			t.TrackGainDB = &v
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM station_decks WHERE station_slug = ? AND position = ?`, stationSlug, pos); err != nil {
			return nil, err
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		return &t, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}

	// Deck is empty: load all station tracks and build a fresh spaced Fisher-Yates deck.
	allTracks, err := loadStationTracksTx(ctx, tx, stationSlug)
	if err != nil {
		return nil, err
	}
	if len(allTracks) == 0 {
		return nil, ErrNoTracks
	}

	prevTrackID, prevArtist, prevAlbum := loadLastPlayedBoundaryTx(ctx, tx, stationSlug)
	shuffled := ShuffleWithSpacing(allTracks, prevTrackID, prevArtist, prevAlbum, s.rng)

	chosen := shuffled[0]
	remaining := shuffled[1:]

	if err := replaceDeckTx(ctx, tx, stationSlug, remaining); err != nil {
		return nil, err
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &chosen, nil
}

// DeckTrackIDs returns the current remaining persistent deck track IDs for a station (for inspection/tests).
func (s *Store) DeckTrackIDs(ctx context.Context, stationSlug string) ([]int64, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT track_id FROM station_decks WHERE station_slug = ? ORDER BY position ASC`, stationSlug)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// ShuffleWithSpacing performs a Fisher-Yates shuffle on tracks and then applies a
// greedy spacing pass to prevent consecutive same-artist or same-album playback
// (as well as avoiding repeating prevTrackID/prevArtist/prevAlbum at the deck boundary)
// whenever alternative tracks exist.
func ShuffleWithSpacing(tracks []Track, prevTrackID int64, prevArtist, prevAlbum string, rng *mrand.Rand) []Track {
	n := len(tracks)
	deck := make([]Track, n)
	copy(deck, tracks)
	if n <= 1 {
		return deck
	}
	if rng == nil {
		rng = newCryptoSeededRand()
	}

	// 1. Uniform Fisher-Yates shuffle.
	for i := n - 1; i > 0; i-- {
		j := rng.Intn(i + 1)
		deck[i], deck[j] = deck[j], deck[i]
	}

	// 2. Greedy artist/album spacing pass preserving Fisher-Yates randomness.
	// Penalty score (lower is better):
	//   +1000 if immediate boundary repeat of prevTrackID at i==0
	//   +100  if same normalized artist as immediately preceding track
	//   +80   if same normalized album as immediately preceding track
	//   +20   if same normalized artist as track at i-2
	//   +10   if same normalized album as track at i-2
	prevArt1 := normMetaKey(prevArtist)
	prevAlb1 := normMetaKey(prevAlbum)
	var prevArt2, prevAlb2 string

	for i := 0; i < n; i++ {
		bestIdx := i
		bestScore := spacingPenalty(deck[i], i == 0, prevTrackID, prevArt1, prevAlb1, prevArt2, prevAlb2)
		if bestScore > 0 {
			for j := i + 1; j < n; j++ {
				sc := spacingPenalty(deck[j], i == 0, prevTrackID, prevArt1, prevAlb1, prevArt2, prevAlb2)
				if sc < bestScore {
					bestScore = sc
					bestIdx = j
					if bestScore == 0 {
						break
					}
				}
			}
			if bestIdx != i {
				deck[i], deck[bestIdx] = deck[bestIdx], deck[i]
			}
		}

		prevArt2, prevAlb2 = prevArt1, prevAlb1
		prevArt1 = normMetaKey(deck[i].Artist)
		prevAlb1 = normMetaKey(deck[i].Album)
	}

	return deck
}

func spacingPenalty(cand Track, isFirst bool, prevTrackID int64, prevArt1, prevAlb1, prevArt2, prevAlb2 string) int {
	score := 0
	if isFirst && prevTrackID > 0 && cand.ID == prevTrackID {
		score += 1000
	}
	cArt := normMetaKey(cand.Artist)
	cAlb := normMetaKey(cand.Album)
	if cArt != "" {
		if cArt == prevArt1 {
			score += 100
		}
		if cArt == prevArt2 {
			score += 20
		}
	}
	if cAlb != "" {
		if cAlb == prevAlb1 {
			score += 80
		}
		if cAlb == prevAlb2 {
			score += 10
		}
	}
	return score
}

func normMetaKey(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" || s == "unknown artist" || s == "unknown" || s == "various artists" {
		return ""
	}
	return s
}

func spliceIntoDeck(existing, added []Track, rng *mrand.Rand) []Track {
	if rng == nil {
		rng = newCryptoSeededRand()
	}
	// Shuffle added tracks first so multi-track drops aren't grouped in order.
	toInsert := make([]Track, len(added))
	copy(toInsert, added)
	for i := len(toInsert) - 1; i > 0; i-- {
		j := rng.Intn(i + 1)
		toInsert[i], toInsert[j] = toInsert[j], toInsert[i]
	}

	merged := make([]Track, len(existing), len(existing)+len(toInsert))
	copy(merged, existing)

	for _, t := range toInsert {
		// Try several random insertion positions to pick one with minimal artist/album conflict.
		bestPos := rng.Intn(len(merged) + 1)
		bestPen := insertConflict(merged, bestPos, t)
		for tries := 0; tries < 8 && bestPen > 0; tries++ {
			pos := rng.Intn(len(merged) + 1)
			pen := insertConflict(merged, pos, t)
			if pen < bestPen {
				bestPen = pen
				bestPos = pos
			}
		}
		merged = append(merged, Track{})
		copy(merged[bestPos+1:], merged[bestPos:])
		merged[bestPos] = t
	}
	return merged
}

func insertConflict(deck []Track, pos int, cand Track) int {
	pen := 0
	cArt := normMetaKey(cand.Artist)
	cAlb := normMetaKey(cand.Album)
	if pos > 0 {
		prev := deck[pos-1]
		if cArt != "" && cArt == normMetaKey(prev.Artist) {
			pen += 100
		}
		if cAlb != "" && cAlb == normMetaKey(prev.Album) {
			pen += 80
		}
	}
	if pos < len(deck) {
		next := deck[pos]
		if cArt != "" && cArt == normMetaKey(next.Artist) {
			pen += 100
		}
		if cAlb != "" && cAlb == normMetaKey(next.Album) {
			pen += 80
		}
	}
	return pen
}

func loadStationTracksTx(ctx context.Context, tx *sql.Tx, stationSlug string) ([]Track, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT id, station_slug, rel_path, abs_path, file_size, mod_time,
		       artist, title, album, duration_sec, cover_hash, track_gain_db
		FROM tracks WHERE station_slug = ? ORDER BY id ASC`, stationSlug)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Track
	for rows.Next() {
		t, err := scanTrack(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func loadDeckTx(ctx context.Context, tx *sql.Tx, stationSlug string) ([]Track, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT t.id, t.station_slug, t.rel_path, t.abs_path, t.file_size, t.mod_time,
		       t.artist, t.title, t.album, t.duration_sec, t.cover_hash, t.track_gain_db
		FROM station_decks d
		JOIN tracks t ON t.id = d.track_id
		WHERE d.station_slug = ?
		ORDER BY d.position ASC`, stationSlug)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Track
	for rows.Next() {
		t, err := scanTrack(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func replaceDeckTx(ctx context.Context, tx *sql.Tx, stationSlug string, tracks []Track) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM station_decks WHERE station_slug = ?`, stationSlug); err != nil {
		return err
	}
	if len(tracks) == 0 {
		return nil
	}
	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO station_decks (station_slug, position, track_id) VALUES (?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	for i, t := range tracks {
		if _, err := stmt.ExecContext(ctx, stationSlug, i+1, t.ID); err != nil {
			return err
		}
	}
	return nil
}

func loadLastPlayedBoundaryTx(ctx context.Context, tx *sql.Tx, stationSlug string) (int64, string, string) {
	var trackID int64
	var artist, album string
	err := tx.QueryRowContext(ctx, `
		SELECT track_id, artist, album FROM station_state WHERE station_slug = ?`, stationSlug).
		Scan(&trackID, &artist, &album)
	if err == nil && (trackID > 0 || artist != "" || album != "") {
		return trackID, artist, album
	}
	err = tx.QueryRowContext(ctx, `
		SELECT artist, album FROM play_history WHERE station_slug = ? ORDER BY id DESC LIMIT 1`, stationSlug).
		Scan(&artist, &album)
	if err == nil {
		return 0, artist, album
	}
	return 0, "", ""
}
