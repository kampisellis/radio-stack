package metadata

import (
	"strings"
	"testing"
)

func TestFromPathCleanup(t *testing.T) {
	m := FromPath("01 - Kraftwerk - Autobahn.flac")
	if m.Artist != "Kraftwerk" || m.Title != "Autobahn" {
		t.Fatalf("unexpected metadata: %+v", m)
	}

	m2 := FromPath("Portishead - Dummy/03._Sour_Times.mp3")
	if m2.Artist != "Portishead" || m2.Album != "Dummy" || m2.Title != "Sour Times" {
		t.Fatalf("unexpected album folder metadata: %+v", m2)
	}

	m3 := FromPath("Boards_of_Canada/Music_Has_The_Right/02 - Wildlife_Analysis.ogg")
	if m3.Artist != "Boards of Canada" || m3.Album != "Music Has The Right" || m3.Title != "Wildlife Analysis" {
		t.Fatalf("unexpected nested folder metadata: %+v", m3)
	}
}

func TestBuildLiquidsoapAnnotateEscaping(t *testing.T) {
	gain := -3.80
	uri, err := BuildLiquidsoapAnnotate(
		42,
		"riot",
		"album/01.mp3",
		`Band "Quotes" \ Slash`,
		"Title, With: Punctuation\r\nInjected",
		"Album 1",
		&gain,
		"/mnt/nas-data/Radio/riot/album/01.mp3",
	)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.HasPrefix(uri, "annotate:") {
		t.Fatalf("expected annotate: prefix, got %q", uri)
	}
	if strings.ContainsAny(uri, "\r\n") {
		t.Fatalf("annotate URI must never contain CR/LF: %q", uri)
	}
	if !strings.Contains(uri, `radio_track_id="42"`) {
		t.Fatalf("missing radio_track_id in %q", uri)
	}
	if !strings.Contains(uri, `artist="Band \"Quotes\" \\ Slash"`) {
		t.Fatalf("expected escaped quotes/backslash in %q", uri)
	}
	if !strings.Contains(uri, `liq_normalize_track_gain="-3.80 dB"`) {
		t.Fatalf("expected liq_normalize_track_gain in %q", uri)
	}
	if !strings.HasSuffix(uri, ":/mnt/nas-data/Radio/riot/album/01.mp3") {
		t.Fatalf("expected abs path suffix in %q", uri)
	}

	// Nil gain omits liq_normalize_track_gain cleanly.
	uriNoGain, err := BuildLiquidsoapAnnotate(1, "riot", "a.mp3", "A", "B", "", nil, "/radio/a.mp3")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if strings.Contains(uriNoGain, "liq_normalize_track_gain") {
		t.Fatalf("expected no liq_normalize_track_gain when gain is nil: %q", uriNoGain)
	}

	if _, err := BuildLiquidsoapAnnotate(1, "riot", "a.mp3", "A", "B", "", nil, "relative/a.mp3"); err == nil {
		t.Fatal("expected error for non-absolute track path")
	}
}
