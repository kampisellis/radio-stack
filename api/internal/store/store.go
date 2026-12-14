package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	mrand "math/rand"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

const (
	MaxHistoryPerStation = 100
	MaxChatMessages      = 200
	MaxHearts            = 200
)

var (
	ErrNoTracks = errors.New("no tracks available for station")
	ErrNotFound = errors.New("not found")
)

// Track represents a scanned, stable audio file in SQLite.
type Track struct {
	ID          int64   `json:"id"`
	StationSlug string  `json:"station_slug"`
	RelPath     string  `json:"rel_path"`
	AbsPath     string  `json:"abs_path"`
	FileSize    int64   `json:"file_size"`
	ModTime     int64   `json:"mod_time"`
	Artist      string  `json:"artist"`
	Title       string  `json:"title"`
	Album       string  `json:"album"`
	DurationSec float64  `json:"duration_sec"`
	CoverHash   string   `json:"cover_hash"`
	TrackGainDB *float64 `json:"track_gain_db,omitempty"`
}

// NowPlaying represents the active track on a station.
type NowPlaying struct {
	TrackID     int64   `json:"track_id,omitempty"`
	StationSlug string  `json:"station,omitempty"`
	Artist      string  `json:"artist"`
	Title       string  `json:"title"`
	Album       string  `json:"album,omitempty"`
	Cover       string  `json:"cover,omitempty"`
	Duration    float64 `json:"duration"`
	StartedAt   string  `json:"started_at"`
	StartedAtMs int64   `json:"started_at_ms"`
}

// HistoryItem represents a recently played track entry.
type HistoryItem struct {
	ID          int64   `json:"id"`
	StationSlug string  `json:"station"`
	Artist      string  `json:"artist"`
	Title       string  `json:"title"`
	Album       string  `json:"album,omitempty"`
	Cover       string  `json:"cover,omitempty"`
	Duration    float64 `json:"duration"`
	PlayedAt    string  `json:"played_at"`
}

// ChatMessage represents a public live chat entry (never exposes ip_key).
type ChatMessage struct {
	ID          int64  `json:"id"`
	Username    string `json:"username"`
	Message     string `json:"message"`
	StationSlug string `json:"station,omitempty"`
	CreatedAt   string `json:"created_at"`
}

// HeartItem represents a <3_TRACKS entry.
type HeartItem struct {
	ID          int64  `json:"id"`
	StationSlug string `json:"station"`
	Username    string `json:"username"`
	Artist      string `json:"artist"`
	Title       string `json:"title"`
	CreatedAt   string `json:"created_at"`
}

// BanEntry represents a banned normalized IP key.
type BanEntry struct {
	IPKey     string `json:"ip_key"`
	Reason    string `json:"reason,omitempty"`
	CreatedAt string `json:"created_at"`
	ExpiresAt string `json:"expires_at,omitempty"`
}

// ScannedTrackInput carries file metadata from the scanner into SyncStationTracks.
type ScannedTrackInput struct {
	RelPath  string
	AbsPath  string
	FileSize int64
	ModTime  int64
	Artist   string
	Title    string
	Album    string
}

// SyncResult summarizes changes made by SyncStationTracks.
type SyncResult struct {
	Added   []Track
	Updated []Track
	Removed int
}

// Store wraps Pure-Go SQLite persistence for radio-api.
type Store struct {
	db  *sql.DB
	mu  sync.Mutex
	rng *mrand.Rand
}

// Open initializes the SQLite database at dbPath with WAL mode and strict single-writer config.
func Open(dbPath string) (*Store, error) {
	if dbPath != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o750); err != nil {
			return nil, fmt.Errorf("create sqlite parent dir: %w", err)
		}
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("open sqlite %q: %w", dbPath, err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	pragmas := []string{
		"PRAGMA journal_mode=WAL;",
		"PRAGMA busy_timeout=5000;",
		"PRAGMA synchronous=NORMAL;",
		"PRAGMA foreign_keys=ON;",
	}
	for _, p := range pragmas {
		if _, err := db.Exec(p); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("exec %q: %w", p, err)
		}
	}

	if err := migrate(db); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("migrate sqlite schema: %w", err)
	}

	return &Store{
		db:  db,
		rng: newCryptoSeededRand(),
	}, nil
}

