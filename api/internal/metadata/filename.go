package metadata

import (
	"fmt"
	"math"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

var (
	leadingTrackNumRe  = regexp.MustCompile(`^\s*(?:\d{1,3}\s*[-._)]\s*|\[\d{1,3}\]\s*)+`)
	titleTrackPrefixRe = regexp.MustCompile(`^\s*\d{1,2}\s*(?:[.)]\s+|\s+-\s+)`)
	multiSpaceRe       = regexp.MustCompile(`\s+`)
	camelotRe          = regexp.MustCompile(`^0?([1-9]|1[0-2])\s*([abABdDmM])$`)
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

// NormalizeArtistTitle cleans and deduplicates Artist and Title so display is
// strictly "Artist - Title" with no duplicated artist prefix, no 3rd field,
// and clean fallback when artist is missing or embedded in the title tag.
func NormalizeArtistTitle(artist, title string) (string, string) {
	a := SanitizeSingleLine(artist)
	t := SanitizeSingleLine(title)

	// Strip accidental leading track number prefixes in title tags (e.g. "06. Song Name"),
	// only when a non-empty remainder follows.
	if stripped := strings.TrimSpace(titleTrackPrefixRe.ReplaceAllString(t, "")); stripped != "" {
		t = stripped
	}

	isUnknownArtist := a == "" || strings.EqualFold(a, "Unknown Artist") || strings.EqualFold(a, "Unknown")

	// If artist is missing/unknown and title embeds "Artist - Title", split cleanly.
	if isUnknownArtist && t != "" {
		if left, right, ok := splitDashPair(t); ok && left != "" && right != "" {
			a = left
			t = right
			isUnknownArtist = false
		}
	}

	// Deduplicate repeated leading "<Artist> - " prefixes inside Title (up to 2 passes
	// to catch double-prefixed tags like "Fundracar - Fundracar - Song").
	if !isUnknownArtist && t != "" {
		normA := normalizeCompareKey(a)
		for pass := 0; pass < 2; pass++ {
			left, right, ok := splitDashPair(t)
			if !ok || right == "" {
				break
			}
			if normalizeCompareKey(left) == normA {
				t = right
				continue
			}
			break
		}
	}

	// Re-strip accidental track number if it sat right after the duplicated artist prefix.
	if stripped := strings.TrimSpace(titleTrackPrefixRe.ReplaceAllString(t, "")); stripped != "" {
		t = stripped
	}

	return a, t
}

func splitDashPair(s string) (string, string, bool) {
	for _, sep := range []string{" - ", " – ", " — "} {
		if idx := strings.Index(s, sep); idx > 0 {
			left := strings.TrimSpace(s[:idx])
			right := strings.TrimSpace(s[idx+len(sep):])
			if left != "" && right != "" {
				return left, right, true
			}
		}
	}
	return "", "", false
}

func normalizeCompareKey(s string) string {
	return strings.ToLower(strings.TrimSpace(multiSpaceRe.ReplaceAllString(s, " ")))
}

// Merge prefers non-empty probed/tag metadata over filename fallback,
// then normalizes and deduplicates Artist and Title.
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
	out.Artist, out.Title = NormalizeArtistTitle(out.Artist, out.Title)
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

// DJAnnotations holds safe per-track Liquidsoap 2.4.4 Auto-DJ cue and crossfade overrides.
type DJAnnotations struct {
	CueInSec          *float64
	CueOutSec         *float64
	CrossDurationSec  float64
	FadeInSec         float64
	FadeOutSec        float64
	EffectiveDuration float64
}

type stationDJProfile struct {
	defaultCross float64
	minCross     float64
	maxCross     float64
	fadeInRatio  float64
	fadeOutRatio float64
}

func getStationDJProfile(slug string) stationDJProfile {
	switch strings.ToLower(strings.TrimSpace(slug)) {
	case "pulse":
		return stationDJProfile{defaultCross: 9.5, minCross: 6.5, maxCross: 12.0, fadeInRatio: 0.42, fadeOutRatio: 0.92}
	case "nocturne":
		return stationDJProfile{defaultCross: 9.0, minCross: 6.0, maxCross: 11.5, fadeInRatio: 0.44, fadeOutRatio: 0.94}
	case "chilly":
		return stationDJProfile{defaultCross: 8.5, minCross: 5.5, maxCross: 11.0, fadeInRatio: 0.42, fadeOutRatio: 0.92}
	case "groove":
		return stationDJProfile{defaultCross: 8.0, minCross: 5.5, maxCross: 10.5, fadeInRatio: 0.40, fadeOutRatio: 0.90}
	case "fuzz":
		return stationDJProfile{defaultCross: 7.5, minCross: 5.0, maxCross: 9.5, fadeInRatio: 0.38, fadeOutRatio: 0.90}
	case "asphalt":
		return stationDJProfile{defaultCross: 7.0, minCross: 4.5, maxCross: 9.0, fadeInRatio: 0.36, fadeOutRatio: 0.88}
	case "riot":
		return stationDJProfile{defaultCross: 6.0, minCross: 4.0, maxCross: 8.0, fadeInRatio: 0.34, fadeOutRatio: 0.86}
	default:
		return stationDJProfile{defaultCross: 7.5, minCross: 5.0, maxCross: 10.0, fadeInRatio: 0.38, fadeOutRatio: 0.90}
	}
}

// ComputeDJAnnotations derives musically smooth, maximum-safe Liquidsoap 2.4.4 cue
// and equal-power crossfade durations with strict short-track dropout protection.
func ComputeDJAnnotations(stationSlug string, durationSec float64, cueIn, cueOut, introSec, outroSec *float64) DJAnnotations {
	prof := getStationDJProfile(stationSlug)
	out := DJAnnotations{
		CrossDurationSec:  prof.defaultCross,
		FadeInSec:         round2(prof.defaultCross * prof.fadeInRatio),
		FadeOutSec:        round2(prof.defaultCross * prof.fadeOutRatio),
		EffectiveDuration: durationSec,
	}

	effStart := 0.0
	effEnd := durationSec

	if durationSec > 10.0 {
		if cueIn != nil && *cueIn >= 0.20 && *cueIn < durationSec*0.20 {
			v := round2(*cueIn)
			effStart = v
			out.CueInSec = &v
		}
		if cueOut != nil && *cueOut > effStart+8.0 && *cueOut < durationSec-0.15 {
			v := round2(*cueOut)
			effEnd = v
			out.CueOutSec = &v
		}
	}

	effDur := durationSec
	if effEnd > effStart {
		effDur = effEnd - effStart
	}
	out.EffectiveDuration = round2(effDur)

	// Start from the station's full DJ default overlap (never shrink below defaultCross
	// just because a track has a short outro; only expand smoothly for long natural outros).
	targetCross := prof.defaultCross
	if outroSec != nil && *outroSec > prof.defaultCross {
		targetCross = clampFloat(*outroSec*1.08, prof.defaultCross, prof.maxCross)
	}

	// Short-track protection: never exceed 25% of effective playable duration so Liquidsoap
	// crossfade buffers never starve or drop out on short interludes/skits.
	if effDur > 0 {
		maxSafe := effDur * 0.25
		if maxSafe < 0.6 {
			maxSafe = 0.6
		}
		if targetCross > maxSafe {
			targetCross = maxSafe
		}
		if effDur < 12.0 && targetCross > 2.0 {
			targetCross = 2.0
		}
	}

	targetCross = round2(clampFloat(targetCross, 0.5, prof.maxCross))

	// Asymmetric DJ-style equal-power curves: bring the incoming track up audibly in the
	// first ~35-44% of the overlap while the outgoing track fades smoothly across ~86-95%,
	// guaranteeing zero silence gap and zero mid-transition volume dip.
	fadeIn := targetCross * prof.fadeInRatio
	if introSec != nil && *introSec > 0.5 {
		fadeIn = clampFloat(*introSec*0.65, targetCross*0.28, targetCross*0.52)
	}
	fadeOut := targetCross * prof.fadeOutRatio
	if outroSec != nil && *outroSec > targetCross*0.75 {
		fadeOut = clampFloat(*outroSec*0.95, targetCross*0.80, targetCross*0.98)
	}

	out.CrossDurationSec = targetCross
	out.FadeInSec = round2(clampFloat(fadeIn, 0.4, targetCross*0.65))
	out.FadeOutSec = round2(clampFloat(fadeOut, 0.4, targetCross))
	return out
}

func clampFloat(v, lo, hi float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return lo
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

var musicalKeyToCamelot = map[string]string{
	"abm": "1A", "g#m": "1A", "abminor": "1A", "g#minor": "1A",
	"b": "1B", "bmaj": "1B", "bmajor": "1B", "cb": "1B",
	"ebm": "2A", "d#m": "2A", "ebminor": "2A", "d#minor": "2A",
	"f#": "2B", "gb": "2B", "f#maj": "2B", "gbmaj": "2B",
	"bbm": "3A", "a#m": "3A", "bbminor": "3A", "a#minor": "3A",
	"db": "3B", "c#": "3B", "dbmaj": "3B", "c#maj": "3B",
	"fm": "4A", "fminor": "4A",
	"ab": "4B", "g#": "4B", "abmaj": "4B",
	"cm": "5A", "cminor": "5A",
	"eb": "5B", "d#": "5B", "ebmaj": "5B",
	"gm": "6A", "gminor": "6A",
	"bb": "6B", "a#": "6B", "bbmaj": "6B",
	"dm": "7A", "dminor": "7A",
	"f": "7B", "fmaj": "7B", "fmajor": "7B",
	"am": "8A", "aminor": "8A",
	"c": "8B", "cmaj": "8B", "cmajor": "8B",
	"em": "9A", "eminor": "9A",
	"g": "9B", "gmaj": "9B", "gmajor": "9B",
	"bm": "10A", "bminor": "10A",
	"d": "10B", "dmaj": "10B", "dmajor": "10B",
	"f#m": "11A", "gbm": "11A", "f#minor": "11A",
	"a": "11B", "amaj": "11B", "amajor": "11B",
	"c#m": "12A", "dbm": "12A", "c#minor": "12A",
	"e": "12B", "emaj": "12B", "emajor": "12B",
}

// NormalizeCamelotKey converts standard musical or Camelot key tags into canonical
// Camelot notation ("1A".."12B"), returning "" if unrecognized.
func NormalizeCamelotKey(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if m := camelotRe.FindStringSubmatch(s); len(m) == 3 {
		letter := strings.ToUpper(m[2])
		if letter == "M" {
			letter = "A"
		} else if letter == "D" {
			letter = "B"
		}
		return m[1] + letter
	}
	compact := strings.ToLower(strings.ReplaceAll(strings.ReplaceAll(s, " ", ""), "-", ""))
	if cam, ok := musicalKeyToCamelot[compact]; ok {
		return cam
	}
	return ""
}

// CamelotDistance returns the harmonic step distance on the Camelot wheel (0 = exact match,
// 1 = adjacent ±1 or relative A/B, 2..6 = farther apart, -1 = unknown key).
func CamelotDistance(k1, k2 string) int {
	n1, l1, ok1 := parseCamelot(k1)
	n2, l2, ok2 := parseCamelot(k2)
	if !ok1 || !ok2 {
		return -1
	}
	diff := n1 - n2
	if diff < 0 {
		diff = -diff
	}
	if diff > 6 {
		diff = 12 - diff
	}
	if l1 != l2 {
		return diff + 1
	}
	return diff
}

func parseCamelot(k string) (int, byte, bool) {
	k = strings.ToUpper(strings.TrimSpace(k))
	if len(k) < 2 || len(k) > 3 {
		return 0, 0, false
	}
	l := k[len(k)-1]
	if l != 'A' && l != 'B' {
		return 0, 0, false
	}
	n, err := strconv.Atoi(k[:len(k)-1])
	if err != nil || n < 1 || n > 12 {
		return 0, 0, false
	}
	return n, l, true
}

// BuildLiquidsoapAnnotate formats a Liquidsoap 2.x annotate: URI for request.dynamic.
// All metadata values are quoted and escaped so commas, colons, quotes, and newlines
// cannot break Liquidsoap's annotate parser. When trackGainDB is non-nil, it includes
// liq_normalize_track_gain="<gain> dB" for R128 loudness normalization.
func BuildLiquidsoapAnnotate(trackID int64, stationSlug, relPath, artist, title, album string, trackGainDB *float64, absPath string) (string, error) {
	return BuildLiquidsoapAnnotateWithDJ(trackID, stationSlug, relPath, artist, title, album, trackGainDB, nil, absPath)
}

// BuildLiquidsoapAnnotateWithDJ formats a Liquidsoap 2.4.4 annotate: URI including
// optional Smart Auto-DJ cue-in/cue-out and equal-power crossfade overrides.
func BuildLiquidsoapAnnotateWithDJ(trackID int64, stationSlug, relPath, artist, title, album string, trackGainDB *float64, dj *DJAnnotations, absPath string) (string, error) {
	if strings.ContainsAny(absPath, "\r\n\x00") {
		return "", fmt.Errorf("invalid control character in track path")
	}
	if !filepath.IsAbs(absPath) {
		return "", fmt.Errorf("track path must be absolute: %q", absPath)
	}

	normArtist, normTitle := NormalizeArtistTitle(artist, title)
	if normArtist == "" {
		normArtist = SanitizeSingleLine(artist)
	}
	if normTitle == "" {
		normTitle = SanitizeSingleLine(title)
	}

	pairs := []string{
		fmt.Sprintf(`radio_track_id=%s`, escapeAnnotateValue(strconv.FormatInt(trackID, 10))),
		fmt.Sprintf(`radio_station=%s`, escapeAnnotateValue(stationSlug)),
		fmt.Sprintf(`radio_rel_path=%s`, escapeAnnotateValue(relPath)),
		fmt.Sprintf(`artist=%s`, escapeAnnotateValue(normArtist)),
		fmt.Sprintf(`title=%s`, escapeAnnotateValue(normTitle)),
	}
	if a := SanitizeSingleLine(album); a != "" {
		pairs = append(pairs, fmt.Sprintf(`album=%s`, escapeAnnotateValue(a)))
	}
	if trackGainDB != nil {
		gainStr := strconv.FormatFloat(*trackGainDB, 'f', 2, 64) + " dB"
		pairs = append(pairs, fmt.Sprintf(`liq_normalize_track_gain=%s`, escapeAnnotateValue(gainStr)))
	}
	if dj != nil {
		if dj.CueInSec != nil && *dj.CueInSec > 0 {
			pairs = append(pairs, fmt.Sprintf(`liq_cue_in=%s`, escapeAnnotateValue(strconv.FormatFloat(*dj.CueInSec, 'f', 2, 64))))
		}
		if dj.CueOutSec != nil && *dj.CueOutSec > 0 {
			pairs = append(pairs, fmt.Sprintf(`liq_cue_out=%s`, escapeAnnotateValue(strconv.FormatFloat(*dj.CueOutSec, 'f', 2, 64))))
		}
		if dj.CrossDurationSec > 0 {
			pairs = append(pairs, fmt.Sprintf(`liq_cross_duration=%s`, escapeAnnotateValue(strconv.FormatFloat(dj.CrossDurationSec, 'f', 2, 64))))
		}
		if dj.FadeInSec > 0 {
			pairs = append(pairs, fmt.Sprintf(`liq_fade_in=%s`, escapeAnnotateValue(strconv.FormatFloat(dj.FadeInSec, 'f', 2, 64))))
		}
		if dj.FadeOutSec > 0 {
			pairs = append(pairs, fmt.Sprintf(`liq_fade_out=%s`, escapeAnnotateValue(strconv.FormatFloat(dj.FadeOutSec, 'f', 2, 64))))
		}
		if dj.EffectiveDuration > 0 {
			pairs = append(pairs, fmt.Sprintf(`radio_eff_duration=%s`, escapeAnnotateValue(strconv.FormatFloat(dj.EffectiveDuration, 'f', 2, 64))))
		}
	}

	return "annotate:" + strings.Join(pairs, ",") + ":" + absPath, nil
}

func escapeAnnotateValue(v string) string {
	v = SanitizeSingleLine(v)
	v = strings.ReplaceAll(v, `\`, `\\`)
	v = strings.ReplaceAll(v, `"`, `\"`)
	return `"` + v + `"`
}
