package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const gatewayArtifactID = "@@GATEWAY_ARTIFACT_ID@@"
const goRegistryID = "@@GO_REGISTRY_ID@@"

var tokenPattern = regexp.MustCompile("^[A-Za-z0-9_-]+$")

type compiledRoute struct{ id, method, path, catchAllParam string }

type route struct {
	ID            string                     `json:"id"`
	Path          string                     `json:"path"`
	Method        string                     `json:"method"`
	Source        string                     `json:"source"`
	Language      string                     `json:"language"`
	Runtime       string                     `json:"runtime"`
	HandlerKey    string                     `json:"handlerKey,omitempty"`
	Entry         string                     `json:"entry,omitempty"`
	ExportName    string                     `json:"exportName,omitempty"`
	PluginName    string                     `json:"pluginName,omitempty"`
	CatchAllParam string                     `json:"catchAllParam,omitempty"`
	Constraints   map[string]json.RawMessage `json:"constraints,omitempty"`
}
type manifest struct {
	ManifestVersion   int     `json:"manifestVersion"`
	GenerationID      string  `json:"generationId"`
	GatewayArtifactID string  `json:"gatewayArtifactId"`
	NodeArtifactID    string  `json:"nodeArtifactId"`
	GoRegistryID      string  `json:"goRegistryId"`
	Routes            []route `json:"routes"`
}
type runtimeState struct {
	manifest     manifest
	hasNode      bool
	routes       []route
	headPatterns map[string]bool
	nodeEndpoint string
	nodeToken    string
	nodeInstanceID string
}
type matchedRoute struct {
	route  route
	params map[string]string
}
type startup struct {
    ControlProtocol int `json:"controlProtocol,omitempty"`
	NodeInstanceID string `json:"nodeInstanceId,omitempty"`
	Bridge            *bridgeInfo `json:"bridge,omitempty"`
	PublicAddress     string      `json:"publicAddress"`
	ControlAddress    string      `json:"controlAddress"`
	GenerationID      string      `json:"generationId"`
	GatewayArtifactID string      `json:"gatewayArtifactId"`
	NodeArtifactID    string      `json:"nodeArtifactId"`
	GoRegistryID      string      `json:"goRegistryId"`
}

func (s startup) MarshalJSON() ([]byte, error) {
    type plain startup
    s.ControlProtocol = 3
    return json.Marshal(plain(s))
}

