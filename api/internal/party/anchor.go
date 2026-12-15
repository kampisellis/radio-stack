package party

import "math"

// AnchorOptions tunes Icecast burst-drain detection and slow monotonic drift tracking.
type AnchorOptions struct {
	// WindowSamples is the media duration (in 48 kHz samples) per arrival-rate check.
	// Default: 9600 samples (200 ms).
	WindowSamples uint64
	// RequiredStableWindows is the number of consecutive ~1x real-time windows
	// required before locking the monotonic timestamp anchor. Default: 2 (400 ms).
	RequiredStableWindows int
	// MinRealtimeRatio and MaxRealtimeRatio define the acceptable wall/media arrival
	// ratio for a live 1x real-time stream (burst arrival is typically < 0.15).
	MinRealtimeRatio float64
	MaxRealtimeRatio float64
	// MaxDrainWaitMs caps how long (in wall monotonic ms) burst-drain can wait before
	// locking unconditionally so /join remains strictly bounded. Default: 1500 ms.
	MaxDrainWaitMs float64

	// Slow anchor drift tracking parameters (applied only on sustained real skew).
	DriftDeadbandMs float64 // default: 15 ms
	DriftEMAAlpha   float64 // default: 0.02 (~25 s time constant @ 500 ms segments)
	MaxAnchorStepMs float64 // default: 0.25 ms per 500 ms segment (<= 500 ppm)
}

func defaultAnchorOptions(opts AnchorOptions) AnchorOptions {
	if opts.WindowSamples == 0 {
		opts.WindowSamples = 9600 // 200 ms @ 48 kHz
	}
	if opts.RequiredStableWindows <= 0 {
		opts.RequiredStableWindows = 2
	}
	if opts.MinRealtimeRatio <= 0 {
		opts.MinRealtimeRatio = 0.70
	}
	if opts.MaxRealtimeRatio <= 0 {
		opts.MaxRealtimeRatio = 1.45
	}
	if opts.MaxDrainWaitMs <= 0 {
		opts.MaxDrainWaitMs = 1500.0
	}
	if opts.DriftDeadbandMs <= 0 {
		opts.DriftDeadbandMs = 15.0
	}
	if opts.DriftEMAAlpha <= 0 || opts.DriftEMAAlpha > 1 {
		opts.DriftEMAAlpha = 0.02
	}
	if opts.MaxAnchorStepMs <= 0 {
		opts.MaxAnchorStepMs = 0.25
	}
	return opts
}

// TimestampAnchor detects when an initial Icecast burst (~2.7s) has finished draining
// down to steady 1x real-time pacing, locks a monotonic (anchorMonoMs, anchorSample)
// pair, and computes strictly monotonic sample-derived segment timestamps:
//
//	CaptureMonoMs = anchorMonoMs + float64(startSample - anchorSample) / 48.0
//
// Only if sustained real clock drift exceeds DriftDeadbandMs does the anchor nudge
// by at most ±MaxAnchorStepMs per segment.
type TimestampAnchor struct {
	opts AnchorOptions

	started        bool
	firstPacketMs  float64
	winStartMs     float64
	winSamples     uint64
	stableWindows  int
	locked         bool
	anchorSample   uint64
	anchorMonoMs   float64
	emaSkewMs      float64
	hasPrevCapture bool
	prevCaptureMs  float64
}

// NewTimestampAnchor creates an unlocked TimestampAnchor ready for burst-drain detection.
func NewTimestampAnchor(opts AnchorOptions) *TimestampAnchor {
	return &TimestampAnchor{
		opts: defaultAnchorOptions(opts),
	}
}

// Locked reports whether the initial burst has drained and the anchor is locked.
func (a *TimestampAnchor) Locked() bool {
	return a.locked
}

// Anchor returns the currently locked (anchorSample, anchorMonoMs, locked).
func (a *TimestampAnchor) Anchor() (uint64, float64, bool) {
	return a.anchorSample, a.anchorMonoMs, a.locked
}

