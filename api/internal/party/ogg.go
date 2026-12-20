package party

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

var (
	oggMagic      = []byte("OggS")
	opusHeadMagic = []byte("OpusHead")
	opusTagsMagic = []byte("OpusTags")
)

var (
	ErrInvalidOggPage    = errors.New("invalid Ogg page header")
	ErrInvalidOpusPacket = errors.New("invalid Opus packet")
	ErrOpusPacketTooBig  = errors.New("Ogg/Opus packet exceeds maximum size")
)

// OpusPacket represents a single demuxed raw Opus frame from an Ogg bitstream.
type OpusPacket struct {
	Data       []byte
	Samples    uint64 // exact 48 kHz sample count derived from Opus TOC byte
	GranulePos int64  // granule position of the page on which this packet ended
}

// OggOpusReader is a pure-Go RFC 3533 / RFC 7845 streaming demuxer that extracts
// raw Opus audio frames from an Ogg/Opus byte stream, skipping OpusHead/OpusTags.
type OggOpusReader struct {
	br         *bufio.Reader
	pending    []OpusPacket
	pendingIdx int
	partial    []byte
	inPacket   bool

	seenHead bool
	seenTags bool
	preSkip  uint16
	channels uint8
	serial   uint32
	hasSer   bool
}

// NewOggOpusReader creates a streaming Ogg/Opus demuxer over r.
func NewOggOpusReader(r io.Reader) *OggOpusReader {
	br, ok := r.(*bufio.Reader)
	if !ok {
		br = bufio.NewReaderSize(r, 32*1024)
	}
	return &OggOpusReader{br: br}
}

// PreSkip returns the OpusHead pre-skip value in 48 kHz samples once headers are parsed.
func (o *OggOpusReader) PreSkip() uint16 {
	return o.preSkip
}

// Channels returns the channel count declared in OpusHead.
func (o *OggOpusReader) Channels() uint8 {
	return o.channels
}

// NextPacket returns the next raw Opus audio packet from the stream.
// OpusHead and OpusTags header packets are consumed internally and never returned.
func (o *OggOpusReader) NextPacket() (OpusPacket, error) {
	for {
		if o.pendingIdx < len(o.pending) {
			pkt := o.pending[o.pendingIdx]
			o.pending[o.pendingIdx] = OpusPacket{}
			o.pendingIdx++
			if o.pendingIdx == len(o.pending) {
				o.pending = o.pending[:0]
				o.pendingIdx = 0
			}
			return pkt, nil
		}
		if err := o.readNextPage(); err != nil {
			return OpusPacket{}, err
		}
	}
}

func (o *OggOpusReader) readNextPage() error {
	if err := o.syncToOggMagic(); err != nil {
		return err
	}

	// Fixed 27-byte Ogg page header (bytes 0..3 are already "OggS").
	var hdr [27]byte
	copy(hdr[0:4], oggMagic)
	if _, err := io.ReadFull(o.br, hdr[4:]); err != nil {
		return err
	}

	// Stream structure version must be 0.
	if hdr[4] != 0 {
		return fmt.Errorf("%w: unsupported version %d", ErrInvalidOggPage, hdr[4])
	}

	headerType := hdr[5]
	granulePos := int64(binary.LittleEndian.Uint64(hdr[6:14]))
	serial := binary.LittleEndian.Uint32(hdr[14:18])
	numSegs := int(hdr[26])

	var segTable [255]byte
	if numSegs > 0 {
		if _, err := io.ReadFull(o.br, segTable[:numSegs]); err != nil {
			return err
		}
	}

	payloadSize := 0
	for i := 0; i < numSegs; i++ {
		payloadSize += int(segTable[i])
	}
	payload := make([]byte, payloadSize)
	if payloadSize > 0 {
		if _, err := io.ReadFull(o.br, payload); err != nil {
			return err
		}
	}

	// Track logical bitstream (handles chained Ogg streams cleanly on BOS).
	isBOS := (headerType & 0x02) != 0
	isContinuation := (headerType & 0x01) != 0

	if isBOS {
		o.serial = serial
		o.hasSer = true
		o.seenHead = false
		o.seenTags = false
		o.partial = o.partial[:0]
		o.inPacket = false
	} else if o.hasSer && serial != o.serial {
		// Ignore packets from other multiplexed logical bitstreams if any.
		return nil
	}

	if isContinuation {
		if !o.inPacket {
			// Orphaned continuation fragment (e.g. mid-stream join); discard until next packet.
			o.partial = o.partial[:0]
		}
	} else {
		// Fresh packet starts on this page; drop any incomplete prior packet.
		o.partial = o.partial[:0]
		o.inPacket = false
	}

	off := 0
	for i := 0; i < numSegs; i++ {
		lacing := int(segTable[i])
		if off+lacing > len(payload) {
			return ErrInvalidOggPage
		}
		if len(o.partial)+lacing > MaxPacketBytes {
			o.partial = o.partial[:0]
			o.inPacket = false
			return ErrOpusPacketTooBig
		}
		o.partial = append(o.partial, payload[off:off+lacing]...)
		off += lacing
		o.inPacket = true

		if lacing < 255 {
			// Packet complete!
			pktData := make([]byte, len(o.partial))
			copy(pktData, o.partial)
			o.partial = o.partial[:0]
			o.inPacket = false

			if err := o.handleCompletedPacket(pktData, granulePos); err != nil {
				return err
			}
		}
	}

	return nil
}

