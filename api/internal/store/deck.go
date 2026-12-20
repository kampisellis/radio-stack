package store

import (
	"context"
	"database/sql"
	"math"
	mrand "math/rand"
	"sort"
	"strings"
	"time"

	"radio-api/internal/metadata"
)

const (
	// NoRepeatWindow enforces that no track repeats on the same station within 24 hours
	// (unless the station library is smaller than 24h or the track is liked).
	NoRepeatWindow = 24 * time.Hour
	// LikedRepeatWindow prevents a liked track (exempt from the 24h cooldown) from
	// spamming back-to-back on the same station.
	LikedRepeatWindow = 45 * time.Minute
	// djLookaheadWindow bounds the Auto-DJ harmonic/energy search window inside the
	// shuffled deck so full-deck randomness is preserved while transitions flow smoothly.
	djLookaheadWindow = 14
)

// SyncStationTracks reconciles scanned stable files for a station against SQLite.
//   - Removed files are deleted from `tracks` (cascading from `station_decks`).
//   - Changed files (size or mtime changed) reset duration/cover_hash/acoustic analysis so they are re-probed.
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
	rows, err := tx.QueryContext(ctx, `SELECT `+trackSelectCols+` FROM tracks WHERE station_slug = ?`, stationSlug)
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

	now := s.nowUTC().Unix()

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
				    duration_sec = 0, cover_hash = '', track_gain_db = NULL,
				    cue_in_sec = NULL, cue_out_sec = NULL, intro_sec = NULL, outro_sec = NULL,
				    energy = NULL, bpm = NULL, camelot_key = '', analysis_version = 0, updated_at = ?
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
			cur.CueInSec = nil
			cur.CueOutSec = nil
			cur.IntroSec = nil
			cur.OutroSec = nil
			cur.Energy = nil
			cur.BPM = nil
			cur.CamelotKey = ""
			cur.AnalysisVersion = 0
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

