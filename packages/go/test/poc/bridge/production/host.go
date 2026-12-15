package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

func main() {
	token := os.Getenv("POLYROUTE_IPC_TEST_TOKEN")
	_ = os.Unsetenv("POLYROUTE_IPC_TEST_TOKEN")
	gate := make(chan struct{})
	orderGate := make(chan struct{})
	var gateOnce, orderOnce sync.Once
	var blocked, ordered atomic.Int64
	release := func() { gateOnce.Do(func() { close(gate) }) }
	releaseOrder := func() { orderOnce.Do(func() { close(orderGate) }) }
	echo := func(_ context.Context, input []byte) ([]byte, error) { return input, nil }
	operations := map[string]ipcOperation{
		"callback.error": {Mode: 0, Handler: func(ctx context.Context, _ []byte) ([]byte, error) {
			err := ipcCallNodeStream(ctx, "node.failure", strings.NewReader(""), io.Discard, nil)
			return json.Marshal(map[string]bool{"cancelled": errors.Is(err, context.Canceled), "failed": err != nil})
		}},
		"callback.json": {Mode: 0, Handler: func(ctx context.Context, input []byte) ([]byte, error) {
			return ipcCallNode(ctx, "node.echo", 0, input)
		}},
		"callback.bytes": {Mode: 1, Handler: func(ctx context.Context, input []byte) ([]byte, error) {
			return ipcCallNode(ctx, "node.bytes", 1, input)
		}},
		"background.bytes": {Mode: 1, Handler: func(context.Context, []byte) ([]byte, error) {
			return ipcCallNode(context.Background(), "node.bytes", 1, nil)
		}},
		"echo.stream": {Mode: 2, StreamHandler: func(ctx context.Context, input io.Reader, output io.Writer, closeWrite func() error) error {
			_, err := io.Copy(output, input)
			return err
		}},
		"callback.stream": {Mode: 2, StreamHandler: func(ctx context.Context, input io.Reader, output io.Writer, closeWrite func() error) error {
			return ipcCallNodeStream(ctx, "node.stream", input, output, closeWrite)
		}},
		"unsafe.json": {Mode: 0, Handler: func(context.Context, []byte) ([]byte, error) { return []byte("9007199254740992"), nil }},
		"deep.json": {Mode: 0, Handler: func(context.Context, []byte) ([]byte, error) {
			return []byte(strings.Repeat("[", 129) + "null" + strings.Repeat("]", 129)), nil
		}},
		"nodes.json": {Mode: 0, Handler: func(context.Context, []byte) ([]byte, error) {
			return []byte("[" + strings.Repeat("null,", 100000) + "null]"), nil
		}},
		"hooks.json": {Mode: 0, Handler: func(context.Context, []byte) ([]byte, error) {
			return []byte(string([]byte{123, 34}) + "toJSON" + string([]byte{34, 58, 49, 125})), nil
		}},
		"exponent.json": {Mode: 0, Handler: func(context.Context, []byte) ([]byte, error) {
			return []byte("[" + strings.Repeat("1e15,", 99998) + "1e15]"), nil
		}},
		"echo.bytes": {Mode: 1, Handler: echo}, "echo.json": {Mode: 0, Handler: echo},
		"panic.bytes":   {Mode: 1, Handler: func(context.Context, []byte) ([]byte, error) { panic("secret internal stack") }},
		"failure.bytes": {Mode: 1, Handler: func(context.Context, []byte) ([]byte, error) { return nil, errors.New("secret internal failure") }},
		"input.bytes":   {Mode: 1, Handler: func(context.Context, []byte) ([]byte, error) { return nil, ipcErrInput }},
		"bad.json":      {Mode: 0, Handler: func(context.Context, []byte) ([]byte, error) { return []byte("{"), nil }},
		"large.bytes":   {Mode: 1, Handler: func(context.Context, []byte) ([]byte, error) { return make([]byte, 1048577), nil }},
		"ignore.bytes": {Mode: 1, Handler: func(_ context.Context, input []byte) ([]byte, error) {
			blocked.Add(1)
			defer blocked.Add(-1)
			<-gate
			return input, nil
		}},
		"order.bytes": {Mode: 1, Handler: func(_ context.Context, input []byte) ([]byte, error) {
			ordered.Add(1)
			<-orderGate
			time.Sleep(time.Duration(63-int(input[0])) * 3 * time.Millisecond)
			return input, nil
		}},
		"delay.bytes": {Mode: 1, Handler: func(ctx context.Context, input []byte) ([]byte, error) {
			select {
			case <-time.After(time.Duration(input[0]) * time.Millisecond):
				return input, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}},
	}
	server, err := startIPCServer(token, "production-gateway", operations)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	output := json.NewEncoder(os.Stdout)
	_ = output.Encode(map[string]any{"path": server.Path, "gatewayArtifactId": "production-gateway"})
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		switch scanner.Text() {
		case "peer":
			server.mu.Lock()
			id := ""
			if peer := server.peers[strings.Repeat("b", 32)]; peer != nil && peer.ready.Load() {
				id = peer.hello.SessionID
			}
			server.mu.Unlock()
			_ = output.Encode(id)
		case "disconnect":
			server.mu.Lock()
			for conn := range server.connections {
				_ = conn.Close()
			}
			server.mu.Unlock()
			_ = output.Encode(true)
		case "stats":
			server.mu.Lock()
			connections := len(server.connections)
			server.mu.Unlock()
			_ = output.Encode(map[string]any{"blocked": blocked.Load(), "ordered": ordered.Load(), "connections": connections, "executions": len(ipcExecutions), "requests": len(ipcRequests), "streams": len(ipcStreamLeases)})
		case "release":
			release()
			_ = output.Encode(map[string]bool{"released": true})
		case "order":
			releaseOrder()
			_ = output.Encode(map[string]bool{"released": true})
		}
	}
	release()
	releaseOrder()
	server.Close()
}
