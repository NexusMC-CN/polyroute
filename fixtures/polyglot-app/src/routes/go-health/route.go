package health

import "net/http"

func GET(w http.ResponseWriter, _ *http.Request) {
	_, _ = w.Write([]byte("go-healthy"))
}