func main() {
	manifestPath := flag.String("manifest", "", "runtime manifest")
	buildRoot := flag.String("build-root", "", "immutable build root")
	publicAddr := flag.String("public-addr", "127.0.0.1:3000", "public listener address")
	controlAddr := flag.String("control-addr", "127.0.0.1:0", "loopback control listener address")
	controlToken := flag.String("control-token", "", "private control token")
	nodeEndpoint := flag.String("node-endpoint", "http://127.0.0.1:1", "private Node origin")
	nodeToken := flag.String("node-token", "", "private Node token")
	nodeInstanceID := flag.String("node-instance-id", "", "Node Runtime process identity")
	check := flag.Bool("check", false, "validate the manifest and exit")
	bootstrap := flag.Bool("bootstrap", false, "start private listeners before public activation")
	flag.Parse()
    if *nodeInstanceID==""{*nodeInstanceID=os.Getenv("POLYROUTE_NODE_INSTANCE_ID")};_ = os.Unsetenv("POLYROUTE_NODE_INSTANCE_ID")
	ingressToken = os.Getenv("POLYROUTE_INGRESS_TOKEN")
	os.Unsetenv("POLYROUTE_INGRESS_TOKEN")
	if ingressToken != "" && (!tokenPattern.MatchString(ingressToken) || ingressToken == *controlToken || ingressToken == *nodeToken) {
		fatal(errors.New("distinct ingress credential required"))
	}
	if err := bindRegisteredRoutes(); err != nil {
		fatal(err)
	}
	state, err := loadState(*manifestPath, *buildRoot, *nodeEndpoint, *nodeToken)
	if state!=nil{state.nodeInstanceID=*nodeInstanceID}
	if err != nil {
		fatal(err)
	}
	if hasNodeRoutes(state.manifest) && !*check && !*bootstrap && checkNode(state) != nil {
		fatal(errors.New("Node readiness does not match the active manifest"))
	}
	if *check {
		output, _ := json.Marshal(startup{GenerationID: state.manifest.GenerationID, GatewayArtifactID: gatewayArtifactID, NodeArtifactID: state.manifest.NodeArtifactID, GoRegistryID: goRegistryID})
		fmt.Println(string(output))
		return
	}
	if !tokenPattern.MatchString(*controlToken) || !tokenPattern.MatchString(*nodeToken) || *controlToken == *nodeToken {
		fatal(errors.New("distinct URL-safe control and node tokens are required"))
	}
	controlHost, _, err := net.SplitHostPort(*controlAddr)
	if err != nil || !isLoopback(controlHost) {
		fatal(errors.New("control listener must be loopback-only"))
	}
	if *bootstrap {
		serveGatewayBootstrap(state, *buildRoot, *controlAddr, *controlToken, *nodeToken)
		return
	}
	controlListener, err := net.Listen("tcp", *controlAddr)
	if err != nil {
		fatal(err)
	}
	bridge, err := startBridge(*controlToken, *nodeToken)
	if err != nil {
		fatal(err)
	}
	defer closeBridge()
	publicListener, err := net.Listen("tcp", *publicAddr)
	if err != nil {
		_ = controlListener.Close()
		fatal(err)
	}
	var current atomic.Pointer[runtimeState]
	current.Store(state)
	lifecycle := newGatewayLifecycle()
	server, err := lifecycle.publicServer(runtimeIngress(publicGateway(&current), &current))
	if err != nil {
		fatal(err)
	}
	controlServer := &http.Server{Handler: lifecycle.controlHandler(controlGateway(&current, *controlToken, *buildRoot), *controlToken), ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 1 << 20}
	go func() { _ = controlServer.Serve(controlListener) }()
	line, _ := json.Marshal(startup{Bridge: bridge, PublicAddress: publicListener.Addr().String(), ControlAddress: controlListener.Addr().String(), GenerationID: state.manifest.GenerationID, GatewayArtifactID: gatewayArtifactID, NodeArtifactID: state.manifest.NodeArtifactID, GoRegistryID: goRegistryID})
	fmt.Println(string(line))
	if err := lifecycle.serve(server, publicListener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fatal(err)
	}
	if lifecycle.draining.Load() {
		<-lifecycle.done
	}
}

