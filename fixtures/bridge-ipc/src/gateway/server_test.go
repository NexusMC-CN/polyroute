package main

import (
	"bytes"
	"io"
	"net"
	"testing"
	"time"
)

func TestConcurrentCallsAndCancellation(t *testing.T) {
	server, client := net.Pipe()
	done := make(chan struct{})
	go func() { defer close(done); serveConnection(server) }()
	defer func() {
		_ = client.Close()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Error("session did not stop")
		}
	}()
	_ = client.SetDeadline(time.Now().Add(5 * time.Second))
	write := func(frame Frame) error {
		wire, err := encodeFrame(frame)
		if err != nil {
			return err
		}
		_, err = client.Write(wire)
		return err
	}
	writeDone := make(chan error, 1)
	go func() {
		for id := uint64(1); id <= 32; id++ {
			if err := write(Frame{Kind: 3, Mode: 1, RequestID: id, Metadata: map[string]any{"operation": "echo.bytes", "timeoutMs": float64(1000)}, Payload: []byte{byte(id), 0, 255}}); err != nil {
				writeDone <- err
				return
			}
		}
		writeDone <- nil
	}()
	seen := map[uint64]bool{}
	for range 32 {
		frame, err := readFrame(client)
		if err != nil {
			t.Fatal(err)
		}
		if frame.Kind != 4 || seen[frame.RequestID] || !bytes.Equal(frame.Payload, []byte{byte(frame.RequestID), 0, 255}) {
			t.Fatalf("invalid response %#v", frame)
		}
		seen[frame.RequestID] = true
	}
	if err := <-writeDone; err != nil {
		t.Fatal(err)
	}
	if err := write(Frame{Kind: 3, Mode: 1, RequestID: 33, Metadata: map[string]any{"operation": "wait.bytes", "timeoutMs": float64(1000)}}); err != nil {
		t.Fatal(err)
	}
	if err := write(Frame{Kind: 6, RequestID: 33}); err != nil {
		t.Fatal(err)
	}
	frame, err := readFrame(client)
	if err != nil {
		t.Fatal(err)
	}
	if frame.Kind != 5 || frame.Metadata["kind"] != "cancelled" {
		t.Fatalf("cancellation result %#v", frame)
	}
}

func TestRejectDuplicateRequestIdentity(t *testing.T) {
	server, client := net.Pipe()
	done := make(chan struct{})
	go func() { defer close(done); serveConnection(server) }()
	defer client.Close()
	_ = client.SetDeadline(time.Now().Add(3 * time.Second))
	wire, _ := encodeFrame(Frame{Kind: 3, Mode: 1, RequestID: 1, Metadata: map[string]any{"operation": "wait.bytes", "timeoutMs": float64(1000)}})
	if _, err := client.Write(append(wire, wire...)); err != nil && err != io.ErrClosedPipe {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("duplicate request ID kept session alive")
	}
}