// SetRandSource overrides the PRNG (for deterministic unit tests).
func (s *Store) SetRandSource(src mrand.Source) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rng = mrand.New(src)
}

func newCryptoSeededRand() *mrand.Rand {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return mrand.New(mrand.NewSource(time.Now().UnixNano()))
	}
	return mrand.New(mrand.NewSource(int64(binary.LittleEndian.Uint64(b[:]))))
}

// Close closes the underlying SQLite connection.
func (s *Store) Close() error {
	return s.db.Close()
}

// DB exposes the raw *sql.DB for diagnostics/tests.
func (s *Store) DB() *sql.DB {
	return s.db
}

func migrate(db *sql.DB) error {
	const schema = `
CREATE TABLE IF NOT EXISTS tracks (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	station_slug TEXT NOT NULL,
	rel_path TEXT NOT NULL,
	abs_path TEXT NOT NULL,
	file_size INTEGER NOT NULL,
	mod_time INTEGER NOT NULL,
	artist TEXT NOT NULL,
	title TEXT NOT NULL,
	album TEXT NOT NULL DEFAULT '',
	duration_sec REAL NOT NULL DEFAULT 0,
	cover_hash TEXT NOT NULL DEFAULT '',
	track_gain_db REAL,
	updated_at INTEGER NOT NULL,
	UNIQUE(station_slug, rel_path)
);
CREATE INDEX IF NOT EXISTS idx_tracks_station ON tracks(station_slug);
CREATE INDEX IF NOT EXISTS idx_tracks_abs_path ON tracks(abs_path);

CREATE TABLE IF NOT EXISTS station_decks (
	station_slug TEXT NOT NULL,
	position INTEGER NOT NULL,
	track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
	PRIMARY KEY (station_slug, position)
);
CREATE INDEX IF NOT EXISTS idx_station_decks_track ON station_decks(track_id);

CREATE TABLE IF NOT EXISTS station_state (
	station_slug TEXT PRIMARY KEY,
	track_id INTEGER NOT NULL DEFAULT 0,
	artist TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL DEFAULT '',
	album TEXT NOT NULL DEFAULT '',
	cover TEXT NOT NULL DEFAULT '',
	duration_sec REAL NOT NULL DEFAULT 0,
	started_at_ms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS play_history (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	station_slug TEXT NOT NULL,
	artist TEXT NOT NULL,
	title TEXT NOT NULL,
	album TEXT NOT NULL DEFAULT '',
	cover TEXT NOT NULL DEFAULT '',
	duration_sec REAL NOT NULL DEFAULT 0,
	played_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_play_history_station_id ON play_history(station_slug, id DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	username TEXT NOT NULL,
	message TEXT NOT NULL,
	station_slug TEXT NOT NULL DEFAULT '',
	ip_key TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_id ON chat_messages(id DESC);

CREATE TABLE IF NOT EXISTS hearts (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	station_slug TEXT NOT NULL,
	username TEXT NOT NULL,
	artist TEXT NOT NULL,
	title TEXT NOT NULL,
	ip_key TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hearts_id ON hearts(id DESC);

CREATE TABLE IF NOT EXISTS banned_ips (
	ip_key TEXT PRIMARY KEY,
	reason TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL DEFAULT 0
);
`
	_, err := db.Exec(schema)
	if err != nil {
		return err
	}
	// Backfill column on pre-existing databases safely.
	var hasTrackGain bool
	rows, err := db.Query(`PRAGMA table_info(tracks);`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err == nil && name == "track_gain_db" {
			hasTrackGain = true
		}
	}
	rows.Close()
	if !hasTrackGain {
		if _, err := db.Exec(`ALTER TABLE tracks ADD COLUMN track_gain_db REAL;`); err != nil {
			return err
		}
	}
	return nil
}

func scanTrack(scanner interface{ Scan(dest ...any) error }) (Track, error) {
	var t Track
	var gain sql.NullFloat64
	err := scanner.Scan(&t.ID, &t.StationSlug, &t.RelPath, &t.AbsPath, &t.FileSize, &t.ModTime,
		&t.Artist, &t.Title, &t.Album, &t.DurationSec, &t.CoverHash, &gain)
	if err != nil {
		return Track{}, err
	}
	if gain.Valid {
		v := gain.Float64
		t.TrackGainDB = &v
	}
	return t, nil
}