func fatal(err error) { closeBridge(); fmt.Fprintln(os.Stderr, err); os.Exit(1) }
func loadState(manifestPath, buildRoot, endpoint, token string) (*runtimeState, error) {
	if !filepath.IsAbs(buildRoot) || manifestPath == "" {
		return nil, errors.New("manifest and absolute build root are required")
	}
	root, err := filepath.EvalSymlinks(buildRoot)
	if err != nil {
		return nil, err
	}
	path := manifestPath
	if !filepath.IsAbs(path) {
		path = filepath.Join(root, filepath.FromSlash(path))
	}
	path, err = filepath.EvalSymlinks(path)
	if err != nil {
		return nil, err
	}
	if !inside(root, path) {
		return nil, errors.New("manifest escapes immutable build root")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var value manifest
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&value); err != nil {
		return nil, err
	}
	if decoder.Decode(new(any)) != io.EOF {
		return nil, errors.New("manifest contains trailing JSON data")
	}
	if value.ManifestVersion != 1 || strings.TrimSpace(value.GenerationID) == "" || strings.TrimSpace(value.NodeArtifactID) == "" || value.GatewayArtifactID != gatewayArtifactID || value.GoRegistryID != goRegistryID || value.Routes == nil {
		return nil, errors.New("manifest identity does not match compiled Gateway")
	}
	if err = validateRoutes(value.Routes); err != nil {
		return nil, err
	}
	registered := 0
	for _, r := range value.Routes {
		if r.Runtime == "go" {
			if compiled, ok := compiledRoutes[r.HandlerKey]; !ok || compiled != (compiledRoute{r.ID, r.Method, r.Path, r.CatchAllParam}) {
				return nil, fmt.Errorf("Go route does not match compiled handlerKey %q", r.HandlerKey)
			}
			registered++
		}
	}
	if registered != len(compiledRoutes) {
		return nil, errors.New("manifest is missing a compiled Go route")
	}
	if endpoint != "" {
		parsed, e := url.Parse(endpoint)
		if e != nil || parsed.Scheme != "http" || !isLoopback(parsed.Hostname()) || parsed.Port() == "" || parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
			return nil, errors.New("Node endpoint must be a loopback HTTP origin")
		}
	}
	routes := make([]route, 0, registered)
	for _, item := range value.Routes {
		if item.Runtime == "go" {
			routes = append(routes, item)
		}
	}
	sort.SliceStable(routes, func(i, j int) bool { return routePrecedes(routes[i].Path, routes[j].Path) })
	headPatterns := make(map[string]bool)
	for _, item := range routes {
		if item.Method == http.MethodHead {
			headPatterns[structuralPath(item.Path)] = true
		}
	}
	return &runtimeState{manifest: value, hasNode: hasNodeRoutes(value), routes: routes, headPatterns: headPatterns, nodeEndpoint: strings.TrimRight(endpoint, "/"), nodeToken: token}, nil
}
func inside(root, path string) bool {
	relative, err := filepath.Rel(root, path)
	return err == nil && relative != "." && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) && !filepath.IsAbs(relative)
}
func isLoopback(host string) bool {
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}
func hasNodeRoutes(m manifest) bool {
	for _, r := range m.Routes {
		if r.Runtime == "node" {
			return true
		}
	}
	return false
}

