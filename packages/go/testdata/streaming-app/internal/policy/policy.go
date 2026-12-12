package policy

import (
	"bufio"
	"net"
	"net/http"
)

// A conventional middleware wrapper exposes Unwrap for ResponseController.
type response struct{ http.ResponseWriter }

func (w response) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w response) Flush()                      { _ = http.NewResponseController(w.ResponseWriter).Flush() }
func (w response) FlushError() error           { return http.NewResponseController(w.ResponseWriter).Flush() }
func (w response) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return http.NewResponseController(w.ResponseWriter).Hijack()
}

func Apply(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer streaming" {
			http.Error(w, "denied", 401)
			return
		}
		w.Header().Set("X-Policy", "applied")
		next.ServeHTTP(response{w}, r)
	})
}
