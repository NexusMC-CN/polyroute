package main

import (
	"context"
	"net"
	"testing"
	"time"
)

func TestV3ResponseKeepsRequestCreditUntilWritten(t *testing.T) {
	left, right := net.Pipe()
	defer left.Close()
	defer right.Close()
	_ = right.SetDeadline(time.Now().Add(3 * time.Second))
	handled := make(chan struct{})
	server := &ipcServer{operations: map[string]ipcOperation{"echo": {Mode: 1, Handler: func(context.Context, []byte) ([]byte, error) { close(handled); return []byte{1}, nil }}}}
	done := make(chan struct{})
	go func() {
		defer close(done)
		server.serveV3(left, left, &ipcHello{Version: 3, NodeInstanceID: "node", Capabilities: ipcSupportedCapabilities})
	}()
	send := func(frame ipcFrame) {
		wire, err := ipcEncodeV3Frame(frame)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = right.Write(wire); err != nil {
			t.Fatal(err)
		}
	}
	send(ipcFrame{Kind: 12, Metadata: map[string]any{"handlers": []any{}}})
	if _, err := ipcReadVersion(right, 3); err != nil {
		t.Fatal(err)
	}
	send(ipcFrame{Kind: 3, Mode: 1, RequestID: 1, Metadata: map[string]any{"operation": "echo", "timeoutMs": 5000}})
	<-handled
	time.Sleep(10 * time.Millisecond)
	if len(ipcRequests) != 1 {
		t.Error("pending response released request credit before write completion")
	}
	if _, err := ipcReadVersion(right, 3); err != nil {
		t.Fatal(err)
	}
	right.Close()
	<-done
}

func TestV3PromisedReceiveWindow(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	session := &ipcV3Session{base: &ipcSession{ctx: ctx}}
	stream := session.makeStream(1, true, ctx, cancel, false, false)
	if session.budget.reserve(8*1024*1024 - 65536 + 1) {
		t.Fatal("later calls consumed the promised receive window")
	}
	if !session.budget.reserve(8*1024*1024 - 65536) {
		t.Fatal("remaining budget unavailable")
	}
	if !stream.receive(ipcFrame{Kind: 8, Mode: 2, RequestID: 1, Payload: make([]byte, 65536)}) || stream.length != 65536 {
		t.Fatal("promised DATA rejected under competing unary load")
	}
	stream.sessionClosed()
	session.budget.release(8*1024*1024 - 65536)
	if session.budget.used != 0 {
		t.Fatal("receive reservation leaked")
	}
}
