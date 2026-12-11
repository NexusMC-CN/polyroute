package main

import (
	"fmt"
	"log"
	"net"
	"net/http"

	userroute "fixture.example/mapping-app/src/polyroute_generated/routes/route_0000000000000000"
)

func main() {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(listener.Addr())
	mux := http.NewServeMux()
	mux.HandleFunc("GET /users/{id}", userroute.GET)
	if err := http.Serve(listener, mux); err != nil {
		log.Fatal(err)
	}
}
