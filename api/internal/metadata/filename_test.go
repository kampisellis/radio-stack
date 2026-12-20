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

func TestNormalizeArtistTitleDeduplication(t *testing.T) {
	cases := []struct {
		inArtist, inTitle     string
		wantArtist, wantTitle string
	}{
		{"Fundracar", "Fundracar - Το Ξέρω Θέλεις Κι Εσύ", "Fundracar", "Το Ξέρω Θέλεις Κι Εσύ"},
		{"Fundracar", "Fundracar - Fundracar - Πολλές Φορές", "Fundracar", "Πολλές Φορές"},
		{"Social Waste", "06. Mes sto krasi mou vlepo thalasses", "Social Waste", "Mes sto krasi mou vlepo thalasses"},
		{"Unknown Artist", "Emilie Simon - Désert", "Emilie Simon", "Désert"},
		{"", "Thievery Corporation – Lebanese Blonde", "Thievery Corporation", "Lebanese Blonde"},
		{"1000mods", "1984", "1000mods", "1984"},
		{"WITCH", "Lazy Bones", "WITCH", "Lazy Bones"},
	}
	for _, tc := range cases {
		a, ti := NormalizeArtistTitle(tc.inArtist, tc.inTitle)
		if a != tc.wantArtist || ti != tc.wantTitle {
			t.Fatalf("NormalizeArtistTitle(%q, %q) = (%q, %q), want (%q, %q)",
				tc.inArtist, tc.inTitle, a, ti, tc.wantArtist, tc.wantTitle)
		}
	}
}

func TestCamelotNormalizationAndDistance(t *testing.T) {
	if got := NormalizeCamelotKey("Am"); got != "8A" {
		t.Fatalf("Am -> %q, want 8A", got)
	}
	if got := NormalizeCamelotKey("C"); got != "8B" {
		t.Fatalf("C -> %q, want 8B", got)
	}
	if got := NormalizeCamelotKey("09a"); got != "9A" {
		t.Fatalf("09a -> %q, want 9A", got)
	}
	if d := CamelotDistance("8A", "8A"); d != 0 {
		t.Fatalf("8A-8A dist=%d, want 0", d)
	}
	if d := CamelotDistance("12A", "1A"); d != 1 {
		t.Fatalf("12A-1A dist=%d, want 1", d)
	}
	if d := CamelotDistance("8A", "8B"); d != 1 {
		t.Fatalf("8A-8B dist=%d, want 1", d)
	}
	if d := CamelotDistance("8A", "2A"); d != 6 {
		t.Fatalf("8A-2A dist=%d, want 6", d)
	}
}

func TestComputeDJAnnotationsAndShortTrackGuard(t *testing.T) {
	ci, co, inS, outS := 1.2, 350.0, 4.5, 10.0
	dj := ComputeDJAnnotations("pulse", 360.0, &ci, &co, &inS, &outS)
	if dj.CueInSec == nil || *dj.CueInSec != 1.2 {
		t.Fatalf("expected cue_in 1.2, got %+v", dj)
	}
	if dj.CueOutSec == nil || *dj.CueOutSec != 350.0 {
		t.Fatalf("expected cue_out 350.0, got %+v", dj)
	}
	if dj.CrossDurationSec < 9.0 || dj.CrossDurationSec > 12.0 {
		t.Fatalf("expected lush pulse crossfade 9..12s, got %.2f", dj.CrossDurationSec)
	}
	if dj.EffectiveDuration < 348.5 || dj.EffectiveDuration > 349.0 {
		t.Fatalf("expected effective duration ~348.8, got %.2f", dj.EffectiveDuration)
	}

	// Short track guard: 12s interlude must NEVER exceed 25% (~3.0s) crossfade.
	shortDJ := ComputeDJAnnotations("pulse", 12.0, nil, nil, nil, nil)
	if shortDJ.CrossDurationSec > 3.0 {
		t.Fatalf("short track crossfade too long (dropout risk): %.2f", shortDJ.CrossDurationSec)
	}

	gain := -2.5
	uri, err := BuildLiquidsoapAnnotateWithDJ(99, "pulse", "a.flac", "Tristan", "Tristan - Melody", "Way of Life", &gain, &dj, "/radio/pulse/a.flac")
	if err != nil {
		t.Fatalf("BuildLiquidsoapAnnotateWithDJ error: %v", err)
	}
	for _, want := range []string{`title="Melody"`, `liq_cue_in="1.20"`, `liq_cue_out="350.00"`, `liq_cross_duration=`, `liq_fade_in=`, `liq_fade_out=`, `radio_eff_duration="348.80"`} {
		if !strings.Contains(uri, want) {
			t.Fatalf("missing %s in annotate URI: %s", want, uri)
		}
	}
}
