package party

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
)

const (
	// WireHeaderSize is the fixed 32-byte Little-Endian binary segment header (offsets 0..31).
	WireHeaderSize = 32

	// Audio stream constants for Party Mode (Opus 48 kHz stereo, 20 ms frames, 500 ms segments).
	SampleRate        = 48000
	Channels          = 2
	FrameMs           = 20
	FrameSamples      = SampleRate * FrameMs / 1000 // 960 samples per 20 ms Opus frame
	SegmentMs         = 500
	PacketsPerSegment = SegmentMs / FrameMs // 25 packets per 500 ms segment
	SegmentSamples    = SampleRate * SegmentMs / 1000
	TargetDelayMs     = 2500
	RingBufferSize    = 32 // 32 * 500 ms = 16 s bounded ring buffer per active station

	// MaxPacketBytes bounds a single Opus frame to prevent unbounded allocations.
	MaxPacketBytes = 65535
	// MaxPacketsPerSegment caps wire packet count on decode.
	MaxPacketsPerSegment = 250

	// Wire header bitflags (uint16 LE at offset 4..5).
	FlagDiscontinuity uint16 = 1 << 0
	FlagMockMode      uint16 = 1 << 1
)

// WireMagic identifies radio muega Party Mode binary segment v1 ("MGP1").
var WireMagic = [4]byte{'M', 'G', 'P', '1'}

var (
	ErrWireTooShort     = errors.New("party wire segment shorter than 32-byte header")
	ErrWireBadMagic     = errors.New("party wire segment invalid magic")
	ErrWireCorrupt      = errors.New("party wire segment truncated or corrupt payload")
	ErrWireTooManyPkts  = errors.New("party wire segment exceeds max packet count")
	ErrWirePacketTooBig = errors.New("party wire packet exceeds uint16 length limit")
)

// Segment represents a sealed 500 ms bundle of raw Opus packets anchored to the
// server's monotonic clock and cumulative 48 kHz sample counter.
type Segment struct {
	Seq           uint64
	Flags         uint16
	StartSample   uint64
	CaptureMonoMs float64
	Packets       [][]byte

	// Wire holds the pre-encoded 32-byte header + length-prefixed Opus packets
	// so concurrent clients can be served directly from memory with zero re-encoding.
	Wire []byte
}

// EncodeSegmentWire serializes seg into the exact 32-byte header + payload binary format:
//
//	Offset  Size  Type     Field
//	0..3    4     [4]byte  Magic: "MGP1"
//	4..5    2     uint16   Flags (LE)
//	6..7    2     uint16   PacketCount (LE)
//	8..15   8     uint64   Seq (LE)
//	16..23  8     uint64   StartSample (LE)
//	24..31  8     float64  CaptureMonoMs (LE IEEE-754)
//	32..    ...   Repeated PacketCount times: [uint16 LE packetLen][raw Opus packet bytes]
func EncodeSegmentWire(seg *Segment) ([]byte, error) {
	if seg == nil {
		return nil, errors.New("nil segment")
	}
	if len(seg.Packets) > MaxPacketsPerSegment {
		return nil, ErrWireTooManyPkts
	}
	if math.IsNaN(seg.CaptureMonoMs) || math.IsInf(seg.CaptureMonoMs, 0) {
		return nil, fmt.Errorf("invalid CaptureMonoMs: %v", seg.CaptureMonoMs)
	}

	totalLen := WireHeaderSize
	for _, pkt := range seg.Packets {
		if len(pkt) > MaxPacketBytes {
			return nil, ErrWirePacketTooBig
		}
		totalLen += 2 + len(pkt)
	}

	buf := make([]byte, totalLen)
	copy(buf[0:4], WireMagic[:])
	binary.LittleEndian.PutUint16(buf[4:6], seg.Flags)
	binary.LittleEndian.PutUint16(buf[6:8], uint16(len(seg.Packets)))
	binary.LittleEndian.PutUint64(buf[8:16], seg.Seq)
	binary.LittleEndian.PutUint64(buf[16:24], seg.StartSample)
	binary.LittleEndian.PutUint64(buf[24:32], math.Float64bits(seg.CaptureMonoMs))

	off := WireHeaderSize
	for _, pkt := range seg.Packets {
		binary.LittleEndian.PutUint16(buf[off:off+2], uint16(len(pkt)))
		off += 2
		copy(buf[off:off+len(pkt)], pkt)
		off += len(pkt)
	}

	return buf, nil
}

// DecodeSegmentWire parses a binary Party Mode wire segment back into a Segment.
func DecodeSegmentWire(raw []byte) (*Segment, error) {
	if len(raw) < WireHeaderSize {
		return nil, ErrWireTooShort
	}
	if raw[0] != WireMagic[0] || raw[1] != WireMagic[1] || raw[2] != WireMagic[2] || raw[3] != WireMagic[3] {
		return nil, ErrWireBadMagic
	}

	flags := binary.LittleEndian.Uint16(raw[4:6])
	pktCount := int(binary.LittleEndian.Uint16(raw[6:8]))
	if pktCount > MaxPacketsPerSegment {
		return nil, ErrWireTooManyPkts
	}

	seq := binary.LittleEndian.Uint64(raw[8:16])
	startSample := binary.LittleEndian.Uint64(raw[16:24])
	captureMonoMs := math.Float64frombits(binary.LittleEndian.Uint64(raw[24:32]))
	if math.IsNaN(captureMonoMs) || math.IsInf(captureMonoMs, 0) {
		return nil, ErrWireCorrupt
	}

	packets := make([][]byte, 0, pktCount)
	off := WireHeaderSize
	for i := 0; i < pktCount; i++ {
		if off+2 > len(raw) {
			return nil, ErrWireCorrupt
		}
		pktLen := int(binary.LittleEndian.Uint16(raw[off : off+2]))
		off += 2
		if off+pktLen > len(raw) {
			return nil, ErrWireCorrupt
		}
		pkt := make([]byte, pktLen)
		copy(pkt, raw[off:off+pktLen])
		packets = append(packets, pkt)
		off += pktLen
	}
	if off != len(raw) {
		return nil, ErrWireCorrupt
	}

	return &Segment{
		Seq:           seq,
		Flags:         flags,
		StartSample:   startSample,
		CaptureMonoMs: captureMonoMs,
		Packets:       packets,
	}, nil
}