// ObservePacket feeds an arriving decoded Opus packet (endSample = cumulative samples
// after this packet, packetSamples = this packet's 48 kHz sample count) at monotonic
// arrival time nowMonoMs. It returns true once the anchor is locked (meaning subsequent
// audio packets should be assembled into segments and published to the ring buffer).
func (a *TimestampAnchor) ObservePacket(endSample, packetSamples uint64, nowMonoMs float64) bool {
	if a.locked {
		return true
	}

	if !a.started {
		a.started = true
		a.firstPacketMs = nowMonoMs
		a.winStartMs = nowMonoMs
		a.winSamples = 0
		a.stableWindows = 0
		return false
	}

	a.winSamples += packetSamples
	if a.winSamples < a.opts.WindowSamples {
		// Still check overall drain timeout if stream arrived slowly.
		if nowMonoMs-a.firstPacketMs >= a.opts.MaxDrainWaitMs {
			a.lockAt(endSample, nowMonoMs)
			return true
		}
		return false
	}

	wallDeltaMs := nowMonoMs - a.winStartMs
	mediaDeltaMs := float64(a.winSamples) / (float64(SampleRate) / 1000.0)
	ratio := wallDeltaMs / mediaDeltaMs

	if ratio >= a.opts.MinRealtimeRatio && ratio <= a.opts.MaxRealtimeRatio {
		a.stableWindows++
	} else {
		a.stableWindows = 0
	}

	// Reset window for next pacing observation.
	a.winStartMs = nowMonoMs
	a.winSamples = 0

	if a.stableWindows >= a.opts.RequiredStableWindows || (nowMonoMs-a.firstPacketMs) >= a.opts.MaxDrainWaitMs {
		a.lockAt(endSample, nowMonoMs)
		return true
	}

	return false
}

func (a *TimestampAnchor) lockAt(sample uint64, monoMs float64) {
	a.locked = true
	a.anchorSample = sample
	a.anchorMonoMs = monoMs
	a.emaSkewMs = 0
}

// SegmentCaptureMs computes the strictly monotonic sample-anchored CaptureMonoMs for
// a sealed segment starting at startSample (duration segSamples) that completed at
// arrivalEndMonoMs.
func (a *TimestampAnchor) SegmentCaptureMs(startSample, segSamples uint64, arrivalEndMonoMs float64) float64 {
	if !a.locked {
		a.lockAt(startSample, arrivalEndMonoMs-float64(segSamples)/(float64(SampleRate)/1000.0))
	}

	const samplesPerMs = float64(SampleRate) / 1000.0 // 48.0
	deltaSamples := float64(int64(startSample) - int64(a.anchorSample))
	captureMs := a.anchorMonoMs + deltaSamples/samplesPerMs

	// Measure sustained arrival skew vs expected segment end time.
	segDurationMs := float64(segSamples) / samplesPerMs
	expectedEndMs := captureMs + segDurationMs
	instantSkewMs := arrivalEndMonoMs - expectedEndMs
	a.emaSkewMs += a.opts.DriftEMAAlpha * (instantSkewMs - a.emaSkewMs)

	// Slowly nudge anchor ONLY when sustained filtered drift exceeds the deadband.
	if math.Abs(a.emaSkewMs) > a.opts.DriftDeadbandMs {
		step := a.opts.MaxAnchorStepMs
		if a.emaSkewMs < 0 {
			step = -step
		}
		a.anchorMonoMs += step
		a.emaSkewMs -= step
		captureMs = a.anchorMonoMs + deltaSamples/samplesPerMs
	}

	// Enforce strict monotonicity regardless of any adjustment.
	if a.hasPrevCapture && captureMs <= a.prevCaptureMs {
		captureMs = a.prevCaptureMs + 0.001
	}
	a.prevCaptureMs = captureMs
	a.hasPrevCapture = true
	return captureMs
}
