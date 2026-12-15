import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const execute = promisify(execFile)

it('preserves the public request origin and reuses connections across concurrent proxy waves', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-proxy-'))
  try {
    const source = await readFile(new URL('../../templates/gateway/main.go', import.meta.url), 'utf8')
    await writeFile(join(root, 'go.mod'), 'module example.com/proxytest\n\ngo 1.26.0\n')
    await writeFile(join(root, 'proxy.go'), `package main
import ("crypto/rand"; "encoding/hex"; "errors"; "fmt"; "io"; "net"; "net/http"; "net/http/httputil"; "net/url"; "strings"; "time")
type runtimeState struct{ nodeEndpoint, nodeToken string }
const nodeMissHeader = "x-polyroute-node-miss"
const nodeMissChallengeHeader = "x-polyroute-node-miss-challenge"
func formatAllowedMethods(allowed map[string]bool) string { return "GET, HEAD" }
func trustedIngressProto(r *http.Request) string { return "" }
func stripPrivateHeaders(headers http.Header) { for name := range headers { if strings.HasPrefix(strings.ToLower(name), "x-polyroute-") { headers.Del(name) } } }
${source.slice(source.indexOf('func proxyNode('))}`)
    await writeFile(join(root, 'proxy_test.go'), String.raw`package main
import ("encoding/json"; "io"; "net"; "net/http"; "net/http/httptest"; "strconv"; "sync"; "sync/atomic"; "testing"; "time")

func TestPublicOrigin(t *testing.T) {
  for _,secure:=range []bool{false,true} { t.Run(strconv.FormatBool(secure),func(t *testing.T){
    backend:=httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){
      if r.Header.Get("x-polyroute-node-token")!="private-node" {t.Error("private authentication token lost")}
      _=json.NewEncoder(w).Encode(map[string]string{"host":r.Host,"forwardedHost":r.Header.Get("X-Forwarded-Host"),"forwardedFor":r.Header.Get("X-Forwarded-For"),"forwardedProto":r.Header.Get("X-Forwarded-Proto"),"url":r.RequestURI,"forwarded":r.Header.Get("Forwarded")})
    }));defer backend.Close()
    state:=&runtimeState{nodeEndpoint:backend.URL,nodeToken:"private-node"}
    // Model a public peer without requiring an extra loopback alias on the host.
    handler:=http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){r.RemoteAddr="203.0.113.42:54321";proxyNode(w,r,state,map[string]bool{})})
    front:=httptest.NewUnstartedServer(handler)
    if secure {front.StartTLS()} else {front.Start()};defer front.Close()
    client:=front.Client()
    transport:=client.Transport.(*http.Transport).Clone()
    client.Transport=transport;defer transport.CloseIdleConnections()
    request,_:=http.NewRequest("GET",front.URL+"/caf%40?value=%2F",nil)
    request.Host="public.example.test:12345"
    request.Header.Set("X-Forwarded-For","198.51.100.1")
    request.Header.Set("X-Forwarded-Host","evil.example")
    request.Header.Set("X-Forwarded-Proto","https")
    request.Header.Set("Forwarded","for=198.51.100.1;host=evil.example;proto=https")
    request.Header.Set("x-polyroute-node-token","forged")
    response,err:=client.Do(request);if err!=nil{t.Fatal(err)};defer response.Body.Close()
    var facts map[string]string;if err:=json.NewDecoder(response.Body).Decode(&facts);err!=nil{t.Fatal(err)}
    protocol:="http";if secure{protocol="https"}
    expected:=map[string]string{"host":request.Host,"forwardedHost":request.Host,"forwardedFor":"203.0.113.42","forwardedProto":protocol,"url":"/caf%40?value=%2F","forwarded":""}
    for name,want:=range expected{if facts[name]!=want{t.Errorf("%s: got %q, want %q",name,facts[name],want)}}
  })}
}

func TestConcurrentWaveReuse(t *testing.T) {
  const parallel=16
  var accepted atomic.Int64
  var arrived [2]atomic.Int64
  gates:=[2]chan struct{}{make(chan struct{}),make(chan struct{})}
  backend:=httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){
    phase,_:=strconv.Atoi(r.URL.Query().Get("phase"))
    if arrived[phase].Add(1)==parallel{close(gates[phase])}
    select{case <-gates[phase]:case <-r.Context().Done():return}
    _,_=io.WriteString(w,"ok")
  }))
  backend.Config.ConnState=func(_ net.Conn,state http.ConnState){if state==http.StateNew{accepted.Add(1)}}
  backend.Start();defer backend.Close();defer nodeTransport.CloseIdleConnections()
  state:=&runtimeState{nodeEndpoint:backend.URL,nodeToken:"private-node"}
  front:=httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){proxyNode(w,r,state,map[string]bool{})}));defer front.Close()
  transport:=&http.Transport{MaxIdleConnsPerHost:parallel,MaxIdleConns:parallel}
  client:=&http.Client{Transport:transport,Timeout:5*time.Second};defer transport.CloseIdleConnections()
  wave:=func(phase int){
    var done sync.WaitGroup
    for index:=0;index<parallel;index++{done.Add(1);go func(){defer done.Done();response,err:=client.Get(front.URL+"/wave?phase="+strconv.Itoa(phase));if err!=nil{t.Error(err);return};body,err:=io.ReadAll(response.Body);response.Body.Close();if err!=nil||string(body)!="ok"{t.Errorf("bad response %q %v",body,err)}}()}
    done.Wait()
  }
  wave(0)
  first:=accepted.Load()
  wave(1)
  if got:=accepted.Load()-first;got!=0{t.Fatalf("second wave opened %d new upstream connections; idle pool must retain all %d",got,parallel)}
}
`)
    const result = await execute('go', ['test', '-count=1', '-v', './...'], {
      cwd: root, windowsHide: true, timeout: 120_000,
    }).catch((error: { stdout: string; stderr: string }) => { throw new Error(error.stdout + error.stderr) })
    expect(result.stdout).toContain('PASS')
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
}, 120_000)
