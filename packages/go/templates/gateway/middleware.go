package main

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"strings"
	"sync/atomic"
)

type gatewayBoundaryKey struct{}
type gatewayBoundary struct {
	state      *runtimeState
	query      string
	host       string
	forceQuery bool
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
		current := state.Load()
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
		out := filterPublicResponse(w)
		defer stripPrivateHeaders(out.Header())
		stripPrivateHeaders(r.Header)
		if r.ContentLength > maxRequestBody {
			http.Error(out, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		if r.Body != nil && r.Body != http.NoBody {
			r.Body = http.MaxBytesReader(w, r.Body, maxRequestBody)
		}
		ctx, cancel := context.WithTimeout(r.Context(), requestTimeout)
		defer cancel()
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

type publicResponseWriter struct{ http.ResponseWriter }

func (w *publicResponseWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *publicResponseWriter) WriteHeader(status int) {
	stripPrivateHeaders(w.Header())
	w.ResponseWriter.WriteHeader(status)
}
func (w *publicResponseWriter) Write(body []byte) (int, error) {
	stripPrivateHeaders(w.Header())
	return w.ResponseWriter.Write(body)
}
func (w *publicResponseWriter) WriteString(body string) (int, error) { return w.Write([]byte(body)) }
func (w *publicResponseWriter) ReadFrom(body io.Reader) (int64, error) {
	stripPrivateHeaders(w.Header())
	if reader, ok := w.ResponseWriter.(io.ReaderFrom); ok {
		return reader.ReadFrom(body)
	}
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
	stripPrivateHeaders(w.Header())
	return http.NewResponseController(w.ResponseWriter).Flush()
}
func (w publicResponseCapabilities) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	stripPrivateHeaders(w.Header())
	return w.ResponseWriter.(http.Hijacker).Hijack()
}
func (w publicResponseCapabilities) Push(target string, options *http.PushOptions) error {
	return w.ResponseWriter.(http.Pusher).Push(target, options)
}

// Expose optional interfaces only when the underlying writer supports them.
func filterPublicResponse(out http.ResponseWriter) http.ResponseWriter {
	w := &publicResponseWriter{out}
	capabilities := publicResponseCapabilities{w}
	flags := 0
	if _, ok := out.(http.Flusher); ok {
		flags |= 1
	}
	if _, ok := out.(http.Hijacker); ok {
		flags |= 2
	}
	if _, ok := out.(http.Pusher); ok {
		flags |= 4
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
