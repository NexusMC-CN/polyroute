package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

type activationRequest struct {
	reloadRequest
	PublicAddress string `json:"publicAddress"`
}

// A candidate may serve private business calls while the last-good public
// listener remains in another process. Only authenticated activation binds it.
func serveGatewayBootstrap(initial *runtimeState, buildRoot, controlAddr, controlToken, nodeToken string) {
	listener, err := net.Listen("tcp", controlAddr)
	if err != nil {
		fatal(err)
	}
	defer listener.Close()
	bridge, err := startBridge(controlToken, nodeToken)
	if err != nil {
		fatal(err)
	}
	defer closeBridge()
	var current atomic.Pointer[runtimeState]
	current.Store(initial)
	control := controlGateway(&current, controlToken, buildRoot)
	lifecycle := newGatewayLifecycle()
	var activated atomic.Bool
	var activation sync.Mutex
	failed := make(chan error, 2)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/__polyroute/ready" && !activated.Load() {
			if r.Method != "GET" || !secureEqual(r.Header.Get("x-polyroute-control-token"), controlToken) {
				http.Error(w, "unauthorized", 401)
				return
			}
			http.Error(w, "public listener is not active", 503)
			return
		}
		if r.URL.Path != "/__polyroute/control/activate" {
			control.ServeHTTP(w, r)
			return
		}
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil || !isLoopback(peer) || r.Method != "POST" || !secureEqual(r.Header.Get("x-polyroute-control-token"), controlToken) {
			http.Error(w, "unauthorized", 401)
			return
		}
		activation.Lock()
		defer activation.Unlock()
		if activated.Load() {
			http.Error(w, "already activated", 409)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		defer r.Body.Close()
		decoder := json.NewDecoder(r.Body)
		decoder.DisallowUnknownFields()
		var request activationRequest
		if decoder.Decode(&request) != nil || decoder.Decode(new(any)) != io.EOF {
			http.Error(w, "invalid activation", 400)
			return
		}
		if request.GatewayArtifactID != gatewayArtifactID || request.GoRegistryID != goRegistryID {
			http.Error(w, "compiled identity mismatch", 409)
			return
		}
		if !tokenPattern.MatchString(request.NodeToken) || request.NodeToken == controlToken || request.NodeToken == bridgeCredential {
			http.Error(w, "distinct Node credential required", 400)
			return
		}
		next, err := loadState(request.ManifestPath, buildRoot, request.NodeEndpoint, request.NodeToken)
		if err != nil || next.manifest.GenerationID != request.GenerationID || next.manifest.NodeArtifactID != request.NodeArtifactID {
			http.Error(w, "invalid candidate identity or Manifest", 409)
			return
		}
		next.nodeInstanceID = request.NodeInstanceID
		if checkNode(next) != nil {
			http.Error(w, "Node readiness mismatch", 502)
			return
		}
		public, err := net.Listen("tcp", request.PublicAddress)
		if err != nil {
			http.Error(w, "cannot bind public listener", 503)
			return
		}
		current.Store(next)
		server, err := lifecycle.publicServer(runtimeIngress(publicGateway(&current), &current))
		if err != nil {
			_ = public.Close()
			http.Error(w, "Gateway is shutting down", http.StatusServiceUnavailable)
			return
		}
		activated.Store(true)
		go func() { failed <- lifecycle.serve(server, public) }()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(startup{NodeInstanceID: next.nodeInstanceID, Bridge: bridge, PublicAddress: public.Addr().String(), ControlAddress: listener.Addr().String(), GenerationID: next.manifest.GenerationID, GatewayArtifactID: gatewayArtifactID, NodeArtifactID: next.manifest.NodeArtifactID, GoRegistryID: goRegistryID})
	})
	server := &http.Server{Handler: lifecycle.controlHandler(handler, controlToken), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 5 * time.Second, MaxHeaderBytes: 1 << 20}
	go func() { failed <- server.Serve(listener) }()
	line, _ := json.Marshal(startup{Bridge: bridge, ControlAddress: listener.Addr().String(), GenerationID: initial.manifest.GenerationID, GatewayArtifactID: gatewayArtifactID, NodeArtifactID: initial.manifest.NodeArtifactID, GoRegistryID: goRegistryID})
	fmt.Println(string(line))
	select {
	case err := <-failed:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			fatal(err)
		}
		if lifecycle.draining.Load() {
			<-lifecycle.done
		}
	case <-lifecycle.done:
	}
}
