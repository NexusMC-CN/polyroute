package main

import (
	"encoding/json"
	"net"
	"net/http"
	"strconv"
	"sync/atomic"
)

var ingressToken string

func runtimeIngress(next http.Handler, current *atomic.Pointer[runtimeState]) http.Handler {
	if ingressToken == "" {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil || !isLoopback(peer) || !secureEqual(r.Header.Get("x-polyroute-ingress-token"), ingressToken) {
			http.Error(w, "unauthorized ingress", 401)
			return
		}
		if r.URL.Path == "/__polyroute/runtime/ready" {
			if r.Method != http.MethodGet {
				http.Error(w, "method not allowed", 405)
				return
			}
			state := current.Load()
			if state == nil || hasNodeRoutes(state.manifest) && checkNode(state) != nil {
				http.Error(w, "not ready", 503)
				return
			}
			w.Header().Set("content-type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"generationId": state.manifest.GenerationID, "gatewayArtifactId": gatewayArtifactID, "nodeArtifactId": state.manifest.NodeArtifactID, "goRegistryId": goRegistryID})
			return
		}
		remote := r.Header.Get("x-polyroute-ingress-remote")
		host, port, err := net.SplitHostPort(remote)
		number, e := strconv.Atoi(port)
		if err != nil || e != nil || net.ParseIP(host) == nil || number < 1 || number > 65535 {
			http.Error(w, "invalid ingress source", 400)
			return
		}
		r.RemoteAddr = remote
		r.Header.Del("x-polyroute-ingress-token")
		r.Header.Del("x-polyroute-ingress-remote")
		next.ServeHTTP(w, r)
	})
}
