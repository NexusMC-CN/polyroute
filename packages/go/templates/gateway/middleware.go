package main

import (
	"bufio"
	"context"
	"io"
	"mime"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type gatewayBoundaryKey struct{}
type gatewayBoundary struct {
	state      *runtimeState
	query      string
	host       string
	forceQuery bool
}

type gatewayLifetimeKey struct{}

// The ordinary request budget bounds response startup. Only a successfully
// flushed SSE response or a connection hijack promotes it to a long connection.
// Its parent remains the incoming request, so client cancellation still wins.
type gatewayLifetime struct {
	context.Context
	mu        sync.Mutex
	timer     *time.Timer
	streaming bool
	expired   bool
}

func (l *gatewayLifetime) Value(key any) any {
	if _, ok := key.(gatewayLifetimeKey); ok {
		return l
	}
	return l.Context.Value(key)
}

func (l *gatewayLifetime) Err() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.expired {
		return context.DeadlineExceeded
	}
	return l.Context.Err()
}

func gatewayRequestContext(r *http.Request) (context.Context, context.CancelFunc) {
	if _, ok := r.Context().Value(gatewayLifetimeKey{}).(*gatewayLifetime); ok {
		return r.Context(), func() {}
	}
	ctx, cancel := context.WithCancelCause(r.Context())
	// A response-start budget is not a fixed Context deadline: advertising an
	// earlier deadline would make context.WithTimeout skip its own timer, then
	// lose the application's bound after a stream is promoted. Parent/application
	// deadlines remain native and are never extended by this policy.
	lifetime := &gatewayLifetime{Context: ctx}
	lifetime.timer = time.AfterFunc(requestTimeout, func() {
		lifetime.mu.Lock()
		defer lifetime.mu.Unlock()
		if !lifetime.streaming && lifetime.Context.Err() == nil {
			lifetime.expired = true
			cancel(context.DeadlineExceeded)
		}
	})
	return lifetime, func() { lifetime.timer.Stop(); cancel(context.Canceled) }
}

func promoteGatewayConnection(ctx context.Context) {
	if ctx == nil {
		return
	}
	if lifetime, ok := ctx.Value(gatewayLifetimeKey{}).(*gatewayLifetime); ok {
		lifetime.mu.Lock()
		defer lifetime.mu.Unlock()
		if lifetime.Context.Err() == nil {
			lifetime.streaming = true
			lifetime.timer.Stop()
		}
	}
}

func promoteGatewayStream(ctx context.Context, status int, headers http.Header) {
	if status == http.StatusSwitchingProtocols {
		promoteGatewayConnection(ctx)
		return
	}
	if status < 200 || status >= 300 {
		return
	}
	mediaType, _, _ := mime.ParseMediaType(headers.Get("Content-Type"))
	if strings.EqualFold(mediaType, "text/event-stream") {
		promoteGatewayConnection(ctx)
	}
}

func publicGateway(state *atomic.Pointer[runtimeState]) http.Handler {
	var chain http.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		boundary, ok := r.Context().Value(gatewayBoundaryKey{}).(gatewayBoundary)
		if !ok || !validGatewayRequest(r) || reservedGatewayPath(r.URL.Path) ||
			r.URL.RawQuery != boundary.query || r.URL.ForceQuery != boundary.forceQuery || r.Host != boundary.host {
			http.Error(w, "invalid middleware request rewrite", http.StatusBadRequest)
			return
		}
		r.RequestURI = r.URL.RequestURI()
		stripPrivateHeaders(r.Header)
		dispatchGateway(boundary.state).ServeHTTP(w, r)
	})
	for index := len(gatewayMiddleware) - 1; index >= 0; index-- {
		chain = gatewayMiddleware[index](chain)
		if chain == nil {
			panic("Go middleware returned a nil handler")
		}
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bridgeSelectionMu.RLock()
		current := state.Load()
		ctx, release := r.Context(), func() {}
		if current != nil {
			ctx, release = bridgePinRequest(ctx, current.nodeInstanceID)
		}
		bridgeSelectionMu.RUnlock()
		defer release()
		r = r.WithContext(ctx)
		if r.URL.Path == "/livez" || r.URL.Path == "/readyz" || r.URL.Path == nodeReadyPath {
			dispatchGateway(current).ServeHTTP(w, r)
			return
		}
		if current == nil {
			http.Error(w, "not ready", http.StatusServiceUnavailable)
			return
		}
		if !validGatewayRequest(r) || reservedGatewayPath(r.URL.Path) {
			http.Error(w, "invalid request path", http.StatusBadRequest)
			return
		}
		ctx, cancel := gatewayRequestContext(r)
		defer cancel()
		out := filterPublicResponse(w, ctx)
		defer stripPrivateHeaders(out.Header())
		stripPrivateHeaders(r.Header)
		if r.ContentLength > maxRequestBody {
			http.Error(out, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		if r.Body != nil && r.Body != http.NoBody {
			r.Body = http.MaxBytesReader(w, r.Body, maxRequestBody)
		}
		boundary := gatewayBoundary{current, r.URL.RawQuery, r.Host, r.URL.ForceQuery}
		chain.ServeHTTP(out, r.WithContext(context.WithValue(ctx, gatewayBoundaryKey{}, boundary)))
	})
}

