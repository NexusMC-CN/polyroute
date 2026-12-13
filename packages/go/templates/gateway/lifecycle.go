package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

// Keep the process and its Bridge alive until ordinary public requests finish.
// Server.Shutdown deliberately does not own hijacked connections.
type gatewayLifecycle struct {
	mu       sync.Mutex
	server   *http.Server
	sockets  map[net.Conn]struct{}
	draining atomic.Bool
	once     sync.Once
	done     chan struct{}
}

func newGatewayLifecycle() *gatewayLifecycle {
	return &gatewayLifecycle{sockets: make(map[net.Conn]struct{}), done: make(chan struct{})}
}

func (l *gatewayLifecycle) publicServer(handler http.Handler) (*http.Server, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.draining.Load() {
		return nil, errors.New("Gateway is shutting down")
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second, MaxHeaderBytes: 1 << 20}
	l.server = server
	return server, nil
}

type gatewayConnection struct {
	net.Conn
	lifecycle *gatewayLifecycle
	once      sync.Once
}

func (c *gatewayConnection) Close() error {
	err := c.Conn.Close()
	c.once.Do(func() {
		c.lifecycle.mu.Lock()
		delete(c.lifecycle.sockets, c)
		c.lifecycle.mu.Unlock()
	})
	return err
}

func (c *gatewayConnection) CloseWrite() error {
	if half, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return half.CloseWrite()
	}
	return http.ErrNotSupported
}

type gatewayListener struct {
	net.Listener
	lifecycle *gatewayLifecycle
}

func (l gatewayListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	tracked := &gatewayConnection{Conn: conn, lifecycle: l.lifecycle}
	l.lifecycle.mu.Lock()
	l.lifecycle.sockets[tracked] = struct{}{}
	l.lifecycle.mu.Unlock()
	return tracked, nil
}

func (l *gatewayLifecycle) serve(server *http.Server, listener net.Listener) error {
	return server.Serve(gatewayListener{Listener: listener, lifecycle: l})
}

func (l *gatewayLifecycle) controlHandler(next http.Handler, token string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		shutdown := r.URL.Path == "/__polyroute/control/shutdown"
		if !shutdown {
			if r.URL.Path == nodeReadyPath && l.draining.Load() {
				if !secureEqual(r.Header.Get("x-polyroute-control-token"), token) {
					http.Error(w, "unauthorized", http.StatusUnauthorized)
					return
				}
				http.Error(w, "Gateway is shutting down", http.StatusServiceUnavailable)
				return
			}
			next.ServeHTTP(w, r)
			return
		}
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil || !isLoopback(peer) || !secureEqual(r.Header.Get("x-polyroute-control-token"), token) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
		_ = http.NewResponseController(w).Flush()
		l.shutdown()
	})
}

func (l *gatewayLifecycle) shutdown() {
	l.once.Do(func() {
		l.mu.Lock()
		l.draining.Store(true)
		server := l.server
		l.mu.Unlock()
		go func() {
			defer close(l.done)
			if server != nil {
				server.SetKeepAlivesEnabled(false)
				ctx, cancel := context.WithTimeout(context.Background(), time.Second)
				_ = server.Shutdown(ctx)
				cancel()
				_ = server.Close()
			}
			l.mu.Lock()
			sockets := make([]net.Conn, 0, len(l.sockets))
			for socket := range l.sockets {
				sockets = append(sockets, socket)
			}
			l.sockets = make(map[net.Conn]struct{})
			l.mu.Unlock()
			for _, socket := range sockets {
				_ = socket.Close()
			}
		}()
	})
}
