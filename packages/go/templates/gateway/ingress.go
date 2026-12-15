package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"
)

var ingressToken string

type ingressProtoKey struct{}

func trustedIngressProto(r *http.Request) string {
	value, _ := r.Context().Value(ingressProtoKey{}).(string)
	return value
}

func runtimeIngress(next http.Handler, current *atomic.Pointer[runtimeState]) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		remote, scheme := r.RemoteAddr, "http"
		if r.TLS != nil {
			scheme = "https"
		}
		if ingressToken != "" {
			peer, _, err := net.SplitHostPort(r.RemoteAddr)
			if err != nil || !isLoopback(peer) || len(r.Header.Values("x-polyroute-ingress-token")) != 1 || !secureEqual(r.Header.Get("x-polyroute-ingress-token"), ingressToken) {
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
			remote = r.Header.Get("x-polyroute-ingress-remote")
			scheme = r.Header.Get("x-polyroute-ingress-proto")
			host, port, err := net.SplitHostPort(remote)
			number, e := strconv.Atoi(port)
			ip, ipErr := netip.ParseAddr(host)
			if err != nil || e != nil || ipErr != nil || ip.Zone() != "" || number < 0 || number > 65535 || len(r.Header.Values("x-polyroute-ingress-remote")) != 1 || len(r.Header.Values("x-polyroute-ingress-proto")) != 1 || scheme != "http" && scheme != "https" {
				http.Error(w, "invalid ingress source", 400)
				return
			}
		}
		r.RemoteAddr = remote
		for name := range r.Header {
			lower := strings.ToLower(name)
			if lower == "forwarded" || strings.HasPrefix(lower, "x-forwarded-") || strings.HasPrefix(lower, "x-polyroute-") {
				r.Header.Del(name)
			}
		}
		client, _, _ := net.SplitHostPort(remote)
		r.Header.Set("X-Forwarded-For", client)
		r.Header.Set("X-Forwarded-Proto", scheme)
		r = r.WithContext(context.WithValue(r.Context(), ingressProtoKey{}, scheme))
		next.ServeHTTP(w, r)
	})
}