// NextTrack pops the next track from the station's persistent SQLite deck while enforcing:
//  1. 24-hour no-repeat cooldown persisted in SQLite `tracks.last_played_at`.
//  2. Liked tracks exemption (`hearts` table for this station) with a 45-minute anti-spam guard.
//  3. Safe least-recently-played fallback for small libraries (<24h of music) so the station never goes silent.
//  4. Full-deck Fisher-Yates shuffle with artist/album spacing and Smart Auto-DJ harmonic/energy flow.
//
// This NEVER modifies `station_state` (now_playing) or `play_history`.
func (s *Store) NextTrack(ctx context.Context, stationSlug string) (*Track, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	nowUnix := s.nowUTC().Unix()
	likedSet, err := loadLikedTrackKeysTx(ctx, tx, stationSlug)
	if err != nil {
		return nil, err
	}
	prevTrackID, prevArtist, prevAlbum, prevTrack := loadLastPlayedBoundaryTx(ctx, tx, stationSlug, s.lastSelected[stationSlug])

	// 1. Inspect existing persistent deck for the first track eligible under the 24h + liked rule.
	deckEntries, err := loadDeckEntriesTx(ctx, tx, stationSlug)
	if err != nil {
		return nil, err
	}
	if len(deckEntries) > 0 {
		for _, entry := range deckEntries {
			if isTrackEligible(entry.track, nowUnix, likedSet, prevTrackID) {
				if _, err := tx.ExecContext(ctx, `DELETE FROM station_decks WHERE station_slug = ? AND position = ?`, stationSlug, entry.position); err != nil {
					return nil, err
				}
				if _, err := tx.ExecContext(ctx, `UPDATE tracks SET last_played_at = ? WHERE id = ?`, nowUnix, entry.track.ID); err != nil {
					return nil, err
				}
				entry.track.LastPlayedAt = nowUnix
				if err := tx.Commit(); err != nil {
					return nil, err
				}
				s.lastSelected[stationSlug] = entry.track.ID
				t := entry.track
				return &t, nil
			}
		}
		// Remaining deck tracks are all inside their 24h cooldown; clear stale deck and rebuild cleanly below.
	}

	// 2. Deck is empty (or no remaining deck track is eligible): load all station tracks.
	allTracks, err := loadStationTracksTx(ctx, tx, stationSlug)
	if err != nil {
		return nil, err
	}
	if len(allTracks) == 0 {
		return nil, ErrNoTracks
	}

	// 3. Partition into eligible tracks (outside 24h window OR liked outside 45m anti-spam window).
	eligible := make([]Track, 0, len(allTracks))
	for _, tr := range allTracks {
		if isTrackEligible(tr, nowUnix, likedSet, prevTrackID) {
			eligible = append(eligible, tr)
		}
	}

	// 4. Safe fallback for small libraries (<24h): pick least-recently-played tracks
	// so the station never goes silent, while avoiding immediate repeat when >1 track exists.
	var pool []Track
	if len(eligible) > 0 {
		pool = eligible
	} else {
		pool = buildLeastRecentlyPlayedFallback(allTracks, prevTrackID, prevArtist, prevAlbum)
	}

	shuffled := shuffleWithSmartDJ(pool, prevTrackID, prevArtist, prevAlbum, prevTrack, s.rng)
	chosen := shuffled[0]
	remaining := shuffled[1:]

	if err := replaceDeckTx(ctx, tx, stationSlug, remaining); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE tracks SET last_played_at = ? WHERE id = ?`, nowUnix, chosen.ID); err != nil {
		return nil, err
	}
	chosen.LastPlayedAt = nowUnix

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.lastSelected[stationSlug] = chosen.ID
	return &chosen, nil
}

func isTrackEligible(tr Track, nowUnix int64, likedSet map[string]struct{}, prevTrackID int64) bool {
	if tr.LastPlayedAt <= 0 {
		return true
	}
	elapsed := time.Duration(nowUnix-tr.LastPlayedAt) * time.Second
	if elapsed >= NoRepeatWindow {
		return true
	}
	// Liked tracks are exempt from the 24h cooldown, subject to a 45m anti-spam guard
	// and never repeating immediately back-to-back.
	if _, liked := likedSet[likedTrackKey(tr.Artist, tr.Title)]; liked {
		if prevTrackID > 0 && tr.ID == prevTrackID {
			return false
		}
		return elapsed >= LikedRepeatWindow
	}
	return false
}

// buildLeastRecentlyPlayedFallback selects tracks ordered by oldest last_played_at first
// when a small library has played every track within the last 24h. It preserves spacing
// and picks from the oldest cohort so rotation stays fair and never stalls.
func buildLeastRecentlyPlayedFallback(allTracks []Track, prevTrackID int64, prevArtist, prevAlbum string) []Track {
	sorted := make([]Track, len(allTracks))
	copy(sorted, allTracks)
	sort.SliceStable(sorted, func(i, j int) bool {
		if sorted[i].LastPlayedAt != sorted[j].LastPlayedAt {
			return sorted[i].LastPlayedAt < sorted[j].LastPlayedAt
		}
		return sorted[i].ID < sorted[j].ID
	})
	if len(sorted) <= 1 {
		return sorted
	}
	// If the single oldest track happens to be the immediately previous track (only possible with
	// synthetic equal timestamps), move a non-repeating candidate to index 0.
	if prevTrackID > 0 && sorted[0].ID == prevTrackID {
		sorted[0], sorted[1] = sorted[1], sorted[0]
	}
	// Return the oldest track first (strictly least-recently-played), with remaining tracks
	// available for spacing if timestamps tie.
	oldestTs := sorted[0].LastPlayedAt
	prevArt := normMetaKey(prevArtist)
	prevAlb := normMetaKey(prevAlbum)
	bestIdx := 0
	bestPen := spacingPenalty(sorted[0], true, prevTrackID, prevArt, prevAlb, "", "")
	// Allow swapping among tracks within 60s of the oldest timestamp to avoid back-to-back artist/album.
	for i := 1; i < len(sorted) && sorted[i].LastPlayedAt-oldestTs <= 60; i++ {
		pen := spacingPenalty(sorted[i], true, prevTrackID, prevArt, prevAlb, "", "")
		if pen < bestPen {
			bestPen = pen
			bestIdx = i
			if bestPen == 0 {
				break
			}
		}
	}
	// Return just the oldest cohort (size 1..len) with bestIdx placed cleanly at head by returning
	// a single-track slice if timestamps are distinct, forcing fresh least-recently-played selection
	// on every subsequent call until tracks age out of 24h.
	return []Track{sorted[bestIdx]}
}

func likedTrackKey(artist, title string) string {
	a, t := metadata.NormalizeArtistTitle(artist, title)
	if a == "" {
		a = artist
	}
	if t == "" {
		t = title
	}
	return strings.ToLower(strings.TrimSpace(a)) + "\x00" + strings.ToLower(strings.TrimSpace(t))
}

func loadLikedTrackKeysTx(ctx context.Context, tx *sql.Tx, stationSlug string) (map[string]struct{}, error) {
	rows, err := tx.QueryContext(ctx, `SELECT artist, title FROM hearts WHERE station_slug = ?`, stationSlug)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	set := make(map[string]struct{})
	for rows.Next() {
		var artist, title string
		if err := rows.Scan(&artist, &title); err != nil {
			return nil, err
		}
		k := likedTrackKey(artist, title)
		if k != "\x00" {
			set[k] = struct{}{}
		}
	}
	return set, rows.Err()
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
// greedy spacing + Smart Auto-DJ flow pass to prevent consecutive same-artist or
// same-album playback (as well as avoiding repeating prevTrackID/prevArtist/prevAlbum
// at the deck boundary) while favoring smooth energy/harmonic/BPM transitions.
func ShuffleWithSpacing(tracks []Track, prevTrackID int64, prevArtist, prevAlbum string, rng *mrand.Rand) []Track {
	return shuffleWithSmartDJ(tracks, prevTrackID, prevArtist, prevAlbum, nil, rng)
}

func shuffleWithSmartDJ(tracks []Track, prevTrackID int64, prevArtist, prevAlbum string, prevTrack *Track, rng *mrand.Rand) []Track {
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

	// 2. Greedy artist/album spacing + bounded-window Smart Auto-DJ transition scoring.
	// Hard spacing penalties dominate (1000 / 100 / 80 / 20 / 10); soft DJ flow cost (0..18)
	// breaks ties smoothly within the next djLookaheadWindow tracks without destroying shuffle variety.
	prevArt1 := normMetaKey(prevArtist)
	prevAlb1 := normMetaKey(prevAlbum)
	var prevArt2, prevAlb2 string
	curPrev := prevTrack

	for i := 0; i < n; i++ {
		bestIdx := i
		bestSpacing := spacingPenalty(deck[i], i == 0, prevTrackID, prevArt1, prevAlb1, prevArt2, prevAlb2)
		bestDJ := djTransitionCost(curPrev, deck[i])

		// If current candidate has spacing conflict, scan full tail for zero-conflict;
		// otherwise scan bounded djLookaheadWindow for best DJ flow among zero-conflict candidates.
		scanLimit := n
		if bestSpacing == 0 && i+djLookaheadWindow < scanLimit {
			scanLimit = i + djLookaheadWindow
		}

		for j := i + 1; j < scanLimit; j++ {
			sp := spacingPenalty(deck[j], i == 0, prevTrackID, prevArt1, prevAlb1, prevArt2, prevAlb2)
			if sp > bestSpacing {
				continue
			}
			dj := djTransitionCost(curPrev, deck[j])
			if sp < bestSpacing || (sp == bestSpacing && dj < bestDJ) {
				bestSpacing = sp
				bestDJ = dj
				bestIdx = j
				if bestSpacing == 0 && bestDJ <= 1 {
					break
				}
			}
		}

		if bestIdx != i {
			deck[i], deck[bestIdx] = deck[bestIdx], deck[i]
		}

		prevArt2, prevAlb2 = prevArt1, prevAlb1
		prevArt1 = normMetaKey(deck[i].Artist)
		prevAlb1 = normMetaKey(deck[i].Album)
		trCopy := deck[i]
		curPrev = &trCopy
	}

	return deck
}

// djTransitionCost returns a soft compatibility cost (0 = ideal DJ transition, higher = rougher)
// based on energy continuity, Camelot harmonic distance, and BPM proximity when available.
func djTransitionCost(prev *Track, cand Track) int {
	if prev == nil {
		return 0
	}
	cost := 0

	// 1. Energy smoothness (0..8 pts): avoid jarring cliffs between quiet ambient and loud bangers.
	if prev.Energy != nil && cand.Energy != nil {
		diff := math.Abs(*prev.Energy - *cand.Energy)
		switch {
		case diff <= 0.15:
			// ideal smooth energy match
		case diff <= 0.30:
			cost += 2
		case diff <= 0.50:
			cost += 5
		default:
			cost += 8
		}
	}

	// 2. Camelot harmonic compatibility (0..6 pts) when key tags are known.
	if prev.CamelotKey != "" && cand.CamelotKey != "" {
		dist := metadata.CamelotDistance(prev.CamelotKey, cand.CamelotKey)
		switch {
		case dist == 0 || dist == 1:
			// harmonically compatible (same key, ±1 on wheel, or relative major/minor)
		case dist == 2:
			cost += 2
		case dist > 2:
			cost += 6
		}
	}

	// 3. BPM proximity (0..6 pts, including half/double-time compatibility) when BPM tags are known.
	if prev.BPM != nil && cand.BPM != nil && *prev.BPM > 40 && *cand.BPM > 40 {
		pBPM := *prev.BPM
		cBPM := *cand.BPM
		ratio := cBPM / pBPM
		if ratio > 1.75 && ratio < 2.25 {
			ratio /= 2.0
		} else if ratio > 0.44 && ratio < 0.58 {
			ratio *= 2.0
		}
		pctDiff := math.Abs(ratio - 1.0)
		switch {
		case pctDiff <= 0.06:
			// tight beatmatch range (±6%)
		case pctDiff <= 0.12:
			cost += 2
		default:
			cost += 6
		}
	}

	return cost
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

type deckEntry struct {
	position int
	track    Track
}

func loadDeckEntriesTx(ctx context.Context, tx *sql.Tx, stationSlug string) ([]deckEntry, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT d.position, `+trackSelectColsPrefixed+`
		FROM station_decks d
		JOIN tracks t ON t.id = d.track_id
		WHERE d.station_slug = ?
		ORDER BY d.position ASC`, stationSlug)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []deckEntry
	for rows.Next() {
		var pos int
		var t Track
		var gain, cueIn, cueOut, intro, outro, energy, bpm sql.NullFloat64
		if err := rows.Scan(
			&pos,
			&t.ID, &t.StationSlug, &t.RelPath, &t.AbsPath, &t.FileSize, &t.ModTime,
			&t.Artist, &t.Title, &t.Album, &t.DurationSec, &t.CoverHash, &gain,
			&cueIn, &cueOut, &intro, &outro, &energy, &bpm, &t.CamelotKey, &t.AnalysisVersion, &t.LastPlayedAt,
		); err != nil {
			return nil, err
		}
		t.TrackGainDB = nullFloatPtr(gain)
		t.CueInSec = nullFloatPtr(cueIn)
		t.CueOutSec = nullFloatPtr(cueOut)
		t.IntroSec = nullFloatPtr(intro)
		t.OutroSec = nullFloatPtr(outro)
		t.Energy = nullFloatPtr(energy)
		t.BPM = nullFloatPtr(bpm)
		out = append(out, deckEntry{position: pos, track: t})
	}
	return out, rows.Err()
}

