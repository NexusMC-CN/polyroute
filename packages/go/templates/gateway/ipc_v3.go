package main

import (
	"context"
	"errors"
	"io"
	"math"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

var ipcErrUnavailable = errors.New("Bridge peer unavailable")
var ipcErrOverload = errors.New("Bridge capacity exceeded")
var ipcErrProtocol = errors.New("Bridge protocol violation")
var ipcStreamLeases = make(chan struct{}, 64)

func init() {
	ipcSupportedCapabilities = []string{"unary-json", "unary-bytes", "reverse-json", "reverse-bytes", "stream-bytes"}
}

type ipcV3Budget struct {
	mu   sync.Mutex
	used int
}

func (b *ipcV3Budget) reserve(n int) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if n < 0 || n > 8*1024*1024-b.used {
		return false
	}
	b.used += n
	return true
}
func (b *ipcV3Budget) release(n int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if n < 0 || n > b.used {
		panic("invalid Bridge buffer release")
	}
	b.used -= n
}

type ipcV3Future struct {
	done chan struct{}
	err  error
}
type ipcV3Packet struct {
	order    uint64
	terminal bool
	wire     []byte
	cost     int
	control  bool
	credit   uint32
	id       uint64
	future   *ipcV3Future
}
type ipcV3Pending struct {
	mode  byte
	done  chan struct{}
	frame ipcFrame
	err   error
	cost  int
}
type ipcPeerKey struct{}
type ipcV3Session struct {
	base                      *ipcSession
	hello                     *ipcHello
	budget                    ipcV3Budget
	ready                     atomic.Bool
	requests                  atomic.Int32
	mu                        sync.Mutex
	handlers                  map[string]byte
	outgoing                  map[uint64]*ipcV3Pending
	streams                   map[uint64]*ipcV3Stream
	known                     map[uint64]bool
	retired                   []uint64
	next, lastRemote          uint64
	waiting                   int
	slots                     chan struct{}
	writerMu                  sync.Mutex
	writeSequence             uint64
	normal, controls          []*ipcV3Packet
	normalBytes, controlBytes int
	credits                   map[uint64]*ipcV3Packet
	notify                    chan struct{}
}

