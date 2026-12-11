package users

import (
	"encoding/json"
	"net/http"
	"os"
)

func GET(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"language": "go", "id": r.PathValue("id"), "pid": os.Getpid()})
}

func HEAD(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("X-Route-Handler", "go-head")
	w.WriteHeader(http.StatusOK)
}
