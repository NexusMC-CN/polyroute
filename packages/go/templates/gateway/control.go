package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"
)

const reloadPath = "/__polyroute/control/reload"
const nodeReadyPath = "/__polyroute/ready"

type reloadRequest struct {
	NodeInstanceID    string `json:"nodeInstanceId,omitempty"`
	GenerationID      string `json:"generationId"`
	GatewayArtifactID string `json:"gatewayArtifactId"`
	NodeArtifactID    string `json:"nodeArtifactId"`
	GoRegistryID      string `json:"goRegistryId"`
	ManifestPath      string `json:"manifestPath"`
	NodeEndpoint      string `json:"nodeEndpoint"`
	NodeToken         string `json:"nodeToken"`
}

func controlGateway(state *atomic.Pointer[runtimeState], token, buildRoot string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/__polyroute/control/bridge/drain" {
			if r.Method != "GET" || !secureEqual(r.Header.Get("x-polyroute-control-token"), token) {
				http.Error(w, "unauthorized", 401)
				return
			}
			id := r.URL.Query().Get("nodeInstanceId")
			if !validNodeInstance(id) {
				http.Error(w, "invalid Node instance", 400)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]int{"active": bridgeInstanceBusy(id)})
			return
		}
		if r.URL.Path == "/__polyroute/ready" {
			if r.Method != http.MethodGet || !secureEqual(r.Header.Get("x-polyroute-control-token"), token) {
				http.Error(w, "unauthorized", 401)
				return
			}
			current := state.Load()
			if current == nil || (hasNodeRoutes(current.manifest) || bridgeNeedsInstance) && checkNode(current) != nil {
				http.Error(w, "not ready", 503)
				return
			}
			w.Header().Set("content-type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"generationId": current.manifest.GenerationID, "gatewayArtifactId": gatewayArtifactID, "nodeArtifactId": current.manifest.NodeArtifactID, "goRegistryId": goRegistryID})
			return
		}
		if r.URL.Path != reloadPath || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil || !isLoopback(peer) {
			http.Error(w, "loopback only", 403)
			return
		}
		if !secureEqual(r.Header.Get("x-polyroute-control-token"), token) {
			http.Error(w, "unauthorized", 401)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		defer r.Body.Close()
		data, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "invalid request", 400)
			return
		}
		decoder := json.NewDecoder(strings.NewReader(string(data)))
		decoder.DisallowUnknownFields()
		var candidate reloadRequest
		if err = decoder.Decode(&candidate); err != nil {
			http.Error(w, "invalid request", 400)
			return
		}
		if decoder.Decode(new(any)) != io.EOF {
			http.Error(w, "invalid request", 400)
			return
		}
		if candidate.GatewayArtifactID != gatewayArtifactID || candidate.GoRegistryID != goRegistryID {
			http.Error(w, "compiled Gateway identity mismatch", 409)
			return
		}
		if candidate.ManifestPath == "" || candidate.NodeToken == "" {
			http.Error(w, "missing candidate fields", 400)
			return
		}
		if !tokenPattern.MatchString(candidate.NodeToken) || candidate.NodeToken == token || candidate.NodeToken == bridgeCredential {
			http.Error(w, "distinct Node credential required", 400)
			return
		}
		endpoint, err := url.Parse(candidate.NodeEndpoint)
		if err != nil || endpoint.Scheme != "http" || !isLoopback(endpoint.Hostname()) || endpoint.Port() == "" || endpoint.User != nil || endpoint.Path != "" || endpoint.RawQuery != "" || endpoint.Fragment != "" {
			http.Error(w, "Node endpoint must be loopback HTTP", 400)
			return
		}
		next, err := loadState(candidate.ManifestPath, buildRoot, candidate.NodeEndpoint, candidate.NodeToken)
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		if next.manifest.GenerationID != candidate.GenerationID || next.manifest.NodeArtifactID != candidate.NodeArtifactID {
			http.Error(w, "candidate manifest identity mismatch", 409)
			return
		}
		next.nodeInstanceID = candidate.NodeInstanceID
		if err = checkNode(next); err != nil {
			http.Error(w, "Node readiness mismatch", 502)
			return
		}
		bridgeSelectionMu.Lock()
		state.Store(next)
		bridgeSelectionMu.Unlock()
		w.Header().Set("content-type", "application/json")
		response := map[string]any{"ok": true, "generationId": next.manifest.GenerationID, "gatewayArtifactId": gatewayArtifactID, "nodeArtifactId": next.manifest.NodeArtifactID, "goRegistryId": goRegistryID}
		if next.nodeInstanceID != "" {
			response["nodeInstanceId"] = next.nodeInstanceID
		}
		_ = json.NewEncoder(w).Encode(response)
	})
}

func secureEqual(left, right string) bool {
	if len(left) != len(right) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(left), []byte(right)) == 1
}

func checkNode(state *runtimeState) error {
	if (state.nodeInstanceID != "" && !validNodeInstance(state.nodeInstanceID)) || (bridgeNeedsInstance && state.nodeInstanceID == "") || state.nodeInstanceID != "" && !bridgeInstanceReady(state.nodeInstanceID) {
		return errors.New("Node Bridge instance not ready")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, state.nodeEndpoint+nodeReadyPath, nil)
	if err != nil {
		return err
	}
	request.Header.Set("x-polyroute-node-token", state.nodeToken)
	request.Header.Set("x-polyroute-node-probe", "1")
	client := http.Client{Timeout: 2 * time.Second}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return errors.New("Node readiness endpoint rejected the token")
	}
	var value struct {
		NodeInstanceID string `json:"nodeInstanceId"`
		GenerationID   string `json:"generationId"`
		NodeArtifactID string `json:"nodeArtifactId"`
	}
	if err = json.NewDecoder(response.Body).Decode(&value); err != nil {
		return err
	}
	if value.GenerationID != state.manifest.GenerationID || value.NodeArtifactID != state.manifest.NodeArtifactID || state.nodeInstanceID != "" && value.NodeInstanceID != state.nodeInstanceID {
		return errors.New("Node readiness identity mismatch")
	}
	return nil
}
