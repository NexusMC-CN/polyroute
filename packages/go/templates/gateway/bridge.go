package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const bridgeRequestBytes = @@BRIDGE_REQUEST_BYTES@@
const bridgeResponseBytes = @@BRIDGE_RESPONSE_BYTES@@
const bridgeTimeoutMs = @@BRIDGE_TIMEOUT_MS@@

var bridgeCredential string

type bridgeRoute struct {
	Method, Path string
	Handler      http.HandlerFunc
}
type bridgeInfo struct {
	ProtocolVersion      int    `json:"protocolVersion"`
	Endpoint             string `json:"endpoint"`
	MaxRequestBodyBytes  int    `json:"maxRequestBodyBytes"`
	MaxResponseBodyBytes int    `json:"maxResponseBodyBytes"`
	RequestTimeoutMs     int    `json:"requestTimeoutMs"`
}

func startBridge(controlToken, nodeToken string) (*bridgeInfo, error) {
	token := os.Getenv("POLYROUTE_BRIDGE_TOKEN")
	_ = os.Unsetenv("POLYROUTE_BRIDGE_TOKEN")
	if len(compiledBridgeRoutes) == 0 {
		return nil, nil
	}
	if !tokenPattern.MatchString(token) || token == controlToken || token == nodeToken {
		return nil, errors.New("distinct private bridge token required")
	}
	bridgeCredential = token
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	server := &http.Server{Handler: privateBridge(token), ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 1 << 20}
	go func() { _ = server.Serve(listener) }()
	return &bridgeInfo{1, "http://" + listener.Addr().String(), bridgeRequestBytes, bridgeResponseBytes, bridgeTimeoutMs}, nil
}

func bridgeFailure(w http.ResponseWriter, status int, kind, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("x-polyroute-bridge-error", kind)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"code": "POLYROUTE_BRIDGE_" + strings.ToUpper(kind), "message": message})
}

func privateBridge(token string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("x-polyroute-bridge-artifact", gatewayArtifactID)
		w.Header().Set("x-polyroute-bridge-protocol", "1")
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil || !isLoopback(peer) {
			bridgeFailure(w, 403, "protocol", "loopback only")
			return
		}
		if !secureEqual(r.Header.Get("x-polyroute-bridge-token"), token) {
			bridgeFailure(w, 401, "protocol", "unauthorized")
			return
		}
		if r.Header.Get("x-polyroute-bridge-protocol") != "1" || r.Header.Get("x-polyroute-bridge-artifact") != gatewayArtifactID {
			bridgeFailure(w, 409, "protocol", "incompatible bridge")
			return
		}
		if r.Method == "GET" && r.URL.Path == "/__polyroute/bridge/ready" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"protocolVersion": 1, "gatewayArtifactId": gatewayArtifactID})
			return
		}
		var handler http.HandlerFunc
		for _, route := range compiledBridgeRoutes {
			if route.Path == r.URL.Path && route.Method == r.Method && r.URL.EscapedPath() == r.URL.Path {
				handler = route.Handler
				break
			}
		}
		if handler == nil {
			bridgeFailure(w, 404, "input", "unregistered bridge method or path")
			return
		}
		deadline := time.Now().Add(time.Duration(bridgeTimeoutMs) * time.Millisecond)
		supplied, err := strconv.ParseInt(r.Header.Get("x-polyroute-bridge-deadline"), 10, 64)
		if err != nil || supplied <= 0 {
			bridgeFailure(w, 400, "input", "invalid deadline")
			return
		}
		if requested := time.UnixMilli(supplied); requested.Before(deadline) {
			deadline = requested
		}
		if !deadline.After(time.Now()) {
			bridgeFailure(w, 504, "timeout", "deadline exceeded")
			return
		}
		ctx, cancel := context.WithDeadline(r.Context(), deadline)
		defer cancel()
		_ = http.NewResponseController(w).SetReadDeadline(deadline)
		_ = http.NewResponseController(w).SetWriteDeadline(deadline.Add(time.Second))
		r.Body = http.MaxBytesReader(w, r.Body, bridgeRequestBytes)
		defer r.Body.Close()
		body, err := io.ReadAll(r.Body)
		if err != nil {
			bridgeFailure(w, 413, "input", "invalid or oversized request body")
			return
		}
		if len(body) > 0 && (!strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/json") || !json.Valid(body)) {
			bridgeFailure(w, 400, "input", "request body must be JSON")
			return
		}
		requestID := r.Header.Get("x-polyroute-bridge-request")
		if len(requestID) != 32 {
			bridgeFailure(w, 400, "input", "invalid request ID")
			return
		}
		stripPrivateHeaders(r.Header)
		r.Header.Set("X-Request-Id", requestID)
		r.Body = io.NopCloser(bytes.NewReader(body))
		buffered := &bridgeWriter{header: make(http.Header)}
		panicked := false
		func() {
			defer func() {
				if recover() != nil {
					panicked = true
				}
			}()
			handler.ServeHTTP(buffered, r.WithContext(ctx))
		}()
		if ctx.Err() != nil {
			bridgeFailure(w, 504, "timeout", "deadline exceeded")
			return
		}
		if panicked || buffered.overflow {
			bridgeFailure(w, 502, "protocol", "handler panic or response limit exceeded")
			return
		}
		if buffered.status == 0 {
			buffered.status = 200
		}
		if buffered.status >= 200 && buffered.status < 300 && r.Method != "HEAD" && buffered.status != 204 && buffered.status != 205 && (!strings.HasPrefix(strings.ToLower(buffered.header.Get("Content-Type")), "application/json") || !json.Valid(buffered.body.Bytes())) {
			bridgeFailure(w, 502, "protocol", "handler response must be JSON")
			return
		}
		stripPrivateHeaders(buffered.header)
		for key, values := range buffered.header {
			w.Header()[key] = values
		}
		w.Header().Set("x-polyroute-bridge-request", requestID)
		w.WriteHeader(buffered.status)
		if r.Method != "HEAD" {
			_, _ = w.Write(buffered.body.Bytes())
		}
	})
}

type bridgeWriter struct {
	header   http.Header
	body     bytes.Buffer
	status   int
	overflow bool
}

func (w *bridgeWriter) Header() http.Header { return w.header }
func (w *bridgeWriter) WriteHeader(status int) {
	if status < 200 || status > 599 {
		panic("invalid bridge response status")
	}
	if w.status == 0 {
		w.status = status
	}
}
func (w *bridgeWriter) Write(data []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	if w.overflow || w.body.Len()+len(data) > bridgeResponseBytes {
		w.overflow = true
		return 0, errors.New("bridge response limit exceeded")
	}
	return w.body.Write(data)
}
