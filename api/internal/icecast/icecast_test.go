package icecast

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"radio-api/internal/config"
)

func TestParseStatusJSON_ZeroOneNAndDummy(t *testing.T) {
	stations := []config.Station{
		{Slug: "s1", Name: "S1", Mount: "/listen/s1"},
		{Slug: "s2", Name: "S2", Mount: "/listen/s2"},
		{Slug: "s3", Name: "S3", Mount: "/listen/s3"},
	}

	// 1. 0 mounts (no "source" field)
	m0, err := ParseStatusJSON([]byte(`{"icestats":{"admin":"root@localhost"}}`))
	if err != nil {
		t.Fatalf("0 mounts failed: %v", err)
	}
	snap0 := AggregateForStations(m0, stations)
	if snap0.Total != 0 {
		t.Fatalf("expected 0 total listeners, got %d", snap0.Total)
	}

	// 2. 0 mounts with dummy: null
	mDummyOnly, err := ParseStatusJSON([]byte(`{"icestats":{"dummy":null,"source":{"dummy":null}}}`))
	if err != nil {
		t.Fatalf("dummy-only failed: %v", err)
	}
	if len(mDummyOnly) != 0 {
		t.Fatalf("expected empty map for dummy source, got %+v", mDummyOnly)
	}

	// 3. 1 mount (JSON object)
	m1, err := ParseStatusJSON([]byte(`{
		"icestats": {
			"source": {
				"listenurl": "http://127.0.0.1:8005/listen/s1",
				"listeners": 7,
				"title": "Artist - Song"
			}
		}
	}`))
	if err != nil {
		t.Fatalf("1 mount failed: %v", err)
	}
	snap1 := AggregateForStations(m1, stations)
	if snap1.Total != 7 || snap1.ByStation["s1"] != 7 || snap1.ByStation["s2"] != 0 {
		t.Fatalf("unexpected 1-mount snapshot: %+v", snap1)
	}

	// 4. N mounts (JSON array) including dummy entry, null item, string listener count, and duplicate mount summing
	mN, err := ParseStatusJSON([]byte(`{
		"icestats": {
			"dummy": null,
			"source": [
				null,
				{"dummy": null},
				{"listenurl": "http://127.0.0.1:8005/listen/s1", "listeners": 4},
				{"listenurl": "http://127.0.0.1:8005/listen/s1", "listeners": "2"},
				{"listenurl": "http://127.0.0.1:8005/listen/s2", "listeners": 5},
				{"mount": "/listen/s3", "listeners": 3},
				{"listenurl": "http://127.0.0.1:8005/listen/unconfigured", "listeners": 99}
			]
		}
	}`))
	if err != nil {
		t.Fatalf("N mounts failed: %v", err)
	}
	snapN := AggregateForStations(mN, stations)
	if snapN.ByStation["s1"] != 6 || snapN.ByStation["s2"] != 5 || snapN.ByStation["s3"] != 3 {
		t.Fatalf("unexpected per-station listener counts: %+v", snapN.ByStation)
	}
	if snapN.Total != 14 {
		t.Fatalf("expected total 14 (6+5+3), got %d", snapN.Total)
	}
}

func TestPollerOnChange(t *testing.T) {
	stations := []config.Station{
		{Slug: "s1", Name: "S1", Mount: "/listen/s1"},
	}

	payload := `{"icestats":{"source":{"listenurl":"http://127.0.0.1:8005/listen/s1","listeners":3}}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(payload))
	}))
	defer srv.Close()

	changes := 0
	p := NewPoller(srv.URL, stations, func(s Snapshot) {
		changes++
	})

	if err := p.PollOnce(context.Background()); err != nil {
		t.Fatalf("first poll failed: %v", err)
	}
	if err := p.PollOnce(context.Background()); err != nil {
		t.Fatalf("second poll failed: %v", err)
	}
	if changes != 1 {
		t.Fatalf("expected onChange to fire once for unchanged payload, fired %d times", changes)
	}
	if got := p.Snapshot().Total; got != 3 {
		t.Fatalf("expected 3 listeners, got %d", got)
	}
}
