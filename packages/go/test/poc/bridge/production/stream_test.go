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

func TestV3TerminalCannotOvertakeQueuedData(t *testing.T) {
	left, right := net.Pipe()
	defer left.Close()
	defer right.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	v := &ipcV3Session{base: &ipcSession{ctx: ctx, cancel: cancel, conn: left}, credits: map[uint64]*ipcV3Packet{}, notify: make(chan struct{}, 1)}
	v.enqueue(ipcFrame{Kind: 3, Mode: 1, RequestID: 1, Payload: []byte{1}})
	v.enqueue(ipcFrame{Kind: 8, Mode: 2, RequestID: 3, Payload: []byte{2}})
	v.enqueue(ipcFrame{Kind: 10, Mode: 2, RequestID: 3})
	done := make(chan struct{})
	go func() { defer close(done); v.write() }()
	_ = right.SetReadDeadline(time.Now().Add(time.Second))
	seenData := false
	for i := 0; i < 3; i++ {
		frame, err := ipcReadVersion(right, 3)
		if err != nil {
			t.Fatal(err)
		}
		if frame.Kind == 8 {
			seenData = true
		}
		if frame.Kind == 10 && !seenData {
			t.Error("HALF_CLOSE overtook DATA")
		}
	}
	v.close()
	<-done
}

func TestV3ReceivedSuccessSurvivesACKFailure(t *testing.T) {
	left, right := net.Pipe()
	defer left.Close()
	baseCtx, stop := context.WithCancel(context.Background())
	defer stop()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	v := &ipcV3Session{base: &ipcSession{ctx: baseCtx, cancel: stop, conn: left}, streams: map[uint64]*ipcV3Stream{}, credits: map[uint64]*ipcV3Packet{}, notify: make(chan struct{}, 1)}
	stream := v.makeStream(2, false, ctx, cancel, false, false)
	stream.workers = 1
	stream.localHalf = true
	v.streams[2] = stream
	defer stream.workerDone()
	if !stream.receive(ipcFrame{Kind: 8, Mode: 2, RequestID: 2, Payload: []byte{7, 8}}) || !stream.receive(ipcFrame{Kind: 10, Mode: 2, RequestID: 2}) || !stream.receive(ipcFrame{Kind: 11, Mode: 2, RequestID: 2}) {
		t.Fatal("valid success rejected")
	}
	right.Close()
	done := make(chan struct{})
	go func() { defer close(done); v.write() }()
	<-done
	stream.sessionClosed()
	output := make([]byte, 2)
	n, err := stream.Read(output)
	if err != nil || n != 2 || output[0] != 7 || output[1] != 8 {
		t.Fatalf("ACK failure destroyed the received result: %v %v %v", n, output, err)
	}
}