func (o *OggOpusReader) handleCompletedPacket(pkt []byte, granulePos int64) error {
	if len(pkt) == 0 {
		return nil
	}

	// RFC 7845 Section 5.1: Identification header ("OpusHead").
	if !o.seenHead && bytes.HasPrefix(pkt, opusHeadMagic) {
		if len(pkt) < 19 {
			return fmt.Errorf("%w: OpusHead too short (%d bytes)", ErrInvalidOggPage, len(pkt))
		}
		o.channels = pkt[9]
		o.preSkip = binary.LittleEndian.Uint16(pkt[10:12])
		o.seenHead = true
		return nil
	}

	// RFC 7845 Section 5.2: Comment header ("OpusTags").
	if o.seenHead && !o.seenTags && bytes.HasPrefix(pkt, opusTagsMagic) {
		o.seenTags = true
		return nil
	}

	// Skip any stray header packets if chained mid-stream.
	if bytes.HasPrefix(pkt, opusHeadMagic) || bytes.HasPrefix(pkt, opusTagsMagic) {
		return nil
	}

	samples, err := OpusPacketSamples(pkt)
	if err != nil {
		return err
	}

	o.pending = append(o.pending, OpusPacket{
		Data:       pkt,
		Samples:    samples,
		GranulePos: granulePos,
	})
	return nil
}

// syncToOggMagic advances the reader until the 4-byte "OggS" page capture pattern is matched.
func (o *OggOpusReader) syncToOggMagic() error {
	matched := 0
	for matched < len(oggMagic) {
		b, err := o.br.ReadByte()
		if err != nil {
			return err
		}
		if b == oggMagic[matched] {
			matched++
		} else if b == oggMagic[0] {
			matched = 1
		} else {
			matched = 0
		}
	}
	return nil
}

// OpusPacketSamples computes the exact 48 kHz sample count of a raw Opus packet
// from its RFC 6716 Section 3.1 TOC byte (and frame count byte for code 3).
func OpusPacketSamples(pkt []byte) (uint64, error) {
	if len(pkt) == 0 {
		return 0, ErrInvalidOpusPacket
	}
	toc := pkt[0]
	cfg := toc >> 3 // bits 7..3 (0..31)
	code := toc & 0x03

	var frameSamples uint64
	switch {
	case cfg <= 11:
		// SILK-only (NB/MB/WB): 10, 20, 40, 60 ms cycling every 4 configs
		switch cfg % 4 {
		case 0:
			frameSamples = 480 // 10 ms
		case 1:
			frameSamples = 960 // 20 ms
		case 2:
			frameSamples = 1920 // 40 ms
		case 3:
			frameSamples = 2880 // 60 ms
		}
	case cfg <= 15:
		// Hybrid (SWB/FB): 10, 20 ms alternating
		if cfg%2 == 0 {
			frameSamples = 480 // 10 ms
		} else {
			frameSamples = 960 // 20 ms
		}
	default:
		// CELT-only (16..31): 2.5, 5, 10, 20 ms cycling every 4 configs
		switch (cfg - 16) % 4 {
		case 0:
			frameSamples = 120 // 2.5 ms
		case 1:
			frameSamples = 240 // 5 ms
		case 2:
			frameSamples = 480 // 10 ms
		case 3:
			frameSamples = 960 // 20 ms
		}
	}

	var frameCount uint64
	switch code {
	case 0:
		frameCount = 1
	case 1, 2:
		frameCount = 2
	case 3:
		if len(pkt) < 2 {
			return 0, fmt.Errorf("%w: code 3 packet missing frame count byte", ErrInvalidOpusPacket)
		}
		frameCount = uint64(pkt[1] & 0x3F)
		if frameCount == 0 {
			return 0, fmt.Errorf("%w: code 3 packet has 0 frames", ErrInvalidOpusPacket)
		}
	}

	total := frameSamples * frameCount
	// RFC 6716 limits a single Opus packet to at most 120 ms (5760 samples @ 48 kHz).
	if total == 0 || total > 5760 {
		return 0, fmt.Errorf("%w: packet duration %d samples out of range", ErrInvalidOpusPacket, total)
	}
	return total, nil
}
