package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"regexp"
	"sync"
	"time"
)

const gatewayArtifactID = "fixture-gateway"
const maxConnections = 8
const handshakeTimeout = 2 * time.Second

var errInvalidEndpoint = errors.New("invalid local IPC endpoint")
var noncePattern = regexp.MustCompile(`^[a-f0-9]{32}$`)
var tokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,256}$`)

func randomID() string {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(value[:])
}

func handshake(conn net.Conn, token string) bool {
	_ = conn.SetDeadline(time.Now().Add(handshakeTimeout))
	hello, err := readFrame(conn)
	if err != nil || hello.Kind != 1 || hello.Mode != 0 || hello.RequestID != 0 || len(hello.Payload) != 0 || len(hello.Metadata) != 3 {
		return false
	}
	credential, tokenOK := hello.Metadata["token"].(string)
	artifact, artifactOK := hello.Metadata["gatewayArtifactId"].(string)
	nonce, nonceOK := hello.Metadata["clientNonce"].(string)
	if !tokenOK || !artifactOK || !nonceOK || !noncePattern.MatchString(nonce) || artifact != gatewayArtifactID || subtle.ConstantTimeCompare([]byte(token), []byte(credential)) != 1 {
		return false
	}
	wire, err := encodeFrame(Frame{Kind: 2, Metadata: map[string]any{"gatewayArtifactId": gatewayArtifactID, "clientNonce": nonce, "sessionId": randomID()}})
	if err != nil {
		return false
	}
	if _, err = conn.Write(wire); err != nil {
		return false
	}
	_ = conn.SetDeadline(time.Time{})
	return true
}

func run() error {
	path := flag.String("path", "", "optional local IPC endpoint")
	flag.Parse()
	token := os.Getenv("POLYROUTE_IPC_TOKEN")
	_ = os.Unsetenv("POLYROUTE_IPC_TOKEN")
	if !tokenPattern.MatchString(token) {
		return errors.New("private IPC token required")
	}
	listener, endpoint, cleanup, err := listenLocal(*path)
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	defer cleanup()
	defer listener.Close()
	var mutex sync.Mutex
	connections := make(map[net.Conn]bool)
	var workers sync.WaitGroup
	stopped := make(chan struct{})
	var stopOnce sync.Once
	stop := func() {
		stopOnce.Do(func() {
			close(stopped)
			_ = listener.Close()
			mutex.Lock()
			defer mutex.Unlock()
			for conn := range connections {
				_ = conn.Close()
			}
		})
	}
	defer stop()
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt)
	defer signal.Stop(signals)
	go func() {
		select {
		case <-signals:
			stop()
		case <-stopped:
		}
	}()
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); stop() }()
	if err := json.NewEncoder(os.Stdout).Encode(map[string]string{"path": endpoint, "gatewayArtifactId": gatewayArtifactID}); err != nil {
		return err
	}
	for {
		conn, err := listener.Accept()
		if err != nil {
			select {
			case <-stopped:
				workers.Wait()
				return nil
			default:
				return err
			}
		}
		mutex.Lock()
		select {
		case <-stopped:
			mutex.Unlock()
			_ = conn.Close()
			workers.Wait()
			return nil
		default:
		}
		if len(connections) >= maxConnections {
			mutex.Unlock()
			_ = conn.Close()
			continue
		}
		connections[conn] = true
		workers.Add(1)
		mutex.Unlock()
		go func() {
			defer workers.Done()
			defer func() { _ = conn.Close(); mutex.Lock(); delete(connections, conn); mutex.Unlock() }()
			if !handshake(conn, token) {
				return
			}
			// Task 3 replaces this established-session loop with bounded request dispatch.
			// Until then no business messages are accepted after authentication.
			_, _ = readFrame(conn)
		}()
	}
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
