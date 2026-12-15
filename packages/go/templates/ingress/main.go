package main

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const nodeReadyPath = "/__polyroute/ready"
const targetReadyPath = "/__polyroute/runtime/ready"

var tokenPattern = regexp.MustCompile("^[A-Za-z0-9_-]+$")

type identity struct {
	GenerationID      string `json:"generationId"`
	GatewayArtifactID string `json:"gatewayArtifactId"`
	NodeArtifactID    string `json:"nodeArtifactId"`
	GoRegistryID      string `json:"goRegistryId"`
}
type target struct {
	identity
	Endpoint string `json:"endpoint"`
	Token    string `json:"token"`
}

func secureEqual(a, b string) bool {
	return len(a) == len(b) && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
func isLoopback(host string) bool {
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}
func fatal(err error) { fmt.Fprintln(os.Stderr, err); os.Exit(1) }
func decodeTarget(reader io.Reader) (*target, error) {
	var value target
	decoder := json.NewDecoder(reader)
	decoder.DisallowUnknownFields()
	if decoder.Decode(&value) != nil || decoder.Decode(new(any)) != io.EOF {
		return nil, errors.New("invalid ingress target")
	}
	parsed, err := url.Parse(value.Endpoint)
	if err != nil {
		return nil, errors.New("invalid ingress origin")
	}
	port, portErr := strconv.Atoi(parsed.Port())
	if parsed.Scheme != "http" || !isLoopback(parsed.Hostname()) || portErr != nil || port < 1 || port > 65535 || parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" || !tokenPattern.MatchString(value.Token) || value.GenerationID == "" || value.GatewayArtifactID == "" || value.NodeArtifactID == "" || value.GoRegistryID == "" {
		return nil, errors.New("invalid loopback target or identity")
	}
	return &value, nil
}
func checkTarget(value *target) error {
	request, err := http.NewRequest(http.MethodGet, value.Endpoint+targetReadyPath, nil)
	if err != nil {
		return err
	}
	request.Header.Set("x-polyroute-ingress-token", value.Token)
	client := http.Client{Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(request)
	if err != nil {
		return errors.New("ingress target readiness failed")
	}
	defer response.Body.Close()
	var actual identity
	data, err := io.ReadAll(io.LimitReader(response.Body, 8193))
	if err != nil || len(data) > 8192 {
		return errors.New("invalid ingress readiness body")
	}
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	if response.StatusCode != 200 || decoder.Decode(&actual) != nil || decoder.Decode(new(any)) != io.EOF || actual != value.identity {
		return errors.New("ingress target identity mismatch")
	}
	return nil
}
func stripPrivate(headers http.Header) {
	for name := range headers {
		if strings.HasPrefix(strings.ToLower(name), "x-polyroute-") {
			headers.Del(name)
		}
	}
}
func stripForwarding(headers http.Header) {
	for name := range headers {
		lower := strings.ToLower(name)
		if lower == "forwarded" || strings.HasPrefix(lower, "x-forwarded-") {
			headers.Del(name)
		}
	}
}
func parseTrustedProxies(raw string) ([]netip.Prefix, error) {
	if raw == "" {
		raw = "[]"
	}
	var entries []string
	if json.Unmarshal([]byte(raw), &entries) != nil || entries == nil {
		return nil, errors.New("invalid trusted proxy list")
	}
	result := make([]netip.Prefix, 0, len(entries))
	for _, entry := range entries {
		prefix, err := netip.ParsePrefix(entry)
		if !strings.Contains(entry, "/") {
			address, e := netip.ParseAddr(entry)
			if e != nil || address.Zone() != "" {
				return nil, errors.New("invalid trusted proxy address")
			}
			prefix, err = netip.PrefixFrom(address, address.BitLen()), nil
		}
		if err != nil || prefix != prefix.Masked() {
			return nil, errors.New("invalid trusted proxy network")
		}
		result = append(result, prefix)
	}
	return result, nil
}
func proxySource(r *http.Request, trusted []netip.Prefix) (string, string, error) {
	peer, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil || peer.Addr().Zone() != "" {
		return "", "", errors.New("invalid peer address")
	}
	allowed := false
	for _, prefix := range trusted {
		address := peer.Addr()
		if prefix.Contains(address) || prefix.Contains(address.Unmap()) || prefix.Contains(netip.AddrFrom16(address.As16())) {
			allowed = true
			break
		}
	}
	if !allowed {
		return r.RemoteAddr, "http", nil
	}
	clients, schemes := r.Header.Values("X-Forwarded-For"), r.Header.Values("X-Forwarded-Proto")
	if len(clients) != 1 || len(schemes) != 1 || schemes[0] != "http" && schemes[0] != "https" {
		return "", "", errors.New("invalid proxy metadata")
	}
	client, err := netip.ParseAddr(clients[0])
	if err != nil || client.Zone() != "" {
		return "", "", errors.New("invalid proxy client")
	}
	return netip.AddrPortFrom(client.Unmap(), 0).String(), schemes[0], nil
}
func main() {
	address := flag.String("public-addr", "127.0.0.1:3000", "public address")
	flag.Parse()
	trusted, err := parseTrustedProxies(os.Getenv("POLYROUTE_TRUSTED_PROXIES"))
	os.Unsetenv("POLYROUTE_TRUSTED_PROXIES")
	if err != nil {
		fatal(err)
	}
	token := os.Getenv("POLYROUTE_INGRESS_CONTROL_TOKEN")
	raw := os.Getenv("POLYROUTE_INGRESS_TARGET")
	os.Unsetenv("POLYROUTE_INGRESS_CONTROL_TOKEN")
	os.Unsetenv("POLYROUTE_INGRESS_TARGET")
	if !tokenPattern.MatchString(token) {
		fatal(errors.New("invalid ingress control credential"))
	}
	initial, err := decodeTarget(strings.NewReader(raw))
	if err != nil {
		fatal(err)
	}
	if secureEqual(initial.Token, token) {
		fatal(errors.New("distinct ingress credentials required"))
	}
	if err = checkTarget(initial); err != nil {
		fatal(err)
	}
	public, err := net.Listen("tcp", *address)
	if err != nil {
		fatal(err)
	}
	control, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		public.Close()
		fatal(err)
	}
	defer control.Close()
	var current atomic.Pointer[target]
	current.Store(initial)
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConns = 1024
	transport.MaxIdleConnsPerHost = 512
	transport.DisableCompression = true
	defer transport.CloseIdleConnections()
	lifecycle := newGatewayLifecycle()
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/__polyroute" || strings.HasPrefix(r.URL.Path, "/__polyroute/") {
			http.Error(w, "reserved path", 400)
			return
		}
		selected := current.Load()
		remote, scheme, err := proxySource(r, trusted)
		if err != nil {
			http.Error(w, "invalid proxy metadata", 400)
			return
		}
		stripPrivate(r.Header)
		stripForwarding(r.Header)
		destination, _ := url.Parse(selected.Endpoint)
		proxy := httputil.ReverseProxy{Transport: transport, FlushInterval: -1,
			Rewrite: func(p *httputil.ProxyRequest) {
				p.Out.URL.Scheme = destination.Scheme
				p.Out.URL.Host = destination.Host
				p.Out.Host = p.In.Host
				stripPrivate(p.Out.Header)
				p.Out.Header.Set("x-polyroute-ingress-token", selected.Token)
				p.Out.Header.Set("x-polyroute-ingress-remote", remote)
				p.Out.Header.Set("x-polyroute-ingress-proto", scheme)
			},
			ModifyResponse: func(response *http.Response) error { stripPrivate(response.Header); return nil },
			ErrorHandler:   func(w http.ResponseWriter, _ *http.Request, _ error) { http.Error(w, "application unavailable", 502) },
		}
		proxy.ServeHTTP(w, r)
	})
	server, err := lifecycle.publicServer(handler)
	if err != nil {
		fatal(err)
	}
	var switching sync.Mutex
	startup := func() any {
		selected := current.Load()
		return struct {
			identity
			PublicAddress  string `json:"publicAddress"`
			ControlAddress string `json:"controlAddress"`
		}{selected.identity, public.Addr().String(), control.Addr().String()}
	}
	status := func(w http.ResponseWriter) {
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(startup())
	}
	controls := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil || !isLoopback(peer) || !secureEqual(r.Header.Get("x-polyroute-control-token"), token) {
			http.Error(w, "unauthorized", 401)
			return
		}
		if r.URL.Path == nodeReadyPath && r.Method == http.MethodGet {
			if checkTarget(current.Load()) != nil {
				http.Error(w, "not ready", 503)
				return
			}
			status(w)
			return
		}
		if r.URL.Path != "/__polyroute/control/reload" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		switching.Lock()
		defer switching.Unlock()
		value, err := decodeTarget(http.MaxBytesReader(w, r.Body, 8192))
		defer r.Body.Close()
		if err != nil || value == nil || secureEqual(value.Token, token) {
			http.Error(w, "invalid ingress target", 400)
			return
		}
		if checkTarget(value) != nil {
			http.Error(w, "target readiness mismatch", 502)
			return
		}
		current.Store(value)
		status(w)
	})
	controlServer := http.Server{Handler: lifecycle.controlHandler(controls, token), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 5 * time.Second, MaxHeaderBytes: 1 << 20}
	go func() { _ = controlServer.Serve(control) }()
	_ = json.NewEncoder(os.Stdout).Encode(startup())
	if err = lifecycle.serve(server, public); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fatal(err)
	}
	if lifecycle.draining.Load() {
		<-lifecycle.done
	}
}
