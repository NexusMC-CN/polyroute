package main

import (
	"net/http"
	// @@IMPORTS@@
)

var handlerRegistry = map[string]http.HandlerFunc{
	// @@HANDLERS@@
}

var compiledRoutes = map[string]compiledRoute{
	// @@ROUTES@@
}
