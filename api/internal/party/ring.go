package party

import (
	"context"
	"errors"
	"sync"
	"time"
)

// SegStatus indicates the outcome of a ring buffer lookup for a requested sequence number.
type SegStatus int

const (
	SegFound SegStatus = iota
	SegExpired
	SegNotYet
	SegFuture
)

var (
	ErrRingClosed = errors.New("party stream closed")
	ErrReadyWait  = errors.New("timed out waiting for first party segment")
)

// RingBuffer is a thread-safe bounded circular buffer storing the most recent
// capacity (default 32 = 16 s) encoded Party Mode segments for one station.
type RingBuffer struct {
	mu       sync.Mutex
	slots    []*Segment
	capacity int
	headSeq  uint64
	tailSeq  uint64
	closed   bool
	closeErr error

	// notifyCh is closed and replaced on every Push/Close so all waiters wake promptly.
	notifyCh chan struct{}
}

// NewRingBuffer creates a bounded segment ring buffer with the given capacity.
func NewRingBuffer(capacity int) *RingBuffer {
	if capacity <= 0 {
		capacity = RingBufferSize
	}
	return &RingBuffer{
		slots:    make([]*Segment, capacity),
		capacity: capacity,
		notifyCh: make(chan struct{}),
	}
}

// Push seals (encodes Wire if needed) and stores seg at seg.Seq, waking any waiters.
func (r *RingBuffer) Push(seg *Segment) error {
	if seg == nil || seg.Seq == 0 {
		return errors.New("segment must have positive Seq")
	}
	if len(seg.Wire) == 0 {
		wire, err := EncodeSegmentWire(seg)
		if err != nil {
			return err
		}
		seg.Wire = wire
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return ErrRingClosed
	}

	idx := int(seg.Seq % uint64(r.capacity))
	r.slots[idx] = seg
	r.headSeq = seg.Seq
	if r.headSeq > uint64(r.capacity) {
		r.tailSeq = r.headSeq - uint64(r.capacity) + 1
	} else if r.tailSeq == 0 {
		r.tailSeq = seg.Seq
	}

	close(r.notifyCh)
	r.notifyCh = make(chan struct{})
	return nil
}

// Close marks the ring buffer closed and wakes all pending WaitReady / WaitFor callers.
func (r *RingBuffer) Close(err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return
	}
	r.closed = true
	r.closeErr = err
	close(r.notifyCh)
}

// HeadSeq returns the latest committed segment sequence number (0 if none yet).
func (r *RingBuffer) HeadSeq() uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.headSeq
}

// Get looks up seq without blocking.
func (r *RingBuffer) Get(seq uint64) (*Segment, SegStatus, uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.getLocked(seq)
}

func (r *RingBuffer) getLocked(seq uint64) (*Segment, SegStatus, uint64) {
	if r.headSeq == 0 {
		if seq == 1 {
			return nil, SegNotYet, 0
		}
		return nil, SegFuture, 0
	}
	if seq == 0 || seq < r.tailSeq {
		return nil, SegExpired, r.headSeq
	}
	if seq == r.headSeq+1 {
		return nil, SegNotYet, r.headSeq
	}
	if seq > r.headSeq+1 {
		return nil, SegFuture, r.headSeq
	}
	seg := r.slots[int(seq%uint64(r.capacity))]
	if seg == nil || seg.Seq != seq {
		return nil, SegExpired, r.headSeq
	}
	return seg, SegFound, r.headSeq
}

// WaitReady blocks until at least one segment has been pushed, ctx expires,
// timeout elapses, or the ring is closed.
func (r *RingBuffer) WaitReady(ctx context.Context, timeout time.Duration) (uint64, error) {
	var timer *time.Timer
	var timerCh <-chan time.Time
	if timeout > 0 {
		timer = time.NewTimer(timeout)
		defer timer.Stop()
		timerCh = timer.C
	}

	for {
		r.mu.Lock()
		if r.headSeq > 0 {
			seq := r.headSeq
			r.mu.Unlock()
			return seq, nil
		}
		if r.closed {
			err := r.closeErr
			if err == nil {
				err = ErrRingClosed
			}
			r.mu.Unlock()
			return 0, err
		}
		ch := r.notifyCh
		r.mu.Unlock()

		select {
		case <-ctx.Done():
			return 0, ctx.Err()
		case <-timerCh:
			return 0, ErrReadyWait
		case <-ch:
		}
	}
}

// WaitFor retrieves seq, performing a bounded short long-poll if seq == headSeq + 1.
func (r *RingBuffer) WaitFor(ctx context.Context, seq uint64, timeout time.Duration) (*Segment, SegStatus, uint64, error) {
	var timer *time.Timer
	var timerCh <-chan time.Time

	for {
		r.mu.Lock()
		seg, status, head := r.getLocked(seq)
		if status != SegNotYet {
			r.mu.Unlock()
			return seg, status, head, nil
		}
		if r.closed {
			err := r.closeErr
			if err == nil {
				err = ErrRingClosed
			}
			r.mu.Unlock()
			return nil, SegNotYet, head, err
		}
		ch := r.notifyCh
		r.mu.Unlock()

		if timeout <= 0 {
			return nil, SegNotYet, head, nil
		}
		if timer == nil {
			timer = time.NewTimer(timeout)
			defer timer.Stop()
			timerCh = timer.C
		}

		select {
		case <-ctx.Done():
			return nil, SegNotYet, head, ctx.Err()
		case <-timerCh:
			r.mu.Lock()
			seg, status, head = r.getLocked(seq)
			r.mu.Unlock()
			return seg, status, head, nil
		case <-ch:
		}
	}
}
