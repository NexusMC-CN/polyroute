package main

import (
	"context"
	"errors"
	"io"
	"math"
	"sync"
	"time"
)

type ipcV3Stream struct {
	session                                                                 *ipcV3Session
	id                                                                      uint64
	incoming                                                                bool
	ctx                                                                     context.Context
	cancel                                                                  context.CancelFunc
	mu, readMu, writeMu                                                     sync.Mutex
	ring                                                                    []byte
	position, length                                                        int
	receiveCredit, sendCredit                                               int
	peerHalf, localHalf                                                     bool
	cancelled, terminalSent, terminalReceived, failed, handlerDone, retired bool
	headerHeld, windowHeld, lease                                           bool
	workers                                                                 int
	terminal                                                                chan struct{}
	terminalOnce                                                            sync.Once
	terminalErr                                                             error
	readChanged, writeChanged                                               chan struct{}
	opened                                                                  *ipcV3Future
}

func (s *ipcV3Stream) notify() {
	select {
	case s.readChanged <- struct{}{}:
	default:
	}
	select {
	case s.writeChanged <- struct{}{}:
	default:
	}
}
func (s *ipcV3Stream) dropInputLocked() {
	if s.length > 0 {
		s.length = 0
	}
	s.ring = nil
	s.position = 0
}
func (s *ipcV3Stream) cleanupLocked() {
	if s.cancelled {
		s.dropInputLocked()
	}
	if s.windowHeld && (s.cancelled || s.retired && s.workers == 0) {
		s.windowHeld = false
		s.session.budget.release(65536)
	}
	if !s.retired || s.workers != 0 {
		return
	}
	s.dropInputLocked()
	if s.headerHeld {
		s.headerHeld = false
		s.session.budget.release(ipcHeaderBytes + ipcMaxMetadata)
	}
	if s.lease {
		s.lease = false
		<-ipcStreamLeases
	}
	if s.incoming || s.failed {
		s.cancel()
	}
}
func (s *ipcV3Stream) workerDone() { s.mu.Lock(); s.workers--; s.cleanupLocked(); s.mu.Unlock() }
func (s *ipcV3Stream) outcome(fallback error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.terminalErr != nil {
		return s.terminalErr
	}
	return fallback
}
func (s *ipcV3Stream) receivedSuccess() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.terminalReceived && !s.failed
}
func (s *ipcV3Stream) retire() { s.mu.Lock(); s.retired = true; s.cleanupLocked(); s.mu.Unlock() }
func (s *ipcV3Stream) sessionClosed() {
	s.mu.Lock()
	if s.terminalReceived {
		s.retired = true
		s.cleanupLocked()
		s.mu.Unlock()
		s.notify()
		return
	}
	s.cancelled = true
	s.failed = true
	s.terminalErr = ipcErrUnavailable
	s.retired = true
	s.cancel()
	s.cleanupLocked()
	s.terminalOnce.Do(func() { close(s.terminal) })
	s.mu.Unlock()
	s.notify()
}
func (v *ipcV3Session) removeStream(s *ipcV3Stream) {
	v.mu.Lock()
	if v.streams[s.id] == s {
		delete(v.streams, s.id)
	}
	v.mu.Unlock()
	s.retire()
}
func (v *ipcV3Session) makeStream(id uint64, incoming bool, ctx context.Context, cancel context.CancelFunc, held, lease bool) *ipcV3Stream {
	return &ipcV3Stream{session: v, id: id, incoming: incoming, ctx: ctx, cancel: cancel, receiveCredit: 65536, sendCredit: 65536, headerHeld: held, windowHeld: v.budget.reserve(65536), lease: lease, terminal: make(chan struct{}), readChanged: make(chan struct{}, 1), writeChanged: make(chan struct{}, 1), opened: ipcV3Completed(nil)}
}
func (s *ipcV3Stream) watch() {
	select {
	case <-s.terminal:
		return
	case <-s.session.base.ctx.Done():
		return
	case <-s.ctx.Done():
	}
	if s.incoming {
		kind := "cancelled"
		if errors.Is(s.ctx.Err(), context.DeadlineExceeded) {
			kind = "timeout"
		}
		s.fail(kind, "CONTEXT")
	} else {
		s.cancelCaller()
	}
}
func (s *ipcV3Stream) cancelCaller() {
	s.mu.Lock()
	if s.cancelled || s.terminalReceived {
		s.mu.Unlock()
		return
	}
	s.cancelled = true
	s.failed = true
	s.cleanupLocked()
	s.mu.Unlock()
	s.notify()
	go func() {
		select {
		case <-s.opened.done:
			if s.opened.err == nil {
				s.mu.Lock()
				if !s.terminalReceived {
					s.session.enqueue(ipcFrame{Kind: 6, RequestID: s.id})
				}
				s.mu.Unlock()
			}
		case <-s.session.base.ctx.Done():
		}
	}()
}
func (s *ipcV3Stream) fail(kind, code string) {
	s.mu.Lock()
	if s.terminalSent {
		s.mu.Unlock()
		return
	}
	s.cancelled = true
	s.failed = true
	s.terminalSent = true
	s.cancel()
	s.cleanupLocked()
	s.mu.Unlock()
	s.notify()
	s.session.enqueue(ipcFrame{Kind: 5, Mode: 2, RequestID: s.id, Metadata: map[string]any{"kind": kind, "code": code, "message": "Bridge operation failed: " + code}})
}
func (s *ipcV3Stream) finish() {
	s.mu.Lock()
	if !s.incoming || !s.handlerDone || !s.localHalf || !s.peerHalf || s.terminalSent {
		s.mu.Unlock()
		return
	}
	s.terminalSent = true
	s.mu.Unlock()
	s.session.enqueue(ipcFrame{Kind: 11, Mode: 2, RequestID: s.id})
}
func (s *ipcV3Stream) waitWrite(future *ipcV3Future) error {
	select {
	case <-future.done:
		return future.err
	case <-s.session.base.ctx.Done():
		return ipcErrUnavailable
	}
}
func (s *ipcV3Stream) Read(output []byte) (int, error) {
	if len(output) == 0 {
		return 0, nil
	}
	s.readMu.Lock()
	defer s.readMu.Unlock()
	for {
		s.mu.Lock()
		if s.ctx.Err() != nil {
			s.mu.Unlock()
			return 0, s.ctx.Err()
		}
		if s.length > 0 {
			n := len(output)
			if n > s.length {
				n = s.length
			}
			first := n
			if first > 65536-s.position {
				first = 65536 - s.position
			}
			copy(output, s.ring[s.position:s.position+first])
			if first < n {
				copy(output[first:], s.ring[:n-first])
			}
			s.position = (s.position + n) % 65536
			s.length -= n
			s.receiveCredit += n
			if !s.terminalReceived && !s.terminalSent {
				s.session.enqueue(ipcFrame{Kind: 9, Mode: 2, RequestID: s.id, Metadata: map[string]any{"bytes": n}})
			}
			s.mu.Unlock()
			return n, nil
		}
		half := s.peerHalf
		s.mu.Unlock()
		if half {
			return 0, io.EOF
		}
		select {
		case <-s.readChanged:
		case <-s.ctx.Done():
			return 0, s.ctx.Err()
		case <-s.session.base.ctx.Done():
			return 0, ipcErrUnavailable
		}
	}
}
func (s *ipcV3Stream) Write(input []byte) (int, error) {
	if len(input) == 0 {
		return 0, nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if !s.session.budget.reserve(len(input)) {
		return 0, ipcErrOverload
	}
	defer s.session.budget.release(len(input))
	if err := s.waitWrite(s.opened); err != nil {
		return 0, err
	}
	offset := 0
	for offset < len(input) {
		s.mu.Lock()
		if s.ctx.Err() != nil {
			s.mu.Unlock()
			return offset, s.ctx.Err()
		}
		if s.localHalf || s.terminalReceived {
			s.mu.Unlock()
			return offset, io.ErrClosedPipe
		}
		credit := s.sendCredit
		if credit == 0 {
			s.mu.Unlock()
			select {
			case <-s.writeChanged:
				continue
			case <-s.ctx.Done():
				return offset, s.ctx.Err()
			case <-s.session.base.ctx.Done():
				return offset, ipcErrUnavailable
			}
		}
		n := len(input) - offset
		if n > 65536 {
			n = 65536
		}
		if n > credit {
			n = credit
		}
		s.sendCredit -= n
		future := s.session.enqueue(ipcFrame{Kind: 8, Mode: 2, RequestID: s.id, Payload: input[offset : offset+n]})
		s.mu.Unlock()
		if err := s.waitWrite(future); err != nil {
			return offset, err
		}
		offset += n
	}
	return offset, nil
}
func (s *ipcV3Stream) CloseWrite() error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.waitWrite(s.opened); err != nil {
		return err
	}
	s.mu.Lock()
	if s.localHalf {
		s.mu.Unlock()
		return nil
	}
	if s.ctx.Err() != nil {
		s.mu.Unlock()
		return s.ctx.Err()
	}
	s.localHalf = true
	future := s.session.enqueue(ipcFrame{Kind: 10, Mode: 2, RequestID: s.id})
	s.mu.Unlock()
	if err := s.waitWrite(future); err != nil {
		return err
	}
	s.finish()
	return nil
}
func (s *ipcV3Stream) receive(frame ipcFrame) bool {
	if frame.Kind == 6 {
		if !s.incoming || frame.Mode != 0 || frame.Metadata != nil || len(frame.Payload) != 0 {
			return false
		}
		s.fail("cancelled", "CONTEXT")
		return true
	}
	if frame.Mode != 2 {
		return false
	}
	s.mu.Lock()
	switch frame.Kind {
	case 8:
		n := len(frame.Payload)
		if frame.Metadata != nil || s.peerHalf || n < 1 || n > s.receiveCredit {
			s.mu.Unlock()
			return false
		}
		s.receiveCredit -= n
		if !s.cancelled {
			if !s.windowHeld {
				s.mu.Unlock()
				s.fail("overload", "CAPACITY")
				return true
			}
			if s.ring == nil {
				s.ring = make([]byte, 65536)
			}
			position := (s.position + s.length) % 65536
			first := n
			if first > 65536-position {
				first = 65536 - position
			}
			copy(s.ring[position:position+first], frame.Payload[:first])
			if first < n {
				copy(s.ring[:n-first], frame.Payload[first:])
			}
			s.length += n
		}
		s.mu.Unlock()
		s.notify()
		return true
	case 9:
		bytes, ok := frame.Metadata["bytes"].(float64)
		if len(frame.Metadata) != 1 || !ok || bytes < 1 || bytes > 65536 || bytes != float64(int(bytes)) || s.sendCredit+int(bytes) > 65536 {
			s.mu.Unlock()
			return false
		}
		s.sendCredit += int(bytes)
		s.mu.Unlock()
		s.notify()
		return true
	case 10:
		if frame.Metadata != nil || s.peerHalf {
			s.mu.Unlock()
			return false
		}
		s.peerHalf = true
		s.mu.Unlock()
		s.notify()
		s.finish()
		return true
	case 11:
		if ack, ok := frame.Metadata["ack"].(bool); ok && ack {
			if !s.incoming || !s.terminalSent || len(frame.Metadata) != 1 {
				s.mu.Unlock()
				return false
			}
			s.terminalOnce.Do(func() { close(s.terminal) })
			s.mu.Unlock()
			s.session.removeStream(s)
			return true
		}
		if s.incoming || s.terminalReceived || len(frame.Metadata) != 0 || !s.localHalf || !s.peerHalf {
			s.mu.Unlock()
			return false
		}
	case 5:
		if s.incoming || s.terminalReceived {
			s.mu.Unlock()
			return false
		}
		err, valid := ipcResponseError(frame)
		if !valid {
			s.mu.Unlock()
			return false
		}
		s.terminalErr = err
		s.failed = true
		s.cancelled = true
		s.cancel()
		s.cleanupLocked()
	default:
		s.mu.Unlock()
		return false
	}
	s.terminalReceived = true
	s.terminalOnce.Do(func() { close(s.terminal) })
	s.mu.Unlock()
	s.notify()
	future := s.session.enqueue(ipcFrame{Kind: 11, Mode: 2, RequestID: s.id, Metadata: map[string]any{"ack": true}})
	go func() { <-future.done; s.session.removeStream(s) }()
	return true
}
func ipcStreamMetadata(frame ipcFrame) (string, time.Duration, bool) {
	name, nameOK := frame.Metadata["operation"].(string)
	budget, budgetOK := frame.Metadata["timeoutMs"].(float64)
	if len(frame.Metadata) != 2 || !nameOK || len(name) > 128 || !ipcOperationPattern.MatchString(name) || !budgetOK || budget < 1 || budget > 30000 || budget != float64(int64(budget)) {
		return "", 0, false
	}
	return name, time.Duration(budget) * time.Millisecond, true
}
func (v *ipcV3Session) acceptStream(frame ipcFrame) bool {
	name, budget, valid := ipcStreamMetadata(frame)
	if !valid {
		return false
	}
	v.mu.Lock()
	if len(v.streams) >= 32 {
		v.mu.Unlock()
		return false
	}
	ctx, cancel := context.WithTimeout(context.WithValue(v.base.ctx, ipcPeerKey{}, v), budget)
	held := v.budget.reserve(ipcHeaderBytes + ipcMaxMetadata)
	stream := v.makeStream(frame.RequestID, true, ctx, cancel, held, false)
	v.streams[frame.RequestID] = stream
	v.mu.Unlock()
	if !held || !stream.windowHeld {
		stream.fail("overload", "CAPACITY")
		return true
	}
	operation, exists := v.base.server.operations[name]
	if !exists || operation.Mode != 2 || operation.StreamHandler == nil {
		stream.fail("input", "OPERATION")
		return true
	}
	select {
	case ipcStreamLeases <- struct{}{}:
		stream.mu.Lock()
		stream.lease = true
		stream.mu.Unlock()
	default:
		stream.fail("overload", "STREAMS")
		return true
	}
	select {
	case ipcExecutions <- struct{}{}:
	default:
		stream.fail("overload", "EXECUTION")
		return true
	}
	stream.mu.Lock()
	stream.workers = 1
	stream.mu.Unlock()
	go stream.watch()
	go func() {
		var err error
		func() {
			defer func() {
				if recover() != nil {
					err = errors.New("Bridge stream handler panic")
				}
			}()
			err = operation.StreamHandler(ctx, stream, stream, stream.CloseWrite)
		}()
		<-ipcExecutions
		if ctx.Err() != nil {
			kind := "cancelled"
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				kind = "timeout"
			}
			stream.fail(kind, "CONTEXT")
		} else if err != nil {
			stream.fail("business", "HANDLER")
		} else {
			if closeErr := stream.CloseWrite(); closeErr != nil {
				stream.fail("business", "WRITE")
			} else {
				stream.mu.Lock()
				stream.handlerDone = true
				stream.mu.Unlock()
				stream.finish()
			}
		}
		stream.workerDone()
	}()
	return true
}
func ipcCallNodeStream(parent context.Context, operation string, input io.Reader, output io.Writer, closeWrite func() error) error {
	peer, err := ipcPeer(parent)
	if err != nil {
		return err
	}
	if input == nil || output == nil || len(operation) > 128 || !ipcOperationPattern.MatchString(operation) {
		return ipcErrInput
	}
	if mode, exists := peer.handlers[operation]; !exists || mode != 2 || !peer.hasCapability("stream-bytes") {
		return ipcErrInput
	}
	ctx, cancel := ipcCallContext(parent)
	defer cancel()
	select {
	case ipcStreamLeases <- struct{}{}:
	default:
		return ipcErrOverload
	}
	cost := ipcHeaderBytes + ipcMaxMetadata
	if !peer.budget.reserve(cost) {
		<-ipcStreamLeases
		return ipcErrOverload
	}
	peer.mu.Lock()
	if len(peer.streams) >= 32 || peer.next > math.MaxUint64-2 || peer.base.ctx.Err() != nil {
		peer.mu.Unlock()
		peer.budget.release(cost)
		<-ipcStreamLeases
		return ipcErrOverload
	}
	peer.next += 2
	id := peer.next
	stream := peer.makeStream(id, false, ctx, cancel, true, true)
	if !stream.windowHeld {
		peer.mu.Unlock()
		stream.retire()
		return ipcErrOverload
	}
	stream.workers = 2
	peer.streams[id] = stream
	deadline, _ := ctx.Deadline()
	budget := time.Until(deadline).Milliseconds()
	if budget < 1 {
		budget = 1
	}
	stream.opened = peer.enqueue(ipcFrame{Kind: 7, Mode: 2, RequestID: id, Metadata: map[string]any{"operation": operation, "timeoutMs": budget}})
	peer.mu.Unlock()
	go stream.watch()
	results := make(chan error, 2)
	go func() {
		defer stream.workerDone()
		if err := stream.waitWrite(stream.opened); err != nil {
			results <- err
			return
		}
		_, err := io.Copy(stream, input)
		if err == nil {
			err = stream.CloseWrite()
		}
		results <- err
	}()
	go func() {
		defer stream.workerDone()
		_, err := io.Copy(output, stream)
		if err == nil && closeWrite != nil {
			err = closeWrite()
		}
		results <- err
	}()
	completed := 0
	peerDone := peer.base.ctx.Done()
	for completed < 2 {
		select {
		case err := <-results:
			if err != nil {
				cancel()
				return stream.outcome(err)
			}
			completed++
		case <-ctx.Done():
			return stream.outcome(ctx.Err())
		case <-peerDone:
			if stream.receivedSuccess() {
				peerDone = nil
				continue
			}
			return stream.outcome(ipcErrUnavailable)
		}
	}
	if stream.receivedSuccess() {
		return nil
	}
	select {
	case <-stream.terminal:
		stream.mu.Lock()
		err := stream.terminalErr
		stream.mu.Unlock()
		return err
	case <-ctx.Done():
		return stream.outcome(ctx.Err())
	case <-peer.base.ctx.Done():
		if stream.receivedSuccess() {
			return nil
		}
		return stream.outcome(ipcErrUnavailable)
	}
}
