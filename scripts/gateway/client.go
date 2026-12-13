package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// Independent load generator: the Node benchmark process only runs Fastify.
func main() {
	target := flag.String("url", "", "public Gateway URL")
	token := flag.String("token", "", "fixture JWT")
	parallel := flag.Int("concurrency", 64, "concurrent closed-loop clients")
	duration := flag.Duration("duration", 3*time.Second, "measurement duration")
	warmup := flag.Duration("warmup", time.Second, "warmup duration before measurement handshake")
	flag.Parse()
	if *target == "" || *parallel < 1 || *parallel > 1024 || *duration <= 0 || *duration > time.Minute {
		fmt.Fprintln(os.Stderr, "invalid benchmark arguments")
		os.Exit(2)
	}
	var dials atomic.Int64
	dialer := &net.Dialer{Timeout: 2 * time.Second}
	transport := &http.Transport{
		MaxIdleConns: *parallel, MaxIdleConnsPerHost: *parallel, MaxConnsPerHost: *parallel,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			dials.Add(1)
			return dialer.DialContext(ctx, network, address)
		},
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
	var success, failures atomic.Int64
	var lock sync.Mutex
	failureKinds := make(map[string]int64)
	var transportErrors []string
	failure := func(kind string) {
		failures.Add(1)
		lock.Lock()
		failureKinds[kind]++
		lock.Unlock()
	}
	var latencies []int64
	var done sync.WaitGroup
	var ready sync.WaitGroup
	ready.Add(*parallel)
	startMeasurement := make(chan struct{})
	var start, deadline time.Time
	var warmupFailures atomic.Int64
	var warmupContentMismatches atomic.Int64
	warmupDeadline := time.Now().Add(*warmup + time.Duration(*parallel)*2*time.Millisecond)
	for index := 0; index < *parallel; index++ {
		done.Add(1)
		go func(index int) {
			defer done.Done()
			// Ramp initial connections identically in both variants. The timed
			// phase retains the same client transport instead of reconnecting.
			time.Sleep(time.Duration(index) * 2 * time.Millisecond)
			for time.Now().Before(warmupDeadline) {
				request, _ := http.NewRequest("GET", *target+"/profile", nil)
				request.Header.Set("Authorization", "Bearer "+*token)
				response, err := client.Do(request)
				if err != nil {
					warmupFailures.Add(1)
					continue
				}
				body, err := io.ReadAll(response.Body)
				response.Body.Close()
				if err != nil || response.StatusCode != 200 || string(body) != `{"id":"alice","role":"reader"}` {
					warmupFailures.Add(1)
					if err == nil && response.StatusCode == 200 && string(body) != `{"id":"alice","role":"reader"}` {
						warmupContentMismatches.Add(1)
					}
				}
			}
			ready.Done()
			<-startMeasurement
			var samples []int64
			for time.Now().Before(deadline) {
				began := time.Now()
				request, _ := http.NewRequest("GET", *target+"/profile", nil)
				request.Header.Set("Authorization", "Bearer "+*token)
				response, err := client.Do(request)
				if err != nil {
					lock.Lock()
					if len(transportErrors) < 3 {
						transportErrors = append(transportErrors, err.Error())
					}
					lock.Unlock()
					failure("transport")
					continue
				}
				body, err := io.ReadAll(response.Body)
				response.Body.Close()
				if err != nil {
					failure("body-read")
					continue
				}
				if response.StatusCode != 200 {
					failure(fmt.Sprint("http-", response.StatusCode))
					continue
				}
				if string(body) != `{"id":"alice","role":"reader"}` {
					failure("content-mismatch")
					continue
				}
				success.Add(1)
				samples = append(samples, time.Since(began).Nanoseconds())
			}
			lock.Lock()
			latencies = append(latencies, samples...)
			lock.Unlock()
		}(index)
	}
	ready.Wait()
	_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"phase": "ready", "warmupFailures": warmupFailures.Load(), "contentMismatches": warmupContentMismatches.Load()})
	if _, err := bufio.NewReader(os.Stdin).ReadString('\n'); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	start = time.Now()
	deadline = start.Add(*duration)
	close(startMeasurement)
	done.Wait()
	elapsed := time.Since(start).Seconds()
	sort.Slice(latencies, func(i, j int) bool { return latencies[i] < latencies[j] })
	quantile := func(fraction float64) float64 {
		if len(latencies) == 0 {
			return 0
		}
		position := int(float64(len(latencies)-1) * fraction)
		return float64(latencies[position]) / 1e6
	}
	_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
		"success": success.Load(), "failures": failures.Load(), "elapsedSeconds": elapsed,
		"qps": float64(success.Load()) / elapsed, "p50Ms": quantile(.5), "p99Ms": quantile(.99),
		"clientConnections":     dials.Load(),
		"failureKinds":          failureKinds,
		"transportErrorSamples": transportErrors,
	})
}