func validateRoutes(routes []route) error {
	ids := map[string]route{}
	structures := map[[2]string]bool{}
	methods := map[string]bool{"GET": true, "POST": true, "PUT": true, "PATCH": true, "DELETE": true, "HEAD": true, "OPTIONS": true}
	for _, r := range routes {
		nativeStar := r.Path == "*" && r.Runtime == "node" && r.Language == "plugin" && r.Method == "OPTIONS"
		nativePlugin := r.Runtime == "node" && r.Language == "plugin"
		validMethod := methods[r.Method] || nativePlugin && r.Method != "CONNECT" && nativeMethodPattern.MatchString(r.Method)
		if !utf8.ValidString(r.ID) || r.ID == "" || !validRelativePath(r.Source, false) || (!strings.HasPrefix(r.Path, "/") && !nativeStar) || strings.HasPrefix(r.Path, "//") || !validMethod {
			return errors.New("invalid route identity, path, source, or method")
		}
		if prior, ok := ids[r.ID]; ok && (prior.Source != r.Source || prior.Path != r.Path || prior.Language != r.Language) {
			return fmt.Errorf("conflicting route identity %q", r.ID)
		}
		ids[r.ID] = r
		if r.Runtime == "go" {
			if r.Language != "go" || !validHandlerKey.MatchString(r.HandlerKey) || r.Entry != "" || r.ExportName != "" || r.PluginName != "" {
				return errors.New("invalid Go route shape")
			}
			wildcard := strings.HasSuffix(r.Path, "/*")
			if wildcard != (r.CatchAllParam != "") || (r.CatchAllParam != "" && !validParam(r.CatchAllParam)) {
				return errors.New("invalid Go catch-all parameter")
			}
		} else if r.Runtime == "node" {
			validPlugin := r.Language == "plugin" && strings.TrimSpace(r.PluginName) != "" && r.Entry == "" && r.ExportName == ""
			validSource := (r.Language == "typescript" || r.Language == "rescript") && r.PluginName == "" && validRelativePath(r.Entry, true) && nodeEntryPattern.MatchString(r.Entry) && r.ExportName != ""
			if r.HandlerKey != "" || r.CatchAllParam != "" || (!validPlugin && !validSource) {
				return errors.New("invalid Node route shape")
			}
		} else {
			return errors.New("unsupported route runtime")
		}
		if len(r.Constraints) > 0 && !nativePlugin {
			return errors.New("constraints require a Node plugin route")
		}
		if nativePlugin {
			if err := validateNodePluginRoute(r); err != nil {
				return err
			}
			// Node patterns and conditions are frozen by Core and executed only by
			// Fastify. Never reinterpret its regex/optional syntax as Go routing.
			constraintKey, _ := json.Marshal(r.Constraints)
			structure := [2]string{r.Path + string(constraintKey), r.Method}
			if structures[structure] {
				return errors.New("duplicate route method and path")
			}
			structures[structure] = true
			continue
		}
		parts := strings.Split(strings.TrimPrefix(r.Path, "/"), "/")
		if r.Path == "/" {
			parts = []string{}
		}
		normalized := make([]string, len(parts))
		params := make(map[string]bool)
		for i, part := range parts {
			if part == "*" && (r.Runtime == "node" || r.CatchAllParam != "") && i == len(parts)-1 {
				normalized[i] = "*"
			} else if strings.HasPrefix(part, ":") {
				name := strings.TrimPrefix(part, ":")
				if !validParam(name) || params[name] {
					return errors.New("invalid route parameter")
				}
				params[name] = true
				normalized[i] = ":"
			} else {
				trailing := part == "" && i == len(parts)-1 && strings.HasSuffix(r.Path, "/")
				lower := strings.ToLower(part)
				if (part == "" && !trailing) || part == "." || part == ".." || invalidStaticSegment.MatchString(part) || strings.Contains(lower, "%2f") || strings.Contains(lower, "%5c") {
					return errors.New("invalid route segment")
				}
				normalized[i] = part
			}
		}
		if r.CatchAllParam != "" && params[r.CatchAllParam] {
			return errors.New("duplicate catch-all parameter")
		}
		structure := [2]string{strings.Join(normalized, "/"), r.Method}
		if structures[structure] {
			return errors.New("duplicate route method and path")
		}
		structures[structure] = true
	}
	return nil
}

func validateNodePluginRoute(r route) error {
	if len(r.Path) > 8192 || strings.ContainsAny(r.Path, "\x00\r\n#") || !utf8.ValidString(r.Path) {
		return errors.New("invalid Node plugin path")
	}
	lower := strings.ToLower(r.Path)
	if strings.Contains(lower, "%2f") || strings.Contains(lower, "%5c") {
		return errors.New("invalid Node plugin path")
	}
	for _, segment := range strings.Split(r.Path, "/") {
		if strings.ContainsAny(segment, ":*") {
			break
		}
		if segment == "." || segment == ".." {
			return errors.New("invalid Node plugin path")
		}
	}
	for name, raw := range r.Constraints {
		switch name {
		case "version":
			var version string
			if json.Unmarshal(raw, &version) != nil || version == "" {
				return errors.New("invalid Node version constraint")
			}
		case "host":
			var host string
			if json.Unmarshal(raw, &host) == nil && host != "" {
				continue
			}
			var regex map[string]string
			if json.Unmarshal(raw, &regex) != nil || len(regex) != 2 {
				return errors.New("invalid Node host constraint")
			}
			if _, ok := regex["source"]; !ok {
				return errors.New("invalid Node host constraint")
			}
			if flags, ok := regex["flags"]; !ok || strings.ContainsAny(flags, "gy") {
				return errors.New("invalid Node host constraint")
			}
		default:
			return errors.New("unsupported Node route constraint")
		}
	}
	return nil
}

var invalidStaticSegment = regexp.MustCompile("[\\[\\]*:?#\\\\\\x00-\\x1f\\x7f]")
var nodeEntryPattern = regexp.MustCompile(".+\\.(?:js|mjs|cjs)$")
var nativeMethodPattern = regexp.MustCompile("^[A-Z][A-Z0-9_-]{0,31}$")
var validHandlerKey = regexp.MustCompile("^[A-Za-z_][A-Za-z0-9_-]*$")

