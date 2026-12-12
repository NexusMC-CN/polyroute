package main

import (
	"context"
	"net"
	"testing"
	"time"
)

// Regression: releasing execution credit on CANCEL would admit the second client.
func TestCancelledHandlersRetainExecutionCreditUntilTheyReturn(t *testing.T) {
	started, cancelled := make(chan struct{}, 64), make(chan struct{}, 64)
	release := make(chan struct{})
	operations["hold.bytes"] = operation{1, func(ctx context.Context, _ []byte) ([]byte, error) {
		started <- struct{}{}
		<-ctx.Done()
		cancelled <- struct{}{}
		<-release
		return nil, ctx.Err()
	}}
	defer delete(operations, "hold.bytes")
	released := false
	defer func() {
		if !released {
			close(release)
		}
	}()
	open := func() net.Conn {
		server, client := net.Pipe()
		done := make(chan struct{})
		go func() { defer close(done); serveConnection(server) }()
		_ = client.SetDeadline(time.Now().Add(5 * time.Second))
		t.Cleanup(func() {
			_ = client.Close()
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Error("session did not stop")
			}
		})
		return client
	}
	write := func(client net.Conn, frame Frame) {
		t.Helper()
		wire, err := encodeFrame(frame)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = client.Write(wire); err != nil {
			t.Fatal(err)
		}
	}
	await := func(ch <-chan struct{}) {
		t.Helper()
		for range 64 {
			select {
			case <-ch:
			case <-time.After(3 * time.Second):
				t.Fatal("handler state deadline")
			}
		}
	}
	first, second := open(), open()
	for id := uint64(1); id <= 64; id++ {
		write(first, Frame{Kind: 3, Mode: 1, RequestID: id, Metadata: map[string]any{"operation": "hold.bytes", "timeoutMs": float64(5000)}})
	}
	await(started)
	for id := uint64(1); id <= 64; id++ {
		write(first, Frame{Kind: 6, RequestID: id})
	}
	await(cancelled)
	if executing.Load() != 64 || inFlight.Load() != 64 {
		t.Fatalf("cancelled work lost credit: executing=%d inflight=%d", executing.Load(), inFlight.Load())
	}
	write(second, Frame{Kind: 3, Mode: 1, RequestID: 1, Metadata: map[string]any{"operation": "echo.bytes", "timeoutMs": float64(1000)}, Payload: []byte{7}})
	response, err := readFrame(second)
	if err != nil || response.Kind != 5 || response.Metadata["kind"] != "overload" {
		t.Fatalf("cancelled handlers admitted new business: %#v %v", response, err)
	}
	close(release)
	released = true
	for range 64 {
		response, err = readFrame(first)
		if err != nil || response.Kind != 5 || response.Metadata["kind"] != "cancelled" {
			t.Fatalf("terminal response: %#v %v", response, err)
		}
	}
	deadline := time.Now().Add(time.Second)
	for executing.Load() != 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if executing.Load() != 0 {
		t.Fatal("completed handlers retained credit")
	}
	write(second, Frame{Kind: 3, Mode: 1, RequestID: 2, Metadata: map[string]any{"operation": "echo.bytes", "timeoutMs": float64(1000)}, Payload: []byte{7}})
	response, err = readFrame(second)
	if err != nil || response.Kind != 4 || len(response.Payload) != 1 || response.Payload[0] != 7 {
		t.Fatalf("released capacity did not recover: %#v %v", response, err)
	}
}
