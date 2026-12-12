package main

import (
	"context"
	"encoding/json"
	"errors"
	"example.com/bridgepoc/src/service"
	"net"
	"regexp"
	"sync"
	"sync/atomic"
	"time"
)

const maxQueueBytes = 8 * 1024 * 1024

var operationPattern = regexp.MustCompile(`^[a-z][a-z0-9]*(?:[._][a-z0-9]+)*$`)
var executionSlots = make(chan struct{}, 64)
var totalSlots = make(chan struct{}, 128)
var executing, peakExecuting, inFlight, peakInFlight, peakQueue atomic.Int64

type operation struct {
	mode    byte
	handler func(context.Context, []byte) ([]byte, error)
}

var operations = map[string]operation{
	"pricing.json":  {0, service.QuoteJSON},
	"pricing.quote": {1, service.Quote},
	"echo.json":     {0, service.Echo}, "echo.bytes": {1, service.Echo}, "delay.json": {0, service.Delay},
	"wait.bytes": {1, service.Wait}, "ignore.bytes": {1, service.Ignore}, "panic.bytes": {1, service.Panic},
	"service.stats": {0, service.Stats}, "bridge.stats": {0, nil},
}

func peak(target *atomic.Int64, value int64) {
	for {
		old := target.Load()
		if old >= value || target.CompareAndSwap(old, value) {
			return
		}
	}
}

type activeCall struct{ cancel context.CancelFunc }

// Idle sessions stay open; a started frame has one fixed completion budget.
type frameBudgetReader struct {
	net.Conn
	started bool
}

func (r *frameBudgetReader) Read(p []byte) (int, error) {
	n, err := r.Conn.Read(p)
	if n > 0 && !r.started {
		r.started = true
		_ = r.Conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	}
	return n, err
}
func readBoundedFrame(conn net.Conn) (Frame, error) {
	reader := &frameBudgetReader{Conn: conn}
	frame, err := readFrame(reader)
	_ = conn.SetReadDeadline(time.Time{})
	return frame, err
}

type session struct {
	conn   net.Conn
	ctx    context.Context
	cancel context.CancelFunc
	mu     sync.Mutex
	calls  map[uint64]activeCall
	queued int
	queue  chan []byte
}