func validRelativePath(path string, portable bool) bool {
	if strings.TrimSpace(path) == "" || filepath.IsAbs(path) || strings.ContainsAny(path, "\\\x00") {
		return false
	}
	if len(path) >= 2 && path[1] == ':' && ((path[0] >= 'a' && path[0] <= 'z') || (path[0] >= 'A' && path[0] <= 'Z')) {
		return false
	}
	for _, part := range strings.Split(path, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
		if portable && (strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") || strings.ContainsRune(part, ':') || strings.ContainsFunc(part, func(r rune) bool { return r < 32 || r == 127 })) {
			return false
		}
	}
	return true
}
func validParam(value string) bool {
	if value == "" || !(value[0] >= 'A' && value[0] <= 'Z' || value[0] >= 'a' && value[0] <= 'z' || value[0] == '_') {
		return false
	}
	for _, r := range value[1:] {
		if !(r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_') {
			return false
		}
	}
	return true
}

func dispatchGateway(current *runtimeState) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/livez" {
			w.WriteHeader(http.StatusOK)
			return
		}
		if r.URL.Path == "/readyz" {
			if current == nil || current.hasNode && checkNode(current) != nil {
				http.Error(w, "not ready", 503)
				return
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		if r.URL.Path == nodeReadyPath {
			http.NotFound(w, r)
			return
		}
		if current == nil {
			http.Error(w, "not ready", http.StatusServiceUnavailable)
			return
		}
		segments, valid := decodePath(r.URL.EscapedPath())
		if !valid {
			http.Error(w, http.StatusText(http.StatusBadRequest), http.StatusBadRequest)
			return
		}
		selected, goAllowed := selectGoRoute(current, r.Method, segments)
		if selected.route.ID == "" && !current.hasNode {
			if len(goAllowed) > 0 {
				if r.Method == http.MethodOptions {
					writeAutomaticOptions(w, goAllowed)
					return
				}
				w.Header().Set("Allow", formatAllowedMethods(goAllowed))
				http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
			} else {
				http.NotFound(w, r)
			}
			return
		}
		for name := range r.Header {
			if strings.HasPrefix(strings.ToLower(name), "x-polyroute-") {
				r.Header.Del(name)
			}
		}
		if r.ContentLength > maxRequestBody {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		if r.Body != http.NoBody {
			r.Body = http.MaxBytesReader(w, r.Body, maxRequestBody)
		}
		ctx, cancel := gatewayRequestContext(r)
		defer cancel()
		r = r.WithContext(ctx)
		if selected.route.ID != "" {
			handler := handlerRegistry[selected.route.HandlerKey]
			for key, value := range selected.params {
				r.SetPathValue(key, value)
			}
			if r.Method == http.MethodHead && selected.route.Method == http.MethodGet {
				next := handler
				handler = func(out http.ResponseWriter, request *http.Request) { next(headWriter{out}, request) }
			}
			handler.ServeHTTP(w, r)
			return
		}
		proxyNode(w, r, current, goAllowed)
	})
}

const maxRequestBody = @@MAX_REQUEST_BODY_BYTES@@
const requestTimeout = @@REQUEST_TIMEOUT_MS@@ * time.Millisecond
const nodeMissHeader = "x-polyroute-node-miss"
const nodeMissChallengeHeader = "x-polyroute-node-miss-challenge"

type headWriter struct{ http.ResponseWriter }

func (w headWriter) Write(p []byte) (int, error) { return len(p), nil }

