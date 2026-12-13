package metadata

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

var (
	leadingTrackNumRe = regexp.MustCompile(`^\s*(?:\d{1,3}\s*[-._)]\s*|\[\d{1,3}\]\s*)+`)
	multiSpaceRe      = regexp.MustCompile(`\s+`)
)

// TrackMeta holds cleaned artist/title/album metadata.
type TrackMeta struct {
	Artist string
	Title  string
	Album  string
}

// FromPath derives clean fallback Artist, Title, and Album metadata from a track's
// relative path inside a station folder when ID3/Vorbis tags are absent.
func FromPath(relPath string) TrackMeta {
	relPath = filepath.ToSlash(strings.TrimSpace(relPath))
	base := filepath.Base(relPath)
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)

	stem = cleanToken(stem)
	stem = leadingTrackNumRe.ReplaceAllString(stem, "")
	stem = strings.TrimSpace(stem)

	var artist, title, album string

	// Split "Artist - Title" when present.
	if parts := strings.SplitN(stem, " - ", 2); len(parts) == 2 {
		artist = cleanToken(parts[0])
		title = cleanToken(parts[1])
	} else {
		title = stem
	}

	// Inspect parent directories for fallback Album / Artist.
	dir := filepath.Dir(relPath)
	if dir != "." && dir != "/" && dir != "" {
		segs := strings.Split(dir, "/")
		parent := cleanToken(segs[len(segs)-1])
		if parent != "" {
			if artist == "" {
				if parts := strings.SplitN(parent, " - ", 2); len(parts) == 2 {
					artist = cleanToken(parts[0])
					album = cleanToken(parts[1])
				} else if len(segs) >= 2 {
					artist = cleanToken(segs[len(segs)-2])
					album = parent
				} else {
					album = parent
				}
			} else {
				album = parent
			}
		}
	}

	if artist == "" {
		artist = "Unknown Artist"
	}
	if title == "" {
		title = "Untitled Track"
	}

	return TrackMeta{
		Artist: artist,
		Title:  title,
		Album:  album,
	}
}

// Merge prefers non-empty probed/tag metadata over filename fallback.
func Merge(probed, fallback TrackMeta) TrackMeta {
	out := fallback
	if s := SanitizeSingleLine(probed.Artist); s != "" {
		out.Artist = s
	}
	if s := SanitizeSingleLine(probed.Title); s != "" {
		out.Title = s
	}
	if s := SanitizeSingleLine(probed.Album); s != "" {
		out.Album = s
	}
	if out.Artist == "" {
		out.Artist = "Unknown Artist"
	}
	if out.Title == "" {
		out.Title = "Untitled Track"
	}
	return out
}

// SanitizeSingleLine removes CR/LF and control characters and trims spaces.
func SanitizeSingleLine(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r == '\r' || r == '\n' || r == '\t' {
			b.WriteByte(' ')
			continue
		}
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(multiSpaceRe.ReplaceAllString(b.String(), " "))
}

func cleanToken(s string) string {
	s = strings.ReplaceAll(s, "_", " ")
	return SanitizeSingleLine(s)
}

// BuildLiquidsoapAnnotate formats a Liquidsoap 2.x annotate: URI for request.dynamic.
// All metadata values are quoted and escaped so commas, colons, quotes, and newlines
// cannot break Liquidsoap's annotate parser. When trackGainDB is non-nil, it includes
// liq_normalize_track_gain="<gain> dB" for R128 loudness normalization.
func BuildLiquidsoapAnnotate(trackID int64, stationSlug, relPath, artist, title, album string, trackGainDB *float64, absPath string) (string, error) {
	if strings.ContainsAny(absPath, "\r\n\x00") {
		return "", fmt.Errorf("invalid control character in track path")
	}
	if !filepath.IsAbs(absPath) {
		return "", fmt.Errorf("track path must be absolute: %q", absPath)
	}

	pairs := []string{
		fmt.Sprintf(`radio_track_id=%s`, escapeAnnotateValue(strconv.FormatInt(trackID, 10))),
		fmt.Sprintf(`radio_station=%s`, escapeAnnotateValue(stationSlug)),
		fmt.Sprintf(`radio_rel_path=%s`, escapeAnnotateValue(relPath)),
		fmt.Sprintf(`artist=%s`, escapeAnnotateValue(artist)),
		fmt.Sprintf(`title=%s`, escapeAnnotateValue(title)),
	}
	if a := SanitizeSingleLine(album); a != "" {
		pairs = append(pairs, fmt.Sprintf(`album=%s`, escapeAnnotateValue(a)))
	}
	if trackGainDB != nil {
		gainStr := strconv.FormatFloat(*trackGainDB, 'f', 2, 64) + " dB"
		pairs = append(pairs, fmt.Sprintf(`liq_normalize_track_gain=%s`, escapeAnnotateValue(gainStr)))
	}

	return "annotate:" + strings.Join(pairs, ",") + ":" + absPath, nil
}

func escapeAnnotateValue(v string) string {
	v = SanitizeSingleLine(v)
	v = strings.ReplaceAll(v, `\`, `\\`)
	v = strings.ReplaceAll(v, `"`, `\"`)
	return `"` + v + `"`
}