func serveConnection(conn net.Conn) {
	ctx, cancel := context.WithCancel(context.Background())
	s := &session{conn: conn, ctx: ctx, cancel: cancel, calls: make(map[uint64]activeCall), queue: make(chan []byte, 128)}
	writerDone := make(chan struct{})
	go func() { defer close(writerDone); s.writeLoop() }()
	defer func() {
		cancel()
		_ = conn.Close()
		s.mu.Lock()
		for _, call := range s.calls {
			call.cancel()
		}
		s.mu.Unlock()
		<-writerDone
	}()
	var lastID uint64
	for {
		frame, err := readBoundedFrame(conn)
		if err != nil {
			return
		}
		if frame.Kind == 6 {
			if frame.Mode != 0 || frame.RequestID == 0 || frame.RequestID > lastID || len(frame.Metadata) != 0 || len(frame.Payload) != 0 {
				return
			}
			s.mu.Lock()
			call, ok := s.calls[frame.RequestID]
			s.mu.Unlock()
			if ok {
				call.cancel()
			}
			continue
		}
		if frame.Kind != 3 || frame.RequestID == 0 || frame.RequestID <= lastID || len(frame.Metadata) != 2 {
			return
		}
		lastID = frame.RequestID
		name, ok := frame.Metadata["operation"].(string)
		budget, budgetOK := frame.Metadata["timeoutMs"].(float64)
		if !ok || len(name) > 128 || !operationPattern.MatchString(name) || !budgetOK || budget < 1 || budget > 30000 || budget != float64(int64(budget)) {
			return
		}
		selected, exists := operations[name]
		if !exists || selected.mode != frame.Mode {
			s.failure(frame, "input", "OPERATION")
			continue
		}
		if frame.Mode == 0 && !json.Valid(frame.Payload) {
			s.failure(frame, "input", "JSON")
			continue
		}
		if name == "bridge.stats" {
			body, _ := json.Marshal(map[string]any{"executing": executing.Load(), "inFlight": inFlight.Load(), "peakExecuting": peakExecuting.Load(), "peakInFlight": peakInFlight.Load(), "peakQueuedBytes": peakQueue.Load()})
			s.send(Frame{Kind: 4, Mode: 0, RequestID: frame.RequestID, Metadata: map[string]any{}, Payload: body})
			continue
		}
		s.mu.Lock()
		full := len(s.calls) >= 64
		s.mu.Unlock()
		if full {
			s.failure(frame, "overload", "IN_FLIGHT")
			continue
		}
		select {
		case totalSlots <- struct{}{}:
		default:
			s.failure(frame, "overload", "TOTAL")
			continue
		}
		select {
		case executionSlots <- struct{}{}:
		default:
			<-totalSlots
			s.failure(frame, "overload", "EXECUTION")
			continue
		}
		callCtx, callCancel := context.WithTimeout(ctx, time.Duration(budget)*time.Millisecond)
		s.mu.Lock()
		s.calls[frame.RequestID] = activeCall{callCancel}
		s.mu.Unlock()
		peak(&peakExecuting, executing.Add(1))
		peak(&peakInFlight, inFlight.Add(1))
		go s.execute(frame, selected.handler, callCtx, callCancel)
	}
}
func (s *session) execute(frame Frame, handler func(context.Context, []byte) ([]byte, error), ctx context.Context, cancel context.CancelFunc) {
	defer func() {
		cancel()
		s.mu.Lock()
		delete(s.calls, frame.RequestID)
		s.mu.Unlock()
		executing.Add(-1)
		inFlight.Add(-1)
		<-executionSlots
		<-totalSlots
	}()
	var output []byte
	var err error
	func() {
		defer func() {
			if recover() != nil {
				err = errors.New("handler panic")
			}
		}()
		output, err = handler(ctx, frame.Payload)
	}()
	if ctx.Err() != nil {
		kind := "cancelled"
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			kind = "timeout"
		}
		s.failure(frame, kind, "CONTEXT")
		return
	}
	if err != nil {
		kind := "business"
		if errors.Is(err, service.ErrInput) {
			kind = "input"
		}
		s.failure(frame, kind, "HANDLER")
		return
	}
	if len(output) > maxPayloadBytes || frame.Mode == 0 && !json.Valid(output) {
		s.failure(frame, "business", "RESULT")
		return
	}
	s.send(Frame{Kind: 4, Mode: frame.Mode, RequestID: frame.RequestID, Metadata: map[string]any{}, Payload: output})
}
func (s *session) failure(frame Frame, kind, code string) {
	s.send(Frame{Kind: 5, Mode: frame.Mode, RequestID: frame.RequestID, Metadata: map[string]any{"kind": kind, "code": code, "message": "Bridge operation failed: " + code}})
}
func (s *session) send(frame Frame) {
	// Reserve the exact bounded wire allocation before encoding or queueing.
	metadata, err := json.Marshal(frame.Metadata)
	if err != nil {
		return
	}
	cost := frameHeaderBytes + len(metadata) + len(frame.Payload)
	s.mu.Lock()
	if s.ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	if s.queued+cost > maxQueueBytes {
		s.mu.Unlock()
		s.cancel()
		_ = s.conn.Close()
		return
	}
	s.queued += cost
	peak(&peakQueue, int64(s.queued))
	s.mu.Unlock()
	wire, err := encodeFrame(frame)
	if err != nil {
		s.cancel()
		_ = s.conn.Close()
		return
	}
	select {
	case s.queue <- wire:
	case <-s.ctx.Done():
	}
}
func (s *session) writeLoop() {
	for {
		select {
		case <-s.ctx.Done():
			return
		case wire := <-s.queue:
			_ = s.conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
			remaining := wire
			for len(remaining) > 0 {
				n, err := s.conn.Write(remaining)
				if err != nil || n == 0 {
					s.cancel()
					_ = s.conn.Close()
					return
				}
				remaining = remaining[n:]
			}
			s.mu.Lock()
			s.queued -= len(wire)
			s.mu.Unlock()
		}
	}
}