func selectGoRoute(state *runtimeState, method string, segments []string) (matchedRoute, map[string]bool) {
	allowed := map[string]bool{}
	for _, candidate := range state.routes {
		params, matched := matchPath(candidate.Path, segments)
		if !matched {
			continue
		}
		if candidate.CatchAllParam != "" {
			params[candidate.CatchAllParam] = params["*"]
			delete(params, "*")
		}
		headAlias := method == http.MethodHead && candidate.Method == http.MethodGet && !state.headPatterns[structuralPath(candidate.Path)]
		if candidate.Method == method || headAlias {
			return matchedRoute{candidate, params}, nil
		}
		allowed[candidate.Method] = true
	}
	if allowed[http.MethodGet] {
		allowed[http.MethodHead] = true
	}
	return matchedRoute{}, allowed
}

func formatAllowedMethods(allowed map[string]bool) string {
	methods := make([]string, 0, len(allowed))
	for method := range allowed {
		methods = append(methods, method)
	}
	sort.Strings(methods)
	return strings.Join(methods, ", ")
}

func writeAutomaticOptions(w http.ResponseWriter, allowed map[string]bool) {
	allowed[http.MethodOptions] = true
	w.Header().Set("Allow", formatAllowedMethods(allowed))
	w.WriteHeader(http.StatusNoContent)
}
func routePrecedes(first, second string) bool {
	a := routeSegments(first)
	b := routeSegments(second)
	length := len(a)
	if len(b) < length {
		length = len(b)
	}
	for index := 0; index < length; index++ {
		leftRank := routeSegmentRank(a[index])
		rightRank := routeSegmentRank(b[index])
		if leftRank != rightRank {
			return leftRank < rightRank
		}
		if leftRank == 0 && a[index] != b[index] {
			return a[index] < b[index]
		}
	}
	if len(a) != len(b) {
		return len(a) > len(b)
	}
	leftTrailing := strings.HasSuffix(first, "/") && first != "/"
	rightTrailing := strings.HasSuffix(second, "/") && second != "/"
	return !leftTrailing && rightTrailing
}

func routeSegmentRank(segment string) int {
	if segment == "*" {
		return 2
	}
	if strings.HasPrefix(segment, ":") {
		return 1
	}
	return 0
}

func routeSegments(path string) []string {
	if path == "/" {
		return nil
	}
	segments := strings.Split(strings.TrimPrefix(path, "/"), "/")
	if strings.HasSuffix(path, "/") {
		segments = segments[:len(segments)-1]
	}
	return segments
}
func structuralPath(path string) string {
	parts := strings.Split(path, "/")
	for i, part := range parts {
		if strings.HasPrefix(part, ":") {
			parts[i] = ":"
		}
	}
	return strings.Join(parts, "/")
}

func decodePath(raw string) ([]string, bool) {
	if raw == "" || raw[0] != '/' {
		return nil, false
	}
	parts := strings.Split(strings.TrimPrefix(raw, "/"), "/")
	if len(parts) == 1 && parts[0] == "" {
		return []string{}, true
	}
	decoded := make([]string, len(parts))
	for i, part := range parts {
		value, err := url.PathUnescape(part)
		if err != nil || !utf8Valid(value) || strings.ContainsAny(value, "/\\") || value == "." || value == ".." {
			return nil, false
		}
		decoded[i] = value
	}
	return decoded, true
}
func utf8Valid(value string) bool { return utf8.ValidString(value) }
func matchPath(pattern string, segments []string) (map[string]string, bool) {
	want := strings.Split(strings.TrimPrefix(pattern, "/"), "/")
	if pattern == "/" {
		want = []string{}
	}
	wildcard := len(want) > 0 && want[len(want)-1] == "*"
	if (!wildcard && len(want) != len(segments)) || (wildcard && len(segments) < len(want)) {
		return nil, false
	}
	params := map[string]string{}
	for i, item := range want {
		if item == "*" {
			for _, segment := range segments[i:] {
				if segment == "" {
					return nil, false
				}
			}
			params["*"] = strings.Join(segments[i:], "/")
			return params, true
		}
		if strings.HasPrefix(item, ":") {
			if segments[i] == "" {
				return nil, false
			}
			params[strings.TrimPrefix(item, ":")] = segments[i]
		} else if item != segments[i] {
			return nil, false
		}
	}
	return params, true
}