// GetTrackByID returns a single track by ID.
func (s *Store) GetTrackByID(ctx context.Context, id int64) (*Track, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, station_slug, rel_path, abs_path, file_size, mod_time,
		       artist, title, album, duration_sec, cover_hash, track_gain_db
		FROM tracks WHERE id = ?`, id)
	t, err := scanTrack(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	return &t, nil
}

// DeleteTrack removes a single track by ID (cascades to station_decks).
func (s *Store) DeleteTrack(ctx context.Context, id int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `DELETE FROM tracks WHERE id = ?`, id)
	return err
}

// GetTrackByPath finds a track by station + rel_path or abs_path.
func (s *Store) GetTrackByPath(ctx context.Context, stationSlug, absPath, relPath string) (*Track, error) {
	if absPath != "" {
		row := s.db.QueryRowContext(ctx, `
			SELECT id, station_slug, rel_path, abs_path, file_size, mod_time,
			       artist, title, album, duration_sec, cover_hash, track_gain_db
			FROM tracks WHERE station_slug = ? AND abs_path = ? LIMIT 1`, stationSlug, absPath)
		if t, err := scanTrack(row); err == nil {
			return &t, nil
		}
	}
	if relPath != "" {
		row := s.db.QueryRowContext(ctx, `
			SELECT id, station_slug, rel_path, abs_path, file_size, mod_time,
			       artist, title, album, duration_sec, cover_hash, track_gain_db
			FROM tracks WHERE station_slug = ? AND rel_path = ? LIMIT 1`, stationSlug, relPath)
		if t, err := scanTrack(row); err == nil {
			return &t, nil
		}
	}
	return nil, ErrNotFound
}

// UpdateTrackEnrichment updates probed duration, cover hash, R128 track gain, and optionally tags on a track.
// If the track is currently playing in station_state, it also refreshes cover/duration there.
func (s *Store) UpdateTrackEnrichment(ctx context.Context, trackID int64, artist, title, album string, durationSec float64, coverHash string, trackGainDB *float64) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	var curArtist, curTitle, curAlbum, curCover string
	var curDur float64
	var curGain sql.NullFloat64
	var stationSlug string
	err = tx.QueryRowContext(ctx, `
		SELECT station_slug, artist, title, album, duration_sec, cover_hash, track_gain_db
		FROM tracks WHERE id = ?`, trackID).Scan(&stationSlug, &curArtist, &curTitle, &curAlbum, &curDur, &curCover, &curGain)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		return err
	}

	if strings.TrimSpace(artist) != "" {
		curArtist = strings.TrimSpace(artist)
	}
	if strings.TrimSpace(title) != "" {
		curTitle = strings.TrimSpace(title)
	}
	if strings.TrimSpace(album) != "" {
		curAlbum = strings.TrimSpace(album)
	}
	if durationSec > 0 {
		curDur = durationSec
	}
	if coverHash != "" {
		curCover = coverHash
	}
	if trackGainDB != nil {
		curGain = sql.NullFloat64{Float64: *trackGainDB, Valid: true}
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE tracks
		SET artist = ?, title = ?, album = ?, duration_sec = ?, cover_hash = ?, track_gain_db = ?, updated_at = ?
		WHERE id = ?`,
		curArtist, curTitle, curAlbum, curDur, curCover, curGain, time.Now().Unix(), trackID); err != nil {
		return err
	}

	coverURL := ""
	if curCover != "" {
		coverURL = "/covers/" + curCover + ".webp"
	}
	// If this track is currently playing on its station, backfill missing duration/cover.
	if _, err := tx.ExecContext(ctx, `
		UPDATE station_state
		SET duration_sec = CASE WHEN duration_sec <= 0 AND ? > 0 THEN ? ELSE duration_sec END,
		    cover = CASE WHEN cover = '' AND ? != '' THEN ? ELSE cover END
		WHERE station_slug = ? AND track_id = ?`,
		curDur, curDur, coverURL, coverURL, stationSlug, trackID); err != nil {
		return err
	}

	return tx.Commit()
}

