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