func proxyNode(w http.ResponseWriter, r *http.Request, current *runtimeState, goAllowed map[string]bool) {
	endpoint, _ := url.Parse(current.nodeEndpoint)
	var challengeBytes [32]byte
	if _, err := rand.Read(challengeBytes[:]); err != nil {
		http.Error(w, "Node proxy unavailable", http.StatusServiceUnavailable)
		return
	}
	missChallenge := hex.EncodeToString(challengeBytes[:])
	proxy := httputil.ReverseProxy{
		Transport: nodeTransport,
		Rewrite: func(req *httputil.ProxyRequest) {
			req.SetURL(endpoint)
			// The loopback transport must not replace the public request origin.
			// ReverseProxy clears client-supplied forwarding headers before Rewrite.
			req.Out.Host = req.In.Host
			req.SetXForwarded()
   if scheme := trustedIngressProto(req.In); scheme != "" { req.Out.Header.Set("X-Forwarded-Proto", scheme) }
			req.Out.URL.RawQuery = req.In.URL.RawQuery
			stripPrivateHeaders(req.Out.Header)
			req.Out.Header.Set("x-polyroute-node-token", current.nodeToken)
			req.Out.Header.Set(nodeMissChallengeHeader, missChallenge)
			var requestID [16]byte
			_, _ = rand.Read(requestID[:])
			req.Out.Header.Set("x-polyroute-request-id", hex.EncodeToString(requestID[:]))
		},
		ModifyResponse: func(response *http.Response) error {
			routerMiss := response.Header.Get(nodeMissHeader) == missChallenge
			response.Header.Del(nodeMissHeader)
			if routerMiss && (response.StatusCode == http.StatusMethodNotAllowed || response.StatusCode == http.StatusNotFound) {
				for _, header := range response.Header.Values("Allow") {
					for _, method := range strings.Split(header, ",") {
						if trimmed := strings.TrimSpace(method); trimmed != "" {
							goAllowed[trimmed] = true
						}
					}
				}
				if r.Method == http.MethodOptions && len(goAllowed) > 0 {
					goAllowed[http.MethodOptions] = true
					response.Header.Set("Allow", formatAllowedMethods(goAllowed))
					_ = response.Body.Close()
					response.Body = http.NoBody
					response.ContentLength = 0
					response.Header.Del("Content-Length")
					response.Header.Del("Transfer-Encoding")
					response.TransferEncoding = nil
					response.StatusCode = http.StatusNoContent
					response.Status = "204 No Content"
				} else if len(goAllowed) > 0 && response.StatusCode == http.StatusNotFound {
					body := http.StatusText(http.StatusMethodNotAllowed) + "\n"
					_ = response.Body.Close()
					response.Body = io.NopCloser(strings.NewReader(body))
					response.ContentLength = int64(len(body))
					response.Header.Set("Content-Length", fmt.Sprint(len(body)))
					response.Header.Del("Transfer-Encoding")
					response.TransferEncoding = nil
					response.StatusCode = http.StatusMethodNotAllowed
					response.Status = "405 Method Not Allowed"
					response.Header.Set("Allow", formatAllowedMethods(goAllowed))
				} else if len(goAllowed) > 0 {
					response.Header.Set("Allow", formatAllowedMethods(goAllowed))
				}
			}
			for key := range response.Header {
				if strings.HasPrefix(strings.ToLower(key), "x-polyroute-") {
					response.Header.Del(key)
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			var limit *http.MaxBytesError
			if errors.As(err, &limit) {
				http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
				return
			}
			http.Error(w, "Node unavailable", http.StatusServiceUnavailable)
		},
	}
	proxy.ServeHTTP(w, r)
}

var nodeTransport = &http.Transport{
	DialContext:         (&net.Dialer{Timeout: 2 * time.Second}).DialContext,
	DisableCompression:  true,
	MaxIdleConns:        1024,
	MaxIdleConnsPerHost: 512,
	IdleConnTimeout:     30 * time.Second,
}