// ListStationTracks returns all tracks for a station ordered by ID.
func (s *Store) ListStationTracks(ctx context.Context, stationSlug string) ([]Track, error) {
	rows, err := s.db.QueryContext(ctx, `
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

// SetNowPlaying updates station_state and appends a play_history record, pruning history to MaxHistoryPerStation.
func (s *Store) SetNowPlaying(ctx context.Context, np NowPlaying, recordHistory bool) (*NowPlaying, *HistoryItem, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now().UTC()
	if np.StartedAtMs <= 0 {
		np.StartedAtMs = now.UnixMilli()
	}
	if np.StartedAt == "" {
		np.StartedAt = time.UnixMilli(np.StartedAtMs).UTC().Format(time.RFC3339)
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, nil, err
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO station_state (station_slug, track_id, artist, title, album, cover, duration_sec, started_at_ms)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(station_slug) DO UPDATE SET
			track_id = excluded.track_id,
			artist = excluded.artist,
			title = excluded.title,
			album = excluded.album,
			cover = excluded.cover,
			duration_sec = excluded.duration_sec,
			started_at_ms = excluded.started_at_ms`,
		np.StationSlug, np.TrackID, np.Artist, np.Title, np.Album, np.Cover, np.Duration, np.StartedAtMs); err != nil {
		return nil, nil, err
	}

	var hist *HistoryItem
	if recordHistory {
		playedAt := time.UnixMilli(np.StartedAtMs).UTC()
		res, err := tx.ExecContext(ctx, `
			INSERT INTO play_history (station_slug, artist, title, album, cover, duration_sec, played_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)`,
			np.StationSlug, np.Artist, np.Title, np.Album, np.Cover, np.Duration, playedAt.Unix())
		if err != nil {
			return nil, nil, err
		}
		hid, _ := res.LastInsertId()
		hist = &HistoryItem{
			ID:          hid,
			StationSlug: np.StationSlug,
			Artist:      np.Artist,
			Title:       np.Title,
			Album:       np.Album,
			Cover:       np.Cover,
			Duration:    np.Duration,
			PlayedAt:    playedAt.Format(time.RFC3339),
		}

		// Keep only the latest MaxHistoryPerStation entries for this station.
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM play_history
			WHERE station_slug = ? AND id NOT IN (
				SELECT id FROM play_history
				WHERE station_slug = ?
				ORDER BY id DESC
				LIMIT ?
			)`, np.StationSlug, np.StationSlug, MaxHistoryPerStation); err != nil {
			return nil, nil, err
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, nil, err
	}
	return &np, hist, nil
}

// GetNowPlaying returns the active track for a station, or nil if none has played yet.
func (s *Store) GetNowPlaying(ctx context.Context, stationSlug string) (*NowPlaying, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT station_slug, track_id, artist, title, album, cover, duration_sec, started_at_ms
		FROM station_state WHERE station_slug = ?`, stationSlug)
	var np NowPlaying
	if err := row.Scan(&np.StationSlug, &np.TrackID, &np.Artist, &np.Title, &np.Album,
		&np.Cover, &np.Duration, &np.StartedAtMs); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	if np.Title == "" && np.Artist == "" {
		return nil, nil
	}
	if np.StartedAtMs > 0 {
		np.StartedAt = time.UnixMilli(np.StartedAtMs).UTC().Format(time.RFC3339)
	}
	return &np, nil
}