func (v *ipcV3Session) close() { v.base.cancel(); _ = v.base.conn.Close() }
func (v *ipcV3Session) hasCapability(name string) bool {
	for _, item := range v.hello.Capabilities {
		if item == name {
			return true
		}
	}
	return false
}
func (v *ipcV3Session) remember(id uint64) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.retired = append(v.retired, id)
	if len(v.retired) > 128 {
		delete(v.known, v.retired[0])
		v.retired = v.retired[1:]
	}
}
func ipcV3Completed(err error) *ipcV3Future {
	future := &ipcV3Future{done: make(chan struct{}), err: err}
	close(future.done)
	return future
}
func (v *ipcV3Session) enqueue(frame ipcFrame) *ipcV3Future {
	wire, err := ipcEncodeV3Frame(frame)
	if err != nil {
		v.close()
		return ipcV3Completed(err)
	}
	control := frame.Kind == 5 || frame.Kind == 6 || frame.Kind == 9 || frame.Kind == 10 || frame.Kind == 11 || frame.Kind == 12 || frame.Kind == 13
	var credit uint32
	if frame.Kind == 9 && len(frame.Metadata) == 1 {
		switch n := frame.Metadata["bytes"].(type) {
		case int:
			if n > 0 && n <= 65536 {
				credit = uint32(n)
			}
		case uint32:
			if n > 0 && n <= 65536 {
				credit = n
			}
		}
	}
	v.writerMu.Lock()
	if v.base.ctx.Err() != nil {
		v.writerMu.Unlock()
		return ipcV3Completed(ipcErrUnavailable)
	}
	if previous := v.credits[frame.RequestID]; credit > 0 && previous != nil {
		total := previous.credit + credit
		if total > 65536 {
			v.writerMu.Unlock()
			v.close()
			return ipcV3Completed(ipcErrProtocol)
		}
		frame.Metadata = map[string]any{"bytes": total}
		updated, e := ipcEncodeV3Frame(frame)
		if e != nil {
			v.writerMu.Unlock()
			v.close()
			return ipcV3Completed(e)
		}
		previous.wire = updated
		previous.credit = total
		future := previous.future
		v.writerMu.Unlock()
		return future
	}
	cost := len(wire)
	if credit > 0 {
		cost = 64
	}
	if control && v.controlBytes+cost > 65536 || !control && (v.normalBytes+cost > ipcWriterBytes || len(v.normal) >= 256) {
		v.writerMu.Unlock()
		v.close()
		return ipcV3Completed(ipcErrOverload)
	}
	v.writeSequence++
	packet := &ipcV3Packet{order: v.writeSequence, terminal: frame.Kind == 5 || frame.Kind == 10 || frame.Kind == 11, wire: wire, cost: cost, control: control, credit: credit, id: frame.RequestID, future: &ipcV3Future{done: make(chan struct{})}}
	if control {
		v.controls = append(v.controls, packet)
		v.controlBytes += cost
	} else {
		v.normal = append(v.normal, packet)
		v.normalBytes += cost
	}
	if credit > 0 {
		v.credits[frame.RequestID] = packet
	}
	v.writerMu.Unlock()
	select {
	case v.notify <- struct{}{}:
	default:
	}
	return packet.future
}
func (v *ipcV3Session) write() {
	defer func() {
		v.writerMu.Lock()
		packets := append(v.controls, v.normal...)
		v.controls = nil
		v.normal = nil
		v.credits = nil
		v.controlBytes = 0
		v.normalBytes = 0
		v.writerMu.Unlock()
		for _, packet := range packets {
			packet.future.err = ipcErrUnavailable
			close(packet.future.done)
		}
	}()
	for {
		v.writerMu.Lock()
		var packet *ipcV3Packet
		if len(v.controls) > 0 {
			packet = v.controls[0]
			barrier := -1
			if packet.terminal {
				for i, earlier := range v.normal {
					if earlier.id == packet.id && earlier.order < packet.order {
						barrier = i
						break
					}
				}
			}
			if barrier >= 0 {
				packet = v.normal[barrier]
				v.normal = append(v.normal[:barrier], v.normal[barrier+1:]...)
			} else {
				v.controls = v.controls[1:]
			}
		} else if len(v.normal) > 0 {
			packet = v.normal[0]
			v.normal = v.normal[1:]
		}
		if packet != nil && v.credits[packet.id] == packet {
			delete(v.credits, packet.id)
		}
		v.writerMu.Unlock()
		if packet == nil {
			select {
			case <-v.base.ctx.Done():
				return
			case <-v.notify:
				continue
			}
		}
		_ = v.base.conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
		err := ipcWriteAll(v.base.conn, packet.wire)
		v.writerMu.Lock()
		if packet.control {
			v.controlBytes -= packet.cost
		} else {
			v.normalBytes -= packet.cost
		}
		v.writerMu.Unlock()
		packet.future.err = err
		close(packet.future.done)
		if err != nil {
			v.close()
			return
		}
	}
}
func (server *ipcServer) serveV3(conn net.Conn, reader io.Reader, hello *ipcHello) {
	ctx, cancel := context.WithCancel(context.Background())
	base := &ipcSession{version: 3, server: server, conn: conn, ctx: ctx, cancel: cancel, calls: map[uint64]context.CancelFunc{}}
	v := &ipcV3Session{base: base, hello: hello, handlers: map[string]byte{}, outgoing: map[uint64]*ipcV3Pending{}, streams: map[uint64]*ipcV3Stream{}, known: map[uint64]bool{}, slots: make(chan struct{}, 64), credits: map[uint64]*ipcV3Packet{}, notify: make(chan struct{}, 1)}
	base.owned = &v.budget
	base.sendFrame = func(frame ipcFrame) {
		if frame.Mode < 2 && (frame.Kind == 4 || frame.Kind == 5) {
			v.remember(frame.RequestID)
		}
		future := v.enqueue(frame)
		select {
		case <-future.done:
		case <-base.ctx.Done():
		}
	}
	writerDone := make(chan struct{})
	go func() { defer close(writerDone); v.write() }()
	defer func() {
		v.ready.Store(false)
		v.close()
		server.mu.Lock()
		if server.peers[hello.NodeInstanceID] == v {
			delete(server.peers, hello.NodeInstanceID)
		}
		server.mu.Unlock()
		base.mu.Lock()
		for _, stop := range base.calls {
			stop()
		}
		base.mu.Unlock()
		v.mu.Lock()
		for id, call := range v.outgoing {
			call.err = ipcErrUnavailable
			v.budget.release(call.cost)
			<-v.slots
			delete(v.outgoing, id)
			close(call.done)
		}
		streams := make([]*ipcV3Stream, 0, len(v.streams))
		for _, stream := range v.streams {
			streams = append(streams, stream)
		}
		v.streams = map[uint64]*ipcV3Stream{}
		v.mu.Unlock()
		for _, stream := range streams {
			stream.sessionClosed()
		}
		<-writerDone
	}()
	for {
		frame, err := ipcReadSessionFrame(conn, reader, 3)
		if err != nil || !v.receive(frame) {
			return
		}
	}
}
func (v *ipcV3Session) acceptReady(frame ipcFrame) bool {
	if v.ready.Load() || frame.Kind != 12 || len(frame.Metadata) != 1 {
		return false
	}
	raw, ok := frame.Metadata["handlers"].([]any)
	if !ok {
		return false
	}
	handlers := map[string]byte{}
	for _, item := range raw {
		data, ok := item.(map[string]any)
		if !ok || len(data) != 2 {
			return false
		}
		name, nameOK := data["operation"].(string)
		mode, modeOK := data["mode"].(float64)
		if !nameOK || len(name) > 128 || !ipcOperationPattern.MatchString(name) || !modeOK || mode < 0 || mode > 2 || mode != float64(byte(mode)) {
			return false
		}
		if _, exists := handlers[name]; exists {
			return false
		}
		capability := "stream-bytes"
		if mode == 0 {
			capability = "reverse-json"
		}
		if mode == 1 {
			capability = "reverse-bytes"
		}
		if !v.hasCapability(capability) {
			return false
		}
		handlers[name] = byte(mode)
	}
	v.handlers = handlers
	v.ready.Store(true)
	server := v.base.server
	server.mu.Lock()
	if server.peers == nil {
		server.peers = map[string]*ipcV3Session{}
	}
	server.peers[v.hello.NodeInstanceID] = v
	server.mu.Unlock()
	v.enqueue(ipcFrame{Kind: 13})
	return true
}
func (v *ipcV3Session) receive(frame ipcFrame) bool {
	if frame.Kind == 12 {
		return v.acceptReady(frame)
	}
	if frame.Kind == 3 || frame.Kind == 7 {
		if frame.RequestID%2 != 1 {
			return false
		}
		v.mu.Lock()
		if frame.RequestID <= v.lastRemote {
			v.mu.Unlock()
			return false
		}
		v.lastRemote = frame.RequestID
		if frame.Kind == 3 {
			v.known[frame.RequestID] = true
		}
		v.mu.Unlock()
		if frame.Kind == 7 {
			if !v.hasCapability("stream-bytes") {
				return false
			}
			return v.acceptStream(frame)
		}
		capability := "unary-json"
		if frame.Mode == 1 {
			capability = "unary-bytes"
		}
		if !v.hasCapability(capability) {
			return false
		}
		return v.base.beginCall(frame, context.WithValue(v.base.ctx, ipcPeerKey{}, v))
	}
	v.mu.Lock()
	stream := v.streams[frame.RequestID]
	v.mu.Unlock()
	if stream != nil {
		return stream.receive(frame)
	}
	if frame.Kind == 4 || frame.Kind == 5 {
		return v.receiveResult(frame)
	}
	if frame.Kind == 6 {
		if frame.Mode != 0 || frame.Metadata != nil || len(frame.Payload) != 0 || frame.RequestID%2 != 1 {
			return false
		}
		v.base.mu.Lock()
		stop := v.base.calls[frame.RequestID]
		v.base.mu.Unlock()
		if stop != nil {
			stop()
			return true
		}
		v.mu.Lock()
		known := v.known[frame.RequestID]
		v.mu.Unlock()
		return known
	}
	return false
}

