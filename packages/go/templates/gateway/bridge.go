package main

import (
	"context"
	"errors"
	"os"
	"os/signal"
	"sync"
	"syscall"
)

// Public startup contains only an instance description. The parent already owns
// the private credential and adds it to the authenticated Node connection.
type bridgeInfo struct {
	ProtocolVersion  int    `json:"protocolVersion"`
	Path             string `json:"path"`
	MaxQueuedCalls   int    `json:"maxQueuedCalls"`
	MaxInFlightCalls int    `json:"maxInFlightCalls"`
	MaxOwnedBytes    int    `json:"maxOwnedBytes"`
	MaxWriterBytes   int    `json:"maxWriterBytes"`
	RequestTimeoutMs int    `json:"requestTimeoutMs"`
}

type bridgeServer interface{ Close() }

var bridgeCredential string
var bridgeInstance bridgeServer
var bridgeSelectionMu sync.RWMutex
var bridgePinRequest = func(ctx context.Context, instance string) (context.Context, func()) { return ctx, func() {} }
var bridgeInstanceReady = func(instance string) bool { return true }
var bridgeInstanceBusy = func(instance string) int { return 0 }
var bridgeNeedsInstance bool

func validNodeInstance(id string) bool {
	if len(id) != 32 {
		return false
	}
	for _, c := range id {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// Assigned by ipc_registry.go only when at least one operation was compiled.
var compiledBridgeStart func(string) (*bridgeInfo, bridgeServer, error)

func closeBridge() {
	if bridgeInstance != nil {
		bridgeInstance.Close()
	}
}

func startBridge(controlToken, nodeToken string) (*bridgeInfo, error) {
	token := os.Getenv("POLYROUTE_BRIDGE_TOKEN")
	_ = os.Unsetenv("POLYROUTE_BRIDGE_TOKEN")
	if compiledBridgeStart == nil {
		return nil, nil
	}
	if len(token) > 256 || !tokenPattern.MatchString(token) || token == controlToken || token == nodeToken {
		return nil, errors.New("distinct private bridge token required")
	}
	info, server, err := compiledBridgeStart(token)
	if err != nil {
		return nil, err
	}
	bridgeCredential = token
	bridgeInstance = server
	// Close the listener before exiting so Unix removes only its own socket
	// directory. Windows process termination also releases its private pipe.
	stopping := make(chan os.Signal, 1)
	signal.Notify(stopping, os.Interrupt, syscall.SIGTERM)
	go func() { <-stopping; closeBridge(); os.Exit(0) }()
	return info, nil
}
