package socket

import (
	"fmt"
	"github.com/gorilla/websocket"
	"io"
	"net/http"
	"sync/atomic"
)

var upgrader = websocket.Upgrader{}
var closed atomic.Int64

func GET(w http.ResponseWriter, r *http.Request) {
	if r.PathValue("id") == "canceled" {
		fmt.Fprint(w, closed.Load())
		return
	}
	if r.Header.Get("X-Polyroute-Forged") != "" {
		http.Error(w, "private request header leaked", 500)
		return
	}
	w.Header().Set("X-Public-Route", r.PathValue("id"))
	w.Header().Set("X-Polyroute-Leak", "private-go-value")
	conn, err := upgrader.Upgrade(w, r, w.Header())
	if err != nil {
		return
	}
	defer conn.Close()
	defer closed.Add(1)
	for {
		kind, reader, err := conn.NextReader()
		if err != nil {
			return
		}
		writer, err := conn.NextWriter(kind)
		if err != nil {
			return
		}
		if _, err = io.Copy(writer, reader); err != nil {
			return
		}
		if err = writer.Close(); err != nil {
			return
		}
	}
}