type ipcRemoteError struct{ kind, code string }

func (e *ipcRemoteError) Error() string { return "Bridge operation failed: " + e.code }
func ipcResponseError(frame ipcFrame) (error, bool) {
	if len(frame.Metadata) != 3 || len(frame.Payload) != 0 {
		return nil, false
	}
	kind, kOK := frame.Metadata["kind"].(string)
	code, cOK := frame.Metadata["code"].(string)
	message, mOK := frame.Metadata["message"].(string)
	if !kOK || !cOK || !mOK || len(code) < 1 || len(code) > 64 || len(message) > 512 {
		return nil, false
	}
	switch kind {
	case "timeout":
		return context.DeadlineExceeded, true
	case "cancelled":
		return context.Canceled, true
	case "input", "business", "overload", "unavailable":
		return &ipcRemoteError{kind, code}, true
	}
	return nil, false
}
func (v *ipcV3Session) receiveResult(frame ipcFrame) bool {
	if frame.RequestID%2 != 0 || frame.Mode > 1 {
		return false
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	call := v.outgoing[frame.RequestID]
	if call == nil || call.mode != frame.Mode {
		return false
	}
	var err error
	if frame.Kind == 5 {
		var valid bool
		err, valid = ipcResponseError(frame)
		if !valid {
			return false
		}
	} else if len(frame.Metadata) != 0 || frame.Mode == 0 && !ipcValidJSON(frame.Payload) {
		return false
	}
	call.frame = frame
	call.err = err
	delete(v.outgoing, frame.RequestID)
	v.budget.release(call.cost)
	<-v.slots
	close(call.done)
	return true
}
func (server *ipcServer) pinContext(ctx context.Context, nodeInstanceID string) context.Context {
	server.mu.Lock()
	peer := server.peers[nodeInstanceID]
	server.mu.Unlock()
	return context.WithValue(ctx, ipcPeerKey{}, peer)
}
func (server *ipcServer) instanceReady(id string) bool {
	server.mu.Lock()
	peer := server.peers[id]
	server.mu.Unlock()
	return peer != nil && peer.ready.Load() && peer.base.ctx.Err() == nil
}
func (server *ipcServer) pinRequest(ctx context.Context, id string) (context.Context, func()) {
	server.mu.Lock()
	peer := server.peers[id]
	server.mu.Unlock()
	if peer == nil {
		return context.WithValue(ctx, ipcPeerKey{}, (*ipcV3Session)(nil)), func() {}
	}
	peer.requests.Add(1)
	return context.WithValue(ctx, ipcPeerKey{}, peer), func() { peer.requests.Add(-1) }
}
func (server *ipcServer) instanceBusy(id string) int {
	server.mu.Lock()
	peer := server.peers[id]
	server.mu.Unlock()
	if peer == nil {
		return 0
	}
	count := int(peer.requests.Load())
	peer.base.mu.Lock()
	count += len(peer.base.calls)
	peer.base.mu.Unlock()
	peer.mu.Lock()
	count += len(peer.outgoing) + len(peer.streams)
	peer.mu.Unlock()
	return count
}
func ipcPeer(ctx context.Context) (*ipcV3Session, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	peer, _ := ctx.Value(ipcPeerKey{}).(*ipcV3Session)
	if peer == nil || !peer.ready.Load() || peer.base.ctx.Err() != nil {
		return nil, ipcErrUnavailable
	}
	return peer, nil
}
func ipcCallContext(ctx context.Context) (context.Context, context.CancelFunc) {
	deadline := time.Now().Add(30 * time.Second)
	if existing, ok := ctx.Deadline(); ok {
		if existing.Before(deadline) {
			deadline = existing
		}
	} else {
		deadline = time.Now().Add(5 * time.Second)
	}
	return context.WithDeadline(ctx, deadline)
}
func ipcCallNode(parent context.Context, operation string, mode byte, input []byte) ([]byte, error) {
	peer, err := ipcPeer(parent)
	if err != nil {
		return nil, err
	}
	if mode > 1 || len(operation) > 128 || !ipcOperationPattern.MatchString(operation) || len(input) > ipcMaxPayload || mode == 0 && !ipcValidJSON(input) {
		return nil, ipcErrInput
	}
	if registered, ok := peer.handlers[operation]; !ok || registered != mode {
		return nil, ipcErrInput
	}
	capability := "reverse-json"
	if mode == 1 {
		capability = "reverse-bytes"
	}
	if !peer.hasCapability(capability) {
		return nil, ipcErrUnavailable
	}
	ctx, cancel := ipcCallContext(parent)
	defer cancel()
	peer.mu.Lock()
	if peer.waiting >= 256 {
		peer.mu.Unlock()
		return nil, ipcErrOverload
	}
	peer.waiting++
	peer.mu.Unlock()
	waiting := true
	doneWaiting := func() {
		if waiting {
			waiting = false
			peer.mu.Lock()
			peer.waiting--
			peer.mu.Unlock()
		}
	}
	defer doneWaiting()
	cost := ipcHeaderBytes + ipcMaxMetadata + len(input)
	if !peer.budget.reserve(cost) {
		return nil, ipcErrOverload
	}
	select {
	case peer.slots <- struct{}{}:
	case <-ctx.Done():
		peer.budget.release(cost)
		return nil, ctx.Err()
	case <-peer.base.ctx.Done():
		peer.budget.release(cost)
		return nil, ipcErrUnavailable
	}
	doneWaiting()
	peer.mu.Lock()
	if ctx.Err() != nil || peer.base.ctx.Err() != nil || peer.next > math.MaxUint64-2 {
		peer.mu.Unlock()
		peer.budget.release(cost)
		<-peer.slots
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ipcErrUnavailable
	}
	peer.next += 2
	id := peer.next
	call := &ipcV3Pending{mode: mode, done: make(chan struct{}), cost: cost}
	peer.outgoing[id] = call
	deadline, _ := ctx.Deadline()
	timeout := time.Until(deadline).Milliseconds()
	if timeout < 1 {
		timeout = 1
	}
	written := peer.enqueue(ipcFrame{Kind: 3, Mode: mode, RequestID: id, Metadata: map[string]any{"operation": operation, "timeoutMs": timeout}, Payload: append([]byte(nil), input...)})
	peer.mu.Unlock()
	go func() {
		select {
		case <-call.done:
			return
		case <-peer.base.ctx.Done():
			return
		case <-ctx.Done():
		}
		select {
		case <-written.done:
			if written.err == nil {
				select {
				case <-call.done:
					return
				default:
					peer.enqueue(ipcFrame{Kind: 6, RequestID: id})
				}
			}
		case <-peer.base.ctx.Done():
		}
	}()
	select {
	case <-call.done:
		if call.err != nil {
			return nil, call.err
		}
		return call.frame.Payload, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-peer.base.ctx.Done():
		return nil, ipcErrUnavailable
	}
}