// GetAllNowPlaying returns a map of station_slug -> *NowPlaying.
func (s *Store) GetAllNowPlaying(ctx context.Context) (map[string]*NowPlaying, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT station_slug, track_id, artist, title, album, cover, duration_sec, started_at_ms
		FROM station_state`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make(map[string]*NowPlaying)
	for rows.Next() {
		var np NowPlaying
		if err := rows.Scan(&np.StationSlug, &np.TrackID, &np.Artist, &np.Title, &np.Album,
			&np.Cover, &np.Duration, &np.StartedAtMs); err != nil {
			return nil, err
		}
		if np.Title == "" && np.Artist == "" {
			continue
		}
		if np.StartedAtMs > 0 {
			np.StartedAt = time.UnixMilli(np.StartedAtMs).UTC().Format(time.RFC3339)
		}
		copyNP := np
		out[np.StationSlug] = &copyNP
	}
	return out, rows.Err()
}

// GetHistory returns recent play_history entries for a station, newest first.
func (s *Store) GetHistory(ctx context.Context, stationSlug string, limit int) ([]HistoryItem, error) {
	if limit <= 0 || limit > MaxHistoryPerStation {
		limit = MaxHistoryPerStation
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, station_slug, artist, title, album, cover, duration_sec, played_at
		FROM play_history
		WHERE station_slug = ?
		ORDER BY id DESC
		LIMIT ?`, stationSlug, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]HistoryItem, 0)
	for rows.Next() {
		var h HistoryItem
		var ts int64
		if err := rows.Scan(&h.ID, &h.StationSlug, &h.Artist, &h.Title, &h.Album, &h.Cover, &h.Duration, &ts); err != nil {
			return nil, err
		}
		h.PlayedAt = time.Unix(ts, 0).UTC().Format(time.RFC3339)
		out = append(out, h)
	}
	return out, rows.Err()
}

// AddChatMessage inserts a chat message and prunes chat_messages to MaxChatMessages.
func (s *Store) AddChatMessage(ctx context.Context, username, message, stationSlug, ipKey string) (*ChatMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now().UTC()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	res, err := tx.ExecContext(ctx, `
		INSERT INTO chat_messages (username, message, station_slug, ip_key, created_at)
		VALUES (?, ?, ?, ?, ?)`, username, message, stationSlug, ipKey, now.Unix())
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()

	if _, err := tx.ExecContext(ctx, `
		DELETE FROM chat_messages
		WHERE id NOT IN (
			SELECT id FROM chat_messages ORDER BY id DESC LIMIT ?
		)`, MaxChatMessages); err != nil {
		return nil, err
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}

	return &ChatMessage{
		ID:          id,
		Username:    username,
		Message:     message,
		StationSlug: stationSlug,
		CreatedAt:   now.Format(time.RFC3339),
	}, nil
}

// ListChatMessages returns recent chat messages ordered oldest-to-newest (ready for UI append).
func (s *Store) ListChatMessages(ctx context.Context, limit int) ([]ChatMessage, error) {
	if limit <= 0 || limit > MaxChatMessages {
		limit = MaxChatMessages
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, username, message, station_slug, created_at
		FROM (
			SELECT id, username, message, station_slug, created_at
			FROM chat_messages
			ORDER BY id DESC
			LIMIT ?
		) sub
		ORDER BY id ASC`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]ChatMessage, 0)
	for rows.Next() {
		var m ChatMessage
		var ts int64
		if err := rows.Scan(&m.ID, &m.Username, &m.Message, &m.StationSlug, &ts); err != nil {
			return nil, err
		}
		m.CreatedAt = time.Unix(ts, 0).UTC().Format(time.RFC3339)
		out = append(out, m)
	}
	return out, rows.Err()
}

// DeleteChatMessage removes a single chat message by ID.
func (s *Store) DeleteChatMessage(ctx context.Context, id int64) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	res, err := s.db.ExecContext(ctx, `DELETE FROM chat_messages WHERE id = ?`, id)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// ClearChat deletes all chat messages.
func (s *Store) ClearChat(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `DELETE FROM chat_messages`)
	return err
}

// AddHeart records a <3_TRACKS entry and prunes hearts to MaxHearts.
func (s *Store) AddHeart(ctx context.Context, stationSlug, username, artist, title, ipKey string) (*HeartItem, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now().UTC()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	res, err := tx.ExecContext(ctx, `
		INSERT INTO hearts (station_slug, username, artist, title, ip_key, created_at)
		VALUES (?, ?, ?, ?, ?, ?)`, stationSlug, username, artist, title, ipKey, now.Unix())
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()

	if _, err := tx.ExecContext(ctx, `
		DELETE FROM hearts
		WHERE id NOT IN (
			SELECT id FROM hearts ORDER BY id DESC LIMIT ?
		)`, MaxHearts); err != nil {
		return nil, err
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}

	return &HeartItem{
		ID:          id,
		StationSlug: stationSlug,
		Username:    username,
		Artist:      artist,
		Title:       title,
		CreatedAt:   now.Format(time.RFC3339),
	}, nil
}

// ListHearts returns recent <3_TRACKS entries, newest first.
func (s *Store) ListHearts(ctx context.Context, limit int) ([]HeartItem, error) {
	if limit <= 0 || limit > MaxHearts {
		limit = MaxHearts
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, station_slug, username, artist, title, created_at
		FROM hearts
		ORDER BY id DESC
		LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]HeartItem, 0)
	for rows.Next() {
		var h HeartItem
		var ts int64
		if err := rows.Scan(&h.ID, &h.StationSlug, &h.Username, &h.Artist, &h.Title, &ts); err != nil {
			return nil, err
		}
		h.CreatedAt = time.Unix(ts, 0).UTC().Format(time.RFC3339)
		out = append(out, h)
	}
	return out, rows.Err()
}

// ClearHearts deletes all <3_TRACKS entries.
func (s *Store) ClearHearts(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `DELETE FROM hearts`)
	return err
}

// BanIP inserts or updates a normalized IP ban (expiresAt == 0 means permanent).
func (s *Store) BanIP(ctx context.Context, ipKey, reason string, expiresAt int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO banned_ips (ip_key, reason, created_at, expires_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(ip_key) DO UPDATE SET
			reason = excluded.reason,
			created_at = excluded.created_at,
			expires_at = excluded.expires_at`,
		ipKey, reason, time.Now().UTC().Unix(), expiresAt)
	return err
}

