package service

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"runtime"
	"time"
)

func Echo(_ context.Context, body []byte) ([]byte, error) { return body, nil }
func Delay(ctx context.Context, body []byte) ([]byte, error) {
	var value struct {
		Ms int `json:"ms"`
	}
	if json.Unmarshal(body, &value) != nil || value.Ms < 0 || value.Ms > 1000 {
		return nil, errors.New("invalid delay")
	}
	select {
	case <-time.After(time.Duration(value.Ms) * time.Millisecond):
		return body, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
func Wait(ctx context.Context, _ []byte) ([]byte, error) { <-ctx.Done(); return nil, ctx.Err() }
func Ignore(_ context.Context, body []byte) ([]byte, error) {
	time.Sleep(300 * time.Millisecond)
	return body, nil
}
func Panic(_ context.Context, _ []byte) ([]byte, error) { panic("fixture panic") }
func Stats(_ context.Context, _ []byte) ([]byte, error) {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return json.Marshal(map[string]any{"totalAlloc": m.TotalAlloc, "mallocs": m.Mallocs, "heapAlloc": m.HeapAlloc, "heapSys": m.HeapSys, "numGC": m.NumGC})
}

// Baseline wrappers share the same business function with the IPC experiment.
func HTTPEcho(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, "body", 400)
		return
	}
	output, err := Echo(r.Context(), body)
	if err != nil {
		http.Error(w, "business", 400)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(output)
}
func HTTPStats(w http.ResponseWriter, r *http.Request) {
	output, _ := Stats(r.Context(), nil)
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(output)
}
