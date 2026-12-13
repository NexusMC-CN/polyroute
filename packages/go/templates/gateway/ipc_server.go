package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"regexp"
	"sync"
	"time"
)

const ipcWriterBytes = 8 * 1024 * 1024

var ipcErrInput = errors.New("invalid IPC business input")
var ipcErrEndpoint = errors.New("invalid local IPC endpoint")
var ipcOperationPattern = regexp.MustCompile(`^[a-z][a-z0-9]*(?:[._][a-z0-9]+)*$`)
var ipcIdentityPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,256}$`)
var ipcTokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,256}$`)
var ipcNoncePattern = regexp.MustCompile(`^[a-f0-9]{32}$`)

// Process-wide even when an old instance is closing with uncooperative handlers.
var ipcExecutions = make(chan struct{}, 64)
var ipcRequests = make(chan struct{}, 128)

type ipcOperation struct {
	Mode    byte
	Handler func(context.Context, []byte) ([]byte, error)
}
type ipcServer struct {
	Path            string
	listener        net.Listener
	token, artifact string
	operations      map[string]ipcOperation
	mu              sync.Mutex
	connections     map[net.Conn]bool
	closed          bool
	done            chan struct{}
	cleanup         func()
	workers         sync.WaitGroup
}

func ipcRandomID() (string, error) {
	var value [16]byte
	_, err := rand.Read(value[:])
	return hex.EncodeToString(value[:]), err
}
func startIPCServer(token, artifact string, operations map[string]ipcOperation) (*ipcServer, error) {
	if !ipcTokenPattern.MatchString(token) || !ipcIdentityPattern.MatchString(artifact) {
		return nil, errors.New("invalid IPC instance identity")
	}
	registry := make(map[string]ipcOperation, len(operations))
	for name, operation := range operations {
		if len(name) > 128 || !ipcOperationPattern.MatchString(name) || operation.Mode > 1 || operation.Handler == nil {
			return nil, errors.New("invalid compiled IPC operation")
		}
		registry[name] = operation
	}
	listener, path, cleanup, err := ipcListenLocal("")
	if err != nil {
		return nil, err
	}
	server := &ipcServer{Path: path, listener: listener, token: token, artifact: artifact, operations: registry, connections: make(map[net.Conn]bool), done: make(chan struct{}), cleanup: cleanup}
	go server.accept()
	return server, nil
}
func (server *ipcServer) Close() {
	server.mu.Lock()
	if !server.closed {
		server.closed = true
		_ = server.listener.Close()
		for conn := range server.connections {
			_ = conn.Close()
		}
	}
	server.mu.Unlock()
	<-server.done
}
func (server *ipcServer) accept() {
	defer func() { server.workers.Wait(); server.cleanup(); close(server.done) }()
	for {
		conn, err := server.listener.Accept()
		if err != nil {
			return
		}
		server.mu.Lock()
		if server.closed || len(server.connections) >= 8 {
			server.mu.Unlock()
			_ = conn.Close()
			continue
		}
		server.connections[conn] = true
		server.workers.Add(1)
		server.mu.Unlock()
		go func() {
			defer server.workers.Done()
			defer func() { _ = conn.Close(); server.mu.Lock(); delete(server.connections, conn); server.mu.Unlock() }()
			if server.handshake(conn) {
				server.serve(conn)
			}
		}()
	}
}
func (server *ipcServer) handshake(conn net.Conn) bool {
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	hello, err := ipcReadFrame(conn)
	if err != nil || hello.Kind != 1 || hello.Mode != 0 || hello.RequestID != 0 || len(hello.Payload) != 0 || len(hello.Metadata) != 3 {
		return false
	}
	token, tokenOK := hello.Metadata["token"].(string)
	artifact, artifactOK := hello.Metadata["gatewayArtifactId"].(string)
	nonce, nonceOK := hello.Metadata["clientNonce"].(string)
	if !tokenOK || !artifactOK || !nonceOK || !ipcNoncePattern.MatchString(nonce) || artifact != server.artifact || subtle.ConstantTimeCompare([]byte(token), []byte(server.token)) != 1 {
		return false
	}
	id, err := ipcRandomID()
	if err != nil {
		return false
	}
	wire, err := ipcEncodeFrame(ipcFrame{Kind: 2, Metadata: map[string]any{"gatewayArtifactId": server.artifact, "clientNonce": nonce, "sessionId": id}})
	if err != nil || ipcWriteAll(conn, wire) != nil {
		return false
	}
	_ = conn.SetDeadline(time.Time{})
	return true
}

type ipcBudgetReader struct {
	net.Conn
	started bool
}

func (reader *ipcBudgetReader) Read(p []byte) (int, error) {
	n, err := reader.Conn.Read(p)
	if n > 0 && !reader.started {
		reader.started = true
		_ = reader.Conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	}
	return n, err
}
func ipcReadBounded(conn net.Conn) (ipcFrame, error) {
	frame, err := ipcReadFrame(&ipcBudgetReader{Conn: conn})
	_ = conn.SetReadDeadline(time.Time{})
	return frame, err
}

type ipcSession struct {
	server *ipcServer
	conn   net.Conn
	ctx    context.Context
	cancel context.CancelFunc
	mu     sync.Mutex
	calls  map[uint64]context.CancelFunc
	queued int
	output chan []byte
}