func reservedGatewayPath(path string) bool {
	return path == "/readyz" || path == "/livez" || path == "/__polyroute" || strings.HasPrefix(path, "/__polyroute/")
}

func validGatewayRequest(r *http.Request) bool {
	u := r.URL
	if u == nil || u.IsAbs() || u.Host != "" || u.Opaque != "" || u.User != nil || u.Fragment != "" || strings.HasPrefix(u.Path, "//") {
		return false
	}
	if u.RawPath != "" && u.EscapedPath() != u.RawPath {
		return false
	}
	parts, valid := decodePath(u.EscapedPath())
	if !valid {
		return false
	}
	for _, part := range parts {
		if strings.ContainsFunc(part, func(c rune) bool { return c < 32 || c == 127 }) {
			return false
		}
	}
	return true
}

func privateHeader(name string) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimPrefix(name, http.TrailerPrefix)), "x-polyroute-")
}

func stripPrivateHeaders(headers http.Header) {
	for name := range headers {
		if privateHeader(name) {
			delete(headers, name)
			continue
		}
		if strings.EqualFold(name, "Trailer") {
			var allowed []string
			for _, values := range headers[name] {
				for _, item := range strings.Split(values, ",") {
					item = strings.TrimSpace(item)
					if item != "" && !privateHeader(item) {
						allowed = append(allowed, item)
					}
				}
			}
			if len(allowed) == 0 {
				delete(headers, name)
			} else {
				headers[name] = []string{strings.Join(allowed, ", ")}
			}
		}
	}
}

type publicResponseWriter struct {
	http.ResponseWriter
	ctx    context.Context
	status int
}

func (w *publicResponseWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *publicResponseWriter) WriteHeader(status int) {
	stripPrivateHeaders(w.Header())
	if w.status == 0 && (status >= 200 || status == http.StatusSwitchingProtocols) {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}
func (w *publicResponseWriter) beforeWrite() {
	stripPrivateHeaders(w.Header())
	if w.status == 0 {
		w.status = http.StatusOK
	}
}
func (w *publicResponseWriter) Write(body []byte) (int, error) {
	w.beforeWrite()
	return w.ResponseWriter.Write(body)
}
func (w *publicResponseWriter) WriteString(body string) (int, error) { return w.Write([]byte(body)) }
func (w *publicResponseWriter) ReadFrom(body io.Reader) (int64, error) {
	// Wait for actual writes before promoting SSE. A ReaderFrom can otherwise
	// block on its first read after disabling the response-start budget.
	return io.Copy(struct{ io.Writer }{w}, body)
}

type publicResponseCapabilities struct{ *publicResponseWriter }

type publicFlusher interface {
	http.Flusher
	FlushError() error
}

func (w publicResponseCapabilities) Flush() {
	_ = w.FlushError()
}
func (w publicResponseCapabilities) FlushError() error {
	w.beforeWrite()
	if err := http.NewResponseController(w.ResponseWriter).Flush(); err != nil {
		return err
	}
	promoteGatewayStream(w.ctx, w.status, w.Header())
	return nil
}
func (w publicResponseCapabilities) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	stripPrivateHeaders(w.Header())
	conn, buffered, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		promoteGatewayConnection(w.ctx)
	}
	return conn, buffered, err
}
func (w publicResponseCapabilities) Push(target string, options *http.PushOptions) error {
	for out := w.ResponseWriter; out != nil; {
		if pusher, ok := out.(http.Pusher); ok {
			return pusher.Push(target, options)
		}
		unwrapper, ok := out.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			break
		}
		out = unwrapper.Unwrap()
	}
	return http.ErrNotSupported
}

// Expose optional interfaces only when the underlying writer supports them.
func filterPublicResponse(out http.ResponseWriter, contexts ...context.Context) http.ResponseWriter {
	w := &publicResponseWriter{ResponseWriter: out}
	if len(contexts) > 0 {
		w.ctx = contexts[0]
	}
	capabilities := publicResponseCapabilities{w}
	flags := 0
	for current := out; current != nil; {
		if _, ok := current.(http.Flusher); ok {
			flags |= 1
		}
		if _, ok := current.(interface{ FlushError() error }); ok {
			flags |= 1
		}
		if _, ok := current.(http.Hijacker); ok {
			flags |= 2
		}
		if _, ok := current.(http.Pusher); ok {
			flags |= 4
		}
		unwrapper, ok := current.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			break
		}
		current = unwrapper.Unwrap()
	}
	switch flags {
	case 1:
		return struct {
			*publicResponseWriter
			publicFlusher
		}{w, capabilities}
	case 2:
		return struct {
			*publicResponseWriter
			http.Hijacker
		}{w, capabilities}
	case 3:
		return struct {
			*publicResponseWriter
			publicFlusher
			http.Hijacker
		}{w, capabilities, capabilities}
	case 4:
		return struct {
			*publicResponseWriter
			http.Pusher
		}{w, capabilities}
	case 5:
		return struct {
			*publicResponseWriter
			publicFlusher
			http.Pusher
		}{w, capabilities, capabilities}
	case 6:
		return struct {
			*publicResponseWriter
			http.Hijacker
			http.Pusher
		}{w, capabilities, capabilities}
	case 7:
		return struct {
			*publicResponseWriter
			publicFlusher
			http.Hijacker
			http.Pusher
		}{w, capabilities, capabilities, capabilities}
	default:
		return w
	}
}
