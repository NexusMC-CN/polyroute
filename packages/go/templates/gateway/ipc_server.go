package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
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
	Mode          byte
	Handler       func(context.Context, []byte) ([]byte, error)
	StreamHandler func(context.Context, io.Reader, io.Writer, func() error) error
}
type ipcServer struct {
	Path            string
	listener        net.Listener
	token, artifact string
	operations      map[string]ipcOperation
	peers           map[string]*ipcV3Session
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
		if len(name) > 128 || !ipcOperationPattern.MatchString(name) || operation.Mode > 2 || operation.Mode < 2 && operation.Handler == nil || operation.Mode == 2 && operation.StreamHandler == nil {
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
			reader := bufio.NewReader(conn)
			if hello, ok := server.handshake(conn, reader); ok {
				server.serve(conn, reader, hello)
			}
		}()
	}
}

type ipcHello struct {
	Version                   byte
	NodeInstanceID, SessionID string
	Capabilities              []string
}

func ipcCapabilityList(value any) ([]string, bool) {
	raw, ok := value.([]any)
	if !ok || len(raw) > 5 {
		return nil, false
	}
	seen := map[string]bool{}
	result := make([]string, 0, len(raw))
	for _, item := range raw {
		name, ok := item.(string)
		if !ok || seen[name] || name != "unary-json" && name != "unary-bytes" && name != "reverse-json" && name != "reverse-bytes" && name != "stream-bytes" {
			return nil, false
		}
		seen[name] = true
		result = append(result, name)
	}
	return result, true
}
func ipcNegotiateCapabilities(offered, required []string) ([]string, bool) {
	common := []string{}
	present := map[string]bool{}
	for _, local := range ipcSupportedCapabilities {
		for _, remote := range offered {
			if local == remote {
				common = append(common, local)
				present[local] = true
			}
		}
	}
	for _, need := range required {
		if !present[need] {
			return nil, false
		}
	}
	return common, true
}

var ipcSupportedCapabilities = []string{"unary-json", "unary-bytes"}
var ipcRequireV3 bool

func (server *ipcServer) handshake(conn net.Conn, reader *bufio.Reader) (*ipcHello, bool) {
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	prefix, err := reader.Peek(3)
	if err != nil || prefix[2] != 2 && prefix[2] != 3 {
		return nil, false
	}
	version := prefix[2]
	if version == 2 && ipcRequireV3 {
		return nil, false
	}
	hello, err := ipcReadVersion(reader, version)
	fields := 3
	if version == 3 {
		fields = 6
	}
	if err != nil || hello.Kind != 1 || hello.Mode != 0 || hello.RequestID != 0 || len(hello.Payload) != 0 || len(hello.Metadata) != fields {
		return nil, false
	}
	token, tokenOK := hello.Metadata["token"].(string)
	artifact, artifactOK := hello.Metadata["gatewayArtifactId"].(string)
	nonce, nonceOK := hello.Metadata["clientNonce"].(string)
	if !tokenOK || !artifactOK || !nonceOK || !ipcNoncePattern.MatchString(nonce) || artifact != server.artifact || subtle.ConstantTimeCompare([]byte(token), []byte(server.token)) != 1 {
		return nil, false
	}
	info := &ipcHello{Version: version}
	if version == 3 {
		instance, ok := hello.Metadata["nodeInstanceId"].(string)
		offered, offeredOK := ipcCapabilityList(hello.Metadata["capabilities"])
		required, requiredOK := ipcCapabilityList(hello.Metadata["requiredCapabilities"])
		if !ok || !ipcNoncePattern.MatchString(instance) || !offeredOK || !requiredOK {
			return nil, false
		}
		common, compatible := ipcNegotiateCapabilities(offered, required)
		if !compatible || ipcRequireV3 && len(common) != len(ipcSupportedCapabilities) {
			return nil, false
		}
		info.NodeInstanceID = instance
		info.Capabilities = common
	}
	id, err := ipcRandomID()
	if err != nil {
		return nil, false
	}
	info.SessionID = id
	metadata := map[string]any{"gatewayArtifactId": server.artifact, "clientNonce": nonce, "sessionId": id}
	if version == 3 {
		metadata["nodeInstanceId"] = info.NodeInstanceID
		metadata["capabilities"] = info.Capabilities
	}
	wire, err := ipcEncodeVersion(ipcFrame{Kind: 2, Metadata: metadata}, version)
	if err != nil || ipcWriteAll(conn, wire) != nil {
		return nil, false
	}
	_ = conn.SetDeadline(time.Time{})
	return info, true
}

type ipcBudgetReader struct {
	net.Conn
	Reader  io.Reader
	started bool
}

func (reader *ipcBudgetReader) Read(p []byte) (int, error) {
	source := reader.Reader
	if source == nil {
		source = reader.Conn
	}
	n, err := source.Read(p)
	if n > 0 && !reader.started {
		reader.started = true
		_ = reader.Conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	}
	return n, err
}
func ipcReadBounded(conn net.Conn) (ipcFrame, error) {
	return ipcReadSessionFrame(conn, conn, 2)
}
func ipcReadSessionFrame(conn net.Conn, reader io.Reader, version byte) (ipcFrame, error) {
	frame, err := ipcReadVersion(&ipcBudgetReader{Conn: conn, Reader: reader}, version)
	_ = conn.SetReadDeadline(time.Time{})
	return frame, err
}