func (server *ipcServer) serve(conn net.Conn) {
	ctx, cancel := context.WithCancel(context.Background())
	session := &ipcSession{server: server, conn: conn, ctx: ctx, cancel: cancel, calls: make(map[uint64]context.CancelFunc), output: make(chan []byte, 128)}
	done := make(chan struct{})
	go func() { defer close(done); session.write() }()
	defer func() {
		cancel()
		_ = conn.Close()
		session.mu.Lock()
		for _, stop := range session.calls {
			stop()
		}
		session.mu.Unlock()
		<-done
	}()
	var lastID uint64
	for {
		frame, err := ipcReadBounded(conn)
		if err != nil {
			return
		}
		if frame.Kind == 6 {
			if frame.Mode != 0 || frame.RequestID == 0 || frame.RequestID > lastID || frame.Metadata != nil || len(frame.Payload) != 0 {
				return
			}
			session.mu.Lock()
			stop := session.calls[frame.RequestID]
			session.mu.Unlock()
			if stop != nil {
				stop()
			}
			continue
		}
		if frame.Kind != 3 || frame.RequestID == 0 || frame.RequestID <= lastID || len(frame.Metadata) != 2 {
			return
		}
		lastID = frame.RequestID
		name, nameOK := frame.Metadata["operation"].(string)
		budget, budgetOK := frame.Metadata["timeoutMs"].(float64)
		if !nameOK || len(name) > 128 || !ipcOperationPattern.MatchString(name) || !budgetOK || budget < 1 || budget > 30000 || budget != float64(int64(budget)) {
			return
		}
		operation, exists := server.operations[name]
		if !exists || operation.Mode != frame.Mode {
			session.failure(frame, "input", "OPERATION")
			continue
		}
		if frame.Mode == 0 && !ipcValidJSON(frame.Payload) {
			session.failure(frame, "input", "JSON")
			continue
		}
		session.mu.Lock()
		full := len(session.calls) >= 64
		session.mu.Unlock()
		if full {
			session.failure(frame, "overload", "IN_FLIGHT")
			continue
		}
		select {
		case ipcRequests <- struct{}{}:
		default:
			session.failure(frame, "overload", "TOTAL")
			continue
		}
		select {
		case ipcExecutions <- struct{}{}:
		default:
			<-ipcRequests
			session.failure(frame, "overload", "EXECUTION")
			continue
		}
		callCtx, stop := context.WithTimeout(ctx, time.Duration(budget)*time.Millisecond)
		session.mu.Lock()
		session.calls[frame.RequestID] = stop
		session.mu.Unlock()
		go session.execute(frame, operation, callCtx, stop)
	}
}
func (session *ipcSession) execute(frame ipcFrame, operation ipcOperation, ctx context.Context, stop context.CancelFunc) {
	released := false
	releaseExecution := func() {
		if released {
			return
		}
		released = true
		stop()
		session.mu.Lock()
		delete(session.calls, frame.RequestID)
		session.mu.Unlock()
		<-ipcExecutions
	}
	defer releaseExecution()
	// Pending output still owns a process-wide request slot and writer bytes.
	// A delivered terminal response must never advertise reusable execution
	// credit while the completed handler still holds that execution slot.
	defer func() { <-ipcRequests }()
	var output []byte
	var err error
	func() {
		defer func() {
			if recover() != nil {
				err = errors.New("IPC handler panic")
			}
		}()
		output, err = operation.Handler(ctx, frame.Payload)
	}()
	contextError := ctx.Err()
	releaseExecution()
	if contextError != nil {
		kind := "cancelled"
		if errors.Is(contextError, context.DeadlineExceeded) {
			kind = "timeout"
		}
		session.failure(frame, kind, "CONTEXT")
		return
	}
	if err != nil {
		kind := "business"
		if errors.Is(err, ipcErrInput) {
			kind = "input"
		}
		session.failure(frame, kind, "HANDLER")
		return
	}
	if len(output) > ipcMaxPayload || frame.Mode == 0 && !ipcValidJSON(output) {
		session.failure(frame, "business", "RESULT")
		return
	}
	session.send(ipcFrame{Kind: 4, Mode: frame.Mode, RequestID: frame.RequestID, Metadata: map[string]any{}, Payload: output})
}
func (session *ipcSession) failure(frame ipcFrame, kind, code string) {
	session.send(ipcFrame{Kind: 5, Mode: frame.Mode, RequestID: frame.RequestID, Metadata: map[string]any{"kind": kind, "code": code, "message": "Bridge operation failed: " + code}})
}
func (session *ipcSession) send(frame ipcFrame) {
	metadata, err := json.Marshal(frame.Metadata)
	if err != nil {
		session.cancel()
		_ = session.conn.Close()
		return
	}
	cost := ipcHeaderBytes + len(metadata) + len(frame.Payload)
	session.mu.Lock()
	if session.ctx.Err() != nil {
		session.mu.Unlock()
		return
	}
	if session.queued+cost > ipcWriterBytes {
		session.mu.Unlock()
		session.cancel()
		_ = session.conn.Close()
		return
	}
	session.queued += cost
	session.mu.Unlock()
	wire, err := ipcEncodeFrame(frame)
	if err != nil {
		session.cancel()
		_ = session.conn.Close()
		return
	}
	select {
	case session.output <- wire:
	case <-session.ctx.Done():
	}
}
func ipcWriteAll(conn net.Conn, wire []byte) error {
	for len(wire) > 0 {
		n, err := conn.Write(wire)
		if err != nil {
			return err
		}
		if n == 0 {
			return errors.New("IPC short write")
		}
		wire = wire[n:]
	}
	return nil
}
func (session *ipcSession) write() {
	for {
		select {
		case <-session.ctx.Done():
			return
		case wire := <-session.output:
			_ = session.conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
			if ipcWriteAll(session.conn, wire) != nil {
				session.cancel()
				_ = session.conn.Close()
				return
			}
			session.mu.Lock()
			session.queued -= len(wire)
			session.mu.Unlock()
		}
	}
}