func loadStationTracksTx(ctx context.Context, tx *sql.Tx, stationSlug string) ([]Track, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT `+trackSelectCols+`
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
		SELECT `+trackSelectColsPrefixed+`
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

func loadLastPlayedBoundaryTx(ctx context.Context, tx *sql.Tx, stationSlug string, lastSelectedID int64) (int64, string, string, *Track) {
	var stateTrackID int64
	var stateArtist, stateAlbum string
	var stateStartedAtMs int64
	stateErr := tx.QueryRowContext(ctx, `
		SELECT track_id, artist, album, started_at_ms FROM station_state WHERE station_slug = ?`, stationSlug).
		Scan(&stateTrackID, &stateArtist, &stateAlbum, &stateStartedAtMs)
	hasState := stateErr == nil && (stateTrackID > 0 || stateArtist != "" || stateAlbum != "")
	stateUnix := stateStartedAtMs / 1000

	// Query the most recently selected/played track row (captures Liquidsoap prefetch=2 ahead of on_track).
	var latestTrack *Track
	row := tx.QueryRowContext(ctx, `
		SELECT `+trackSelectCols+`
		FROM tracks
		WHERE station_slug = ? AND last_played_at > 0
		ORDER BY last_played_at DESC, id DESC
		LIMIT 1`, stationSlug)
	if t, scanErr := scanTrack(row); scanErr == nil {
		latestTrack = &t
	}

	// Break same-second ties using the last in-process NextTrack selection when still current.
	if lastSelectedID > 0 {
		selRow := tx.QueryRowContext(ctx, `
			SELECT `+trackSelectCols+`
			FROM tracks
			WHERE station_slug = ? AND id = ? AND last_played_at > 0`, stationSlug, lastSelectedID)
		if sel, scanErr := scanTrack(selRow); scanErr == nil {
			if latestTrack == nil || sel.LastPlayedAt >= latestTrack.LastPlayedAt {
				latestTrack = &sel
			}
		}
	}

	// Prefer the most recently selected/prefetched track whenever it is newer than station_state
	// (or selected in the same second as a different track from station_state).
	if latestTrack != nil {
		if !hasState || latestTrack.LastPlayedAt > stateUnix ||
			(latestTrack.LastPlayedAt == stateUnix && latestTrack.ID != stateTrackID && lastSelectedID == latestTrack.ID) {
			return latestTrack.ID, latestTrack.Artist, latestTrack.Album, latestTrack
		}
	}

	if hasState {
		var tr *Track
		if stateTrackID > 0 {
			r := tx.QueryRowContext(ctx, `SELECT `+trackSelectCols+` FROM tracks WHERE id = ?`, stateTrackID)
			if t, scanErr := scanTrack(r); scanErr == nil {
				tr = &t
			}
		}
		return stateTrackID, stateArtist, stateAlbum, tr
	}

	var artist, album string
	err := tx.QueryRowContext(ctx, `
		SELECT artist, album FROM play_history WHERE station_slug = ? ORDER BY id DESC LIMIT 1`, stationSlug).
		Scan(&artist, &album)
	if err == nil {
		return 0, artist, album, nil
	}
	return 0, "", "", nil
}
