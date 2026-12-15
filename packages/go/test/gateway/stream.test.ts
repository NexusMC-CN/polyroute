import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const exec = promisify(execFile)

it('preserves a confirmed SSE response past its startup deadline and keeps optional writer capabilities through Unwrap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-stream-writer-'))
  try {
    await writeFile(join(root, 'go.mod'), 'module example.com/streamwriter\n\ngo 1.26.0\n')
    await writeFile(join(root, 'middleware.go'), await readFile(new URL('../../templates/gateway/middleware.go', import.meta.url), 'utf8'))
    await writeFile(join(root, 'bridge.go'), await readFile(new URL('../../templates/gateway/bridge.go', import.meta.url), 'utf8'))
    await writeFile(join(root, 'support.go'), `package main
import ("context"; "net/http"; "strings"; "time"; "regexp")
type runtimeState struct{nodeInstanceID string}
var tokenPattern=regexp.MustCompile("^[A-Za-z0-9_-]+$")
const requestTimeout = 60 * time.Millisecond
const maxRequestBody = 1024
const nodeReadyPath = "/__polyroute/ready"
var gatewayMiddleware []func(http.Handler) http.Handler
func decodePath(path string) ([]string,bool) { return strings.Split(path,"/"),true }
var activeHandler http.Handler
func dispatchGateway(*runtimeState) http.Handler { return activeHandler }
var _ context.Context
`)
    await writeFile(join(root, 'stream_test.go'), String.raw`package main
import ("bufio"; "context"; "errors"; "fmt"; "io"; "net"; "net/http"; "net/http/httptest"; "strings"; "sync/atomic"; "testing"; "time")
type transparent struct{ http.ResponseWriter }
func(w transparent) Unwrap() http.ResponseWriter { return w.ResponseWriter }
type basic struct { h http.Header }
func(w *basic) Header() http.Header { return w.h }
func(w *basic) Write(p []byte)(int,error){return len(p),nil}
func(w *basic) WriteHeader(int){}
type capable struct { *basic; flushes int; hijacks int }
var errFlush = errors.New("flush failed")
func(w *capable) Flush(){}
func(w *capable) FlushError()error{w.flushes++;return errFlush}
func(w *capable) Hijack()(net.Conn,*bufio.ReadWriter,error){w.hijacks++;return nil,nil,http.ErrNotSupported}
func TestCapabilities(t *testing.T){
  original:=&capable{basic:&basic{h:make(http.Header)}}
  original.Header().Set("X-Polyroute-Secret","hidden")
  wrapped:=filterPublicResponse(transparent{transparent{original}})
  if _,ok:=wrapped.(http.Flusher); !ok {t.Fatal("Flusher lost through Unwrap")}
  if _,ok:=wrapped.(http.Hijacker); !ok {t.Fatal("Hijacker lost through Unwrap")}
  if err:=http.NewResponseController(wrapped).Flush(); !errors.Is(err,errFlush){t.Fatal(err)}
  if original.flushes!=1 || original.Header().Get("X-Polyroute-Secret")!="" {t.Fatal("flush bypassed filtering")}
  if _,_,err:=http.NewResponseController(wrapped).Hijack(); !errors.Is(err,http.ErrNotSupported){t.Fatal(err)}
  if original.hijacks!=1{t.Fatal("hijack did not reach real writer")}
  ordinary:=filterPublicResponse(&basic{h:make(http.Header)})
  if _,ok:=ordinary.(http.Flusher);ok{t.Fatal("false Flusher capability")}
  if _,ok:=ordinary.(http.Hijacker);ok{t.Fatal("false Hijacker capability")}
}
func TestSSEDeadline(t *testing.T){
  activeHandler=http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){
    w.Header().Set("Content-Type","text/event-stream; charset=utf-8")
    fmt.Fprint(w,"data: first\n\n"); _=http.NewResponseController(w).Flush()
    select {case <-r.Context().Done():return; case <-time.After(3*requestTimeout):}
    fmt.Fprint(w,"data: second\n\n"); _=http.NewResponseController(w).Flush()
  })
  var state atomic.Pointer[runtimeState]; state.Store(&runtimeState{})
  server:=httptest.NewServer(publicGateway(&state));defer server.Close()
  response,err:=http.Get(server.URL+"/events");if err!=nil{t.Fatal(err)};defer response.Body.Close()
  reader:=bufio.NewReader(response.Body)
  if line,_:=reader.ReadString('\n');line!="data: first\n"{t.Fatalf("first event: %q",line)}
  _,_=reader.ReadString('\n')
  if line,err:=reader.ReadString('\n');line!="data: second\n"{t.Fatalf("stream stopped at ordinary deadline: %q %v",line,err)}
}
func TestBufferedSSEDoesNotDisableDeadline(t *testing.T){
 for _,explicitHeader:=range []bool{true,false}{t.Run(fmt.Sprint(explicitHeader),func(t *testing.T){
  canceled:=make(chan error,1)
  activeHandler=http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){
   w.Header().Set("Content-Type","text/event-stream")
   if explicitHeader {w.WriteHeader(http.StatusOK)} else {fmt.Fprint(w,"data: buffered\n\n")}
   <-r.Context().Done();canceled<-r.Context().Err()
  })
  var state atomic.Pointer[runtimeState];state.Store(&runtimeState{})
  server:=httptest.NewServer(publicGateway(&state));defer server.Close()
  response,err:=(&http.Client{Timeout:time.Second}).Get(server.URL+"/buffered")
  if err!=nil{t.Fatalf("buffered SSE disabled the response-start deadline: %v",err)}
  defer response.Body.Close()
  if err:=<-canceled;!errors.Is(err,context.DeadlineExceeded){t.Fatalf("incorrect cancellation: %v",err)}
 })}
}
func TestFailedFlushDoesNotDisableDeadline(t *testing.T){
 request,_:=http.NewRequest("GET","http://example.test/events",nil)
 ctx,cancel:=gatewayRequestContext(request);defer cancel()
 original:=&capable{basic:&basic{h:make(http.Header)}}
 original.Header().Set("Content-Type","text/event-stream")
 writer:=filterPublicResponse(original,ctx)
 if err:=http.NewResponseController(writer).Flush();!errors.Is(err,errFlush){t.Fatal(err)}
 select{case <-ctx.Done():
  if !errors.Is(ctx.Err(),context.DeadlineExceeded){t.Fatal(ctx.Err())}
 case <-time.After(5*requestTimeout):t.Fatal("failed flush disabled the response-start deadline")}
}
func TestAcceptDoesNotDisableDeadline(t *testing.T){
 activeHandler=http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){<-r.Context().Done();if !errors.Is(r.Context().Err(),context.DeadlineExceeded){http.Error(w,"incorrect deadline cause",500);return};http.Error(w,"timed out",504)})
 var state atomic.Pointer[runtimeState];state.Store(&runtimeState{})
 server:=httptest.NewServer(publicGateway(&state));defer server.Close()
 request,_:=http.NewRequest("GET",server.URL+"/ordinary",nil);request.Header.Set("Accept","text/event-stream")
 response,err:=(&http.Client{Timeout:time.Second}).Do(request);if err!=nil{t.Fatal(err)};defer response.Body.Close()
 if response.StatusCode!=504{t.Fatal(response.Status)}
 if strings.Contains(response.Header.Get("Content-Type"),"event-stream"){t.Fatal("unexpected stream")}
}
type waitForCancel struct { ctx context.Context }
func (reader waitForCancel) Read([]byte)(int,error){<-reader.ctx.Done();return 0,io.EOF}
func TestSSECopyMustBeginResponse(t *testing.T){
 activeHandler=http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){
   w.Header().Set("Content-Type","text/event-stream")
   _,_=io.Copy(w,waitForCancel{r.Context()})
   http.Error(w,"response did not start",504)
 })
 var state atomic.Pointer[runtimeState];state.Store(&runtimeState{})
 server:=httptest.NewServer(publicGateway(&state));defer server.Close()
 response,err:=(&http.Client{Timeout:time.Second}).Get(server.URL+"/waiting-copy");if err!=nil{t.Fatal(err)};defer response.Body.Close()
 if response.StatusCode!=504{t.Fatal(response.Status)}
}
func TestApplicationDeadlineSurvivesPromotion(t *testing.T){
 request,_:=http.NewRequest("GET","http://example.test/events",nil)
 parent,cleanup:=gatewayRequestContext(request);defer cleanup()
 application,cancel:=context.WithTimeout(parent,3*requestTimeout);defer cancel()
 promoteGatewayStream(parent,200,http.Header{"Content-Type":[]string{"text/event-stream"}})
 select {
 case <-application.Done():
   if !errors.Is(application.Err(),context.DeadlineExceeded){t.Fatal(application.Err())}
 case <-time.After(6*requestTimeout):t.Fatal("stream promotion erased the application's own deadline")
 }
 if parent.Err()!=nil {t.Fatal("application timeout canceled the stream parent")}
}
`)
    const result = await exec('go', ['test', '-count=1', './...'], { cwd: root, windowsHide: true, timeout: 120_000 }).catch((error: { stdout: string; stderr: string }) => { throw new Error(error.stdout + error.stderr) })
    expect(result.stdout).toContain('ok')
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
}, 120_000)