// UnbanIP removes an IP ban.
func (s *Store) UnbanIP(ctx context.Context, ipKey string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.ExecContext(ctx, `DELETE FROM banned_ips WHERE ip_key = ?`, ipKey)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// IsIPBanned reports whether ipKey currently has an active ban.
func (s *Store) IsIPBanned(ctx context.Context, ipKey string) (bool, error) {
	var expiresAt int64
	err := s.db.QueryRowContext(ctx, `SELECT expires_at FROM banned_ips WHERE ip_key = ?`, ipKey).Scan(&expiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if expiresAt > 0 && time.Now().UTC().Unix() >= expiresAt {
		_, _ = s.UnbanIP(ctx, ipKey)
		return false, nil
	}
	return true, nil
}

// ListBans returns all active bans.
func (s *Store) ListBans(ctx context.Context) ([]BanEntry, error) {
	now := time.Now().UTC().Unix()
	rows, err := s.db.QueryContext(ctx, `
		SELECT ip_key, reason, created_at, expires_at
		FROM banned_ips
		WHERE expires_at = 0 OR expires_at > ?
		ORDER BY created_at DESC`, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]BanEntry, 0)
	for rows.Next() {
		var b BanEntry
		var createdAt, expiresAt int64
		if err := rows.Scan(&b.IPKey, &b.Reason, &createdAt, &expiresAt); err != nil {
			return nil, err
		}
		b.CreatedAt = time.Unix(createdAt, 0).UTC().Format(time.RFC3339)
		if expiresAt > 0 {
			b.ExpiresAt = time.Unix(expiresAt, 0).UTC().Format(time.RFC3339)
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// Prune runs periodic housekeeping across play_history, chat_messages, hearts, and expired bans.
func (s *Store) Prune(ctx context.Context, stationSlugs []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	for _, slug := range stationSlugs {
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM play_history
			WHERE station_slug = ? AND id NOT IN (
				SELECT id FROM play_history
				WHERE station_slug = ?
				ORDER BY id DESC
				LIMIT ?
			)`, slug, slug, MaxHistoryPerStation); err != nil {
			return err
		}
	}

	if _, err := tx.ExecContext(ctx, `
		DELETE FROM chat_messages
		WHERE id NOT IN (
			SELECT id FROM chat_messages ORDER BY id DESC LIMIT ?
		)`, MaxChatMessages); err != nil {
		return err
	}

	if _, err := tx.ExecContext(ctx, `
		DELETE FROM hearts
		WHERE id NOT IN (
			SELECT id FROM hearts ORDER BY id DESC LIMIT ?
		)`, MaxHearts); err != nil {
		return err
	}

	if _, err := tx.ExecContext(ctx, `
		DELETE FROM banned_ips WHERE expires_at > 0 AND expires_at <= ?`,
		time.Now().UTC().Unix()); err != nil {
		return err
	}

	return tx.Commit()
}