type ipcSession struct {
	owned interface {
		reserve(int) bool
		release(int)
	}
	sendFrame func(ipcFrame)
	version   byte
	server    *ipcServer
	conn      net.Conn
	ctx       context.Context
	cancel    context.CancelFunc
	mu        sync.Mutex
	calls     map[uint64]context.CancelFunc
	queued    int
	output    chan []byte
}

func (server *ipcServer) serve(conn net.Conn, reader io.Reader, hello *ipcHello) {
	if hello.Version == 3 {
		server.serveV3(conn, reader, hello)
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	session := &ipcSession{server: server, conn: conn, ctx: ctx, cancel: cancel, calls: make(map[uint64]context.CancelFunc), output: make(chan []byte, 128)}
	session.version = hello.Version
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
	ready := hello.Version == 2
	for {
		frame, err := ipcReadSessionFrame(conn, reader, hello.Version)
		if err != nil {
			return
		}
		if !ready {
			handlers, ok := frame.Metadata["handlers"].([]any)
			if frame.Kind != 12 || len(frame.Metadata) != 1 || !ok || len(handlers) != 0 {
				return
			}
			ready = true
			session.send(ipcFrame{Kind: 13})
			continue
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
		if frame.Kind != 3 || frame.RequestID == 0 || frame.RequestID <= lastID || hello.Version == 3 && frame.RequestID%2 != 1 || len(frame.Metadata) != 2 {
			return
		}
		lastID = frame.RequestID
		if !session.beginCall(frame, ctx) {
			return
		}
	}
}
func (session *ipcSession) beginCall(frame ipcFrame, ctx context.Context) bool {
	name, nameOK := frame.Metadata["operation"].(string)
	budget, budgetOK := frame.Metadata["timeoutMs"].(float64)
	if len(frame.Metadata) != 2 || frame.Mode > 1 || !nameOK || len(name) > 128 || !ipcOperationPattern.MatchString(name) || !budgetOK || budget < 1 || budget > 30000 || budget != float64(int64(budget)) {
		return false
	}
	operation, exists := session.server.operations[name]
	if !exists || operation.Mode != frame.Mode {
		session.failure(frame, "input", "OPERATION")
		return true
	}
	if frame.Mode == 0 && !ipcValidJSON(frame.Payload) {
		session.failure(frame, "input", "JSON")
		return true
	}
	session.mu.Lock()
	full := len(session.calls) >= 64
	session.mu.Unlock()
	if full {
		session.failure(frame, "overload", "IN_FLIGHT")
		return true
	}
	cost := ipcHeaderBytes + ipcMaxMetadata + len(frame.Payload)
	if session.owned != nil && !session.owned.reserve(cost) {
		session.failure(frame, "overload", "CAPACITY")
		return true
	}
	admitted := false
	defer func() {
		if !admitted && session.owned != nil {
			session.owned.release(cost)
		}
	}()
	select {
	case ipcRequests <- struct{}{}:
	default:
		session.failure(frame, "overload", "TOTAL")
		return true
	}
	select {
	case ipcExecutions <- struct{}{}:
	default:
		<-ipcRequests
		session.failure(frame, "overload", "EXECUTION")
		return true
	}
	callCtx, stop := context.WithTimeout(ctx, time.Duration(budget)*time.Millisecond)
	session.mu.Lock()
	session.calls[frame.RequestID] = stop
	session.mu.Unlock()
	admitted = true
	go session.execute(frame, operation, callCtx, stop)
	return true
}
func (session *ipcSession) execute(frame ipcFrame, operation ipcOperation, ctx context.Context, stop context.CancelFunc) {
	cost := ipcHeaderBytes + ipcMaxMetadata + len(frame.Payload)
	inputHeld := session.owned != nil
	releaseInput := func() {
		if inputHeld {
			inputHeld = false
			session.owned.release(cost)
		}
	}
	defer releaseInput()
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
	releaseInput()
	frame.Payload = nil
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
	if session.owned != nil {
		if !session.owned.reserve(len(output)) {
			session.failure(frame, "overload", "CAPACITY")
			return
		}
		defer session.owned.release(len(output))
	}
	session.send(ipcFrame{Kind: 4, Mode: frame.Mode, RequestID: frame.RequestID, Metadata: map[string]any{}, Payload: output})
}
func (session *ipcSession) failure(frame ipcFrame, kind, code string) {
	session.send(ipcFrame{Kind: 5, Mode: frame.Mode, RequestID: frame.RequestID, Metadata: map[string]any{"kind": kind, "code": code, "message": "Bridge operation failed: " + code}})
}
func (session *ipcSession) send(frame ipcFrame) {
	if session.sendFrame != nil {
		session.sendFrame(frame)
		return
	}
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
	version := session.version
	if version == 0 {
		version = 2
	}
	wire, err := ipcEncodeVersion(frame, version)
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
