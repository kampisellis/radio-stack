package mock

import (
	"context"
	"encoding/binary"
	"fmt"
	"math"
	"net/http"
	"time"

	"radio-api/internal/config"
	"radio-api/internal/icecast"
	"radio-api/internal/store"
)

// Seed populates realistic mock state (now_playing, history, chat, hearts, listeners)
// strictly derived from the configured stations (no hardcoded station names).
func Seed(ctx context.Context, st *store.Store, poller *icecast.Poller, stations []config.Station) error {
	now := time.Now().UTC()
	byStation := make(map[string]int, len(stations))
	total := 0

	sampleTracks := []struct {
		artist   string
		title    string
		album    string
		duration float64
	}{
		{"Signal Ghost", "Midnight Transmission", "Static Waves", 218},
		{"Analog Drift", "Substation Echo", "Tape Loop Vol. 1", 246},
		{"Velvet Static", "Neon Overpass", "Night Shift", 194},
		{"Concrete Pulse", "Frequency 04", "Underground Signal", 262},
		{"Solaris Dub", "Deep Horizon", "Echo Chamber", 231},
		{"Mono Circuit", "Late Broadcast", "Test Pattern", 205},
	}

	for i, station := range stations {
		listeners := 2 + (i*3)%7
		byStation[station.Slug] = listeners
		total += listeners

		// Seed 5 history entries + active now_playing per station (chronological so latest is newest).
		for j := 0; j < 6; j++ {
			sample := sampleTracks[(i+j)%len(sampleTracks)]
			started := now.Add(-time.Duration(6-j) * 4 * time.Minute)
			np := store.NowPlaying{
				StationSlug: station.Slug,
				Artist:      sample.artist,
				Title:       fmt.Sprintf("%s (%s #%d)", sample.title, station.Name, j+1),
				Album:       sample.album,
				Duration:    sample.duration,
				StartedAt:   started.Format(time.RFC3339),
				StartedAtMs: started.UnixMilli(),
			}
			if j == 5 {
				// Current track started 45 seconds ago so progress bar moves smoothly.
				curStart := now.Add(-45 * time.Second)
				np.StartedAt = curStart.Format(time.RFC3339)
				np.StartedAtMs = curStart.UnixMilli()
			}
			if _, _, err := st.SetNowPlaying(ctx, np, true); err != nil {
				return err
			}
		}
	}

	if poller != nil {
		poller.SetSnapshot(icecast.Snapshot{
			ByStation: byStation,
			Total:     total,
		})
	}

	if len(stations) > 0 {
		// Default initial station preference is groove when present, else stations[0].
		primary := stations[0]
		for _, candidate := range stations {
			if candidate.Slug == "groove" {
				primary = candidate
				break
			}
		}
		if _, err := st.AddChatMessage(ctx, "sys", "MOCK_MODE active — local preview stream ready.", primary.Slug, "127.0.0.1"); err != nil {
			return err
		}
		if _, err := st.AddHeart(ctx, primary.Slug, "listener", sampleTracks[2].artist, fmt.Sprintf("%s (%s #6)", sampleTracks[2].title, primary.Name), "127.0.0.1"); err != nil {
			return err
		}
	}

	return nil
}

// ServeMockAudioStream streams a continuous low-volume synthetic PCM WAV audio
// tone (distinct harmonic per station index) strictly in MOCK_MODE so local
// browser development has a live HTML5 <audio> and Web Audio signal without Icecast.
func ServeMockAudioStream(w http.ResponseWriter, r *http.Request, stationIdx int) {
	const (
		sampleRate = 22050
		channels   = 1
		bitsPerSmp = 16
	)

	flusher, canFlush := w.(http.Flusher)

	w.Header().Set("Content-Type", "audio/wav")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	// Streaming WAV header with unknown/max chunk sizes.
	var hdr [44]byte
	copy(hdr[0:4], "RIFF")
	binary.LittleEndian.PutUint32(hdr[4:8], 0xFFFFFFFF)
	copy(hdr[8:12], "WAVE")
	copy(hdr[12:16], "fmt ")
	binary.LittleEndian.PutUint32(hdr[16:20], 16)
	binary.LittleEndian.PutUint16(hdr[20:22], 1) // PCM
	binary.LittleEndian.PutUint16(hdr[22:24], channels)
	binary.LittleEndian.PutUint32(hdr[24:28], sampleRate)
	binary.LittleEndian.PutUint32(hdr[28:32], sampleRate*channels*(bitsPerSmp/8))
	binary.LittleEndian.PutUint16(hdr[32:34], channels*(bitsPerSmp/8))
	binary.LittleEndian.PutUint16(hdr[34:36], bitsPerSmp)
	copy(hdr[36:40], "data")
	binary.LittleEndian.PutUint32(hdr[40:44], 0xFFFFFFFF)

	if _, err := w.Write(hdr[:]); err != nil {
		return
	}
	if canFlush {
		flusher.Flush()
	}

	baseFreq := 110.0 * math.Pow(2, float64(stationIdx%12)/12.0)
	const chunkSamples = sampleRate / 10 // 100ms chunks
	buf := make([]byte, chunkSamples*2)

	var sampleIndex uint64
	writeChunk := func() error {
		for i := 0; i < chunkSamples; i++ {
			t := float64(sampleIndex) / float64(sampleRate)
			sampleIndex++
			// Soft ambient dual-sine chord (~ -24 dBFS) so it's gentle in headphones.
			v := 0.04*math.Sin(2*math.Pi*baseFreq*t) +
				0.025*math.Sin(2*math.Pi*(baseFreq*1.5)*t) +
				0.015*math.Sin(2*math.Pi*(baseFreq*2.0)*t)*(0.5+0.5*math.Sin(2*math.Pi*0.25*t))
			s := int16(v * 32767)
			binary.LittleEndian.PutUint16(buf[i*2:i*2+2], uint16(s))
		}
		if _, err := w.Write(buf); err != nil {
			return err
		}
		if canFlush {
			flusher.Flush()
		}
		return nil
	}

	// Send an initial ~2s burst (like Icecast burst-size) so browser audio demuxers start playback immediately.
	for i := 0; i < 20; i++ {
		if err := writeChunk(); err != nil {
			return
		}
	}

	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := writeChunk(); err != nil {
				return
			}
		}
	}
}
