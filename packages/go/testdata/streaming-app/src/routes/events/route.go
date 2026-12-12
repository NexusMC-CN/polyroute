package events

import (
	"fmt"
	"net/http"
	"sync/atomic"
	"time"
)

var canceled atomic.Int64

func GET(w http.ResponseWriter, r *http.Request) {
	if r.PathValue("id") == "canceled" {
		fmt.Fprint(w, canceled.Load())
		return
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("X-Polyroute-Leak", "private-go-value")
	fmt.Fprintf(w, "data: first:%s:%s\n\n", r.PathValue("id"), r.URL.RawQuery)
	if err := http.NewResponseController(w).Flush(); err != nil {
		return
	}
	select {
	case <-r.Context().Done():
		canceled.Add(1)
		return
	case <-time.After(450 * time.Millisecond):
	}
	fmt.Fprint(w, "data: second\n\n")
	if err := http.NewResponseController(w).Flush(); err != nil {
		return
	}
	<-r.Context().Done()
	canceled.Add(1)
}
