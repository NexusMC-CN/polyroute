package main

import (
	"context"
	"net"
	"testing"
	"time"
)

func TestIPCWriterStallClosesSession(t *testing.T) {
	server, peer := net.Pipe()
	defer peer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	session := &ipcSession{conn: server, ctx: ctx, cancel: cancel, output: make(chan []byte, 128)}
	done := make(chan struct{})
	go func() { defer close(done); session.write() }()
	session.send(ipcFrame{Kind: 4, Mode: 1, RequestID: 1, Metadata: map[string]any{}, Payload: make([]byte, 65536)})
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("writer exceeded fixed deadline")
	}
	if ctx.Err() == nil {
		t.Fatal("stalled writer left session live")
	}
}
func TestIPCWriterBudgetIncludesCurrentWrite(t *testing.T) {
	server, peer := net.Pipe()
	defer peer.Close()
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	session := &ipcSession{conn: server, ctx: ctx, cancel: cancel, output: make(chan []byte, 128)}
	for n := 0; n < 9; n++ {
		session.send(ipcFrame{Kind: 4, Mode: 1, RequestID: uint64(n + 1), Metadata: map[string]any{}, Payload: make([]byte, ipcMaxPayload)})
	}
	if ctx.Err() == nil || session.queued > ipcWriterBytes {
		t.Fatal("writer accepted unbounded output")
	}
}
func TestIPCCompiledRegistryValidation(t *testing.T) {
	for _, registry := range []map[string]ipcOperation{{"BAD": {Mode: 1, Handler: func(context.Context, []byte) ([]byte, error) { return nil, nil }}}, {"valid": {Mode: 2, Handler: func(context.Context, []byte) ([]byte, error) { return nil, nil }}}, {"valid": {Mode: 1}}} {
		server, err := startIPCServer("token", "artifact", registry)
		if err == nil {
			server.Close()
			t.Fatal("accepted invalid registry")
		}
	}
}

func TestIPCFinishedHandlerReleasesExecutionBeforeTerminalPublication(t *testing.T) {
	server, peer := net.Pipe()
	defer server.Close()
	defer peer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	callCtx, stop := context.WithCancel(ctx)
	session := &ipcSession{conn: server, ctx: ctx, cancel: cancel, output: make(chan []byte), calls: map[uint64]context.CancelFunc{1: stop}}
	beforeExecutions, beforeRequests := len(ipcExecutions), len(ipcRequests)
	ipcExecutions <- struct{}{}
	ipcRequests <- struct{}{}
	done := make(chan struct{})
	go func() {
		defer close(done)
		session.execute(ipcFrame{Kind: 3, Mode: 1, RequestID: 1}, ipcOperation{Mode: 1, Handler: func(context.Context, []byte) ([]byte, error) { return []byte("ok"), nil }}, callCtx, stop)
	}()
	defer func() { cancel(); <-done }()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		session.mu.Lock()
		queued := session.queued
		session.mu.Unlock()
		if queued > 0 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	session.mu.Lock()
	active := len(session.calls)
	queued := session.queued
	session.mu.Unlock()
	if queued == 0 {
		t.Fatal("terminal response did not reach bounded writer")
	}
	if active != 0 || len(ipcExecutions) != beforeExecutions {
		t.Errorf("finished handler still consumes execution credit: calls=%d executions=%d", active, len(ipcExecutions)-beforeExecutions)
	}
	if len(ipcRequests) != beforeRequests+1 {
		t.Error("pending terminal output lost its request bound")
	}
	select {
	case <-session.output:
	case <-time.After(time.Second):
		t.Fatal("terminal response blocked")
	}
}
