package sse

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"
)

var (
	ErrTooManyGlobal = errors.New("global SSE connection limit reached")
	ErrTooManyPerIP  = errors.New("per-IP SSE connection limit reached")
	ErrBrokerClosed  = errors.New("SSE broker closed")
)

const defaultClientBuffer = 32

// Client represents a single SSE subscriber.
type Client struct {
	ipKey  string
	ch     chan []byte
	closed bool
}

// Broker manages SSE clients with per-IP & global connection caps and
// non-blocking broadcasts that evict slow consumers instead of stalling.
type Broker struct {
	mu           sync.Mutex
	closed       bool
	clients      map[*Client]struct{}
	perIPCount   map[string]int
	maxPerIP     int
	maxGlobal    int
	clientBuffer int
	keepalive    time.Duration
}

// Options configures an SSE Broker.
type Options struct {
	MaxPerIP     int
	MaxGlobal    int
	ClientBuffer int
	Keepalive    time.Duration
}

// NewBroker constructs a new SSE Broker.
func NewBroker(opts Options) *Broker {
	if opts.MaxPerIP <= 0 {
		opts.MaxPerIP = 5
	}
	if opts.MaxGlobal <= 0 {
		opts.MaxGlobal = 100
	}
	if opts.ClientBuffer <= 0 {
		opts.ClientBuffer = defaultClientBuffer
	}
	if opts.Keepalive <= 0 {
		opts.Keepalive = 15 * time.Second
	}
	return &Broker{
		clients:      make(map[*Client]struct{}),
		perIPCount:   make(map[string]int),
		maxPerIP:     opts.MaxPerIP,
		maxGlobal:    opts.MaxGlobal,
		clientBuffer: opts.ClientBuffer,
		keepalive:    opts.Keepalive,
	}
}

// Subscribe registers a client under normalized ipKey.
func (b *Broker) Subscribe(ipKey string) (*Client, error) {
	b.mu.Lock()
	defer b.mu.Unlock()

	if b.closed {
		return nil, ErrBrokerClosed
	}
	if len(b.clients) >= b.maxGlobal {
		return nil, ErrTooManyGlobal
	}
	if b.perIPCount[ipKey] >= b.maxPerIP {
		return nil, ErrTooManyPerIP
	}

	c := &Client{
		ipKey: ipKey,
		ch:    make(chan []byte, b.clientBuffer),
	}
	b.clients[c] = struct{}{}
	b.perIPCount[ipKey]++
	return c, nil
}

// Close marks the broker closed and disconnects all active SSE subscribers idempotently.
func (b *Broker) Close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	b.closed = true
	for c := range b.clients {
		b.removeLocked(c)
	}
}

// Unsubscribe removes a client and closes its channel idempotently.
func (b *Broker) Unsubscribe(c *Client) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.removeLocked(c)
}

func (b *Broker) removeLocked(c *Client) {
	if _, exists := b.clients[c]; !exists {
		return
	}
	delete(b.clients, c)
	if b.perIPCount[c.ipKey] <= 1 {
		delete(b.perIPCount, c.ipKey)
	} else {
		b.perIPCount[c.ipKey]--
	}
	if !c.closed {
		c.closed = true
		close(c.ch)
	}
}

// Count returns the number of currently connected SSE clients.
func (b *Broker) Count() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.clients)
}

// Broadcast serializes payload as JSON and sends an SSE event to all subscribers.
// Any subscriber whose buffer is full is immediately evicted (disconnected)
// without blocking the broadcaster or other clients.
func (b *Broker) Broadcast(event string, payload any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	frame := []byte(fmt.Sprintf("event: %s\ndata: %s\n\n", event, raw))

	b.mu.Lock()
	defer b.mu.Unlock()

	if b.closed {
		return
	}
	for c := range b.clients {
		select {
		case c.ch <- frame:
		default:
			// Slow client: disconnect immediately so it can never stall broadcasts.
			b.removeLocked(c)
		}
	}
}

// ServeHTTP streams Server-Sent Events for an authenticated/validated client IP key.
func (b *Broker) ServeHTTP(w http.ResponseWriter, r *http.Request, ipKey string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	client, err := b.Subscribe(ipKey)
	if err != nil {
		if errors.Is(err, ErrBrokerClosed) {
			http.Error(w, "server shutting down", http.StatusServiceUnavailable)
			return
		}
		if errors.Is(err, ErrTooManyPerIP) {
			http.Error(w, "too many concurrent event streams", http.StatusTooManyRequests)
			return
		}
		http.Error(w, "event stream capacity reached", http.StatusServiceUnavailable)
		return
	}
	defer b.Unsubscribe(client)

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	// Flush initial keepalive comment so reverse proxies immediately open the stream.
	_, _ = w.Write([]byte(": connected\n\n"))
	flusher.Flush()

	ticker := time.NewTicker(b.keepalive)
	defer ticker.Stop()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case msg, open := <-client.ch:
			if !open {
				// Evicted due to slow consumption.
				return
			}
			if _, err := w.Write(msg); err != nil {
				return
			}
			flusher.Flush()
		case <-ticker.C:
			if _, err := w.Write([]byte(": keepalive\n\n")); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// Events returns the client's receive channel (useful for unit tests).
func (c *Client) Events() <-chan []byte {
	return c.ch
}
