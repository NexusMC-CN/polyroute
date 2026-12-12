package main

import (
	"fmt"
	"net/http"
	"reflect"
	"sync"
)

type registrationMetadata struct {
	Source string `json:"source"`
	Method string `json:"method"`
	Path   string `json:"path"`
}
type registrationHandler struct {
	registrationMetadata
	handler http.Handler
}
type routeCollector struct {
	source string
	mu     sync.Mutex
	routes []registrationHandler
	err    error
}

// Handle collects synchronous registrations; Gateway remains the matcher.
func (r *routeCollector) Handle(method, path string, handler http.Handler) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != nil {
		return
	}
	if len(r.routes) >= 4096 {
		r.err = fmt.Errorf("Go route registration exceeds 4096 routes")
		return
	}
	valid := false
	for _, allowed := range []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"} {
		if method == allowed {
			valid = true
		}
	}
	if !valid || len(path) == 0 || path[0] != '/' {
		r.err = fmt.Errorf("invalid Go route method/path: %s %s", method, path)
		return
	}
	if handler == nil {
		r.err = fmt.Errorf("nil Go route handler: %s %s", method, path)
		return
	}
	v := reflect.ValueOf(handler)
	switch v.Kind() {
	case reflect.Ptr, reflect.Func, reflect.Map, reflect.Slice, reflect.Chan, reflect.Interface:
		if v.IsNil() {
			r.err = fmt.Errorf("nil Go route handler: %s %s", method, path)
			return
		}
	}
	r.routes = append(r.routes, registrationHandler{registrationMetadata{r.source, method, path}, handler})
}

func collectRegisteredRoutes() ([]registrationHandler, error) {
	result := []registrationHandler{}
	// @@REGISTRATIONS@@
	return result, nil
}

func registrationKey(route registrationMetadata) string {
	return route.Source + "\x00" + route.Method + "\x00" + route.Path
}

func bindRegisteredRoutes() error {
	routes, err := collectRegisteredRoutes()
	if err != nil {
		return err
	}
	if len(routes) != len(expectedRegistrations) {
		return fmt.Errorf("Go route registration catalog changed since build")
	}
	seen := map[string]bool{}
	for _, route := range routes {
		key := registrationKey(route.registrationMetadata)
		handlerKey, exists := expectedRegistrations[key]
		if !exists || seen[key] {
			return fmt.Errorf("Go route registration catalog changed: %s %s from %s", route.Method, route.Path, route.Source)
		}
		seen[key] = true
		handlerRegistry[handlerKey] = route.handler.ServeHTTP
	}
	return nil
}

var expectedRegistrations = map[string]string{
	// @@EXPECTED@@
}
