import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

it('authenticates and strictly validates private source metadata before restoring request context', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-ingress-metadata-'))
  try {
    await writeFile(join(root, 'go.mod'), 'module example.com/ingressmetadata\n\ngo 1.26.0\n')
    await writeFile(join(root, 'ingress.go'), await readFile(new URL('../../templates/gateway/ingress.go', import.meta.url)))
    await writeFile(join(root, 'ingress_test.go'), `package main
import("net";"net/http";"net/http/httptest";"sync/atomic";"testing")
type manifest struct{GenerationID,NodeArtifactID string}
const gatewayArtifactID="gateway"
const goRegistryID="registry"
type runtimeState struct{manifest manifest}
func hasNodeRoutes(manifest) bool{return false}
func checkNode(*runtimeState)error{return nil}
func isLoopback(host string)bool{return net.ParseIP(host).IsLoopback()}
func secureEqual(a,b string)bool{return a==b}
func TestPrivateMetadata(t *testing.T){
 ingressToken="trusted-token"
 cases:=[]struct{token,remote,proto string;duplicate bool;status int}{
 {"wrong","198.51.100.7:0","https",false,401},
 {"trusted-token","host:123","https",false,400},
 {"trusted-token","198.51.100.7:0","ftp",false,400},
 {"trusted-token","198.51.100.7:0","",false,400},
 {"trusted-token","198.51.100.7:0","https",true,400},
 {"trusted-token","[2001:db8::7]:0","https",false,200},
 }
 for _,c:=range cases {
 called:=false
 handler:=runtimeIngress(http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){
 called=true
 if r.RemoteAddr!=c.remote||trustedIngressProto(r)!="https"||r.TLS!=nil{t.Error("request identity mismatch")}
 if r.Header.Get("Forwarded")!=""||r.Header.Get("x-polyroute-ingress-token")!=""||r.Header.Get("X-Forwarded-Proto")!="https"||r.Header.Get("X-Forwarded-For")!="2001:db8::7"{t.Error("untrusted header survived")}
 }),new(atomic.Pointer[runtimeState]))
 r:=httptest.NewRequest("GET","http://app/",nil);r.RemoteAddr="127.0.0.1:1234"
 r.Header.Set("x-polyroute-ingress-token",c.token);r.Header.Set("x-polyroute-ingress-remote",c.remote);r.Header.Set("x-polyroute-ingress-proto",c.proto)
 r.Header.Set("Forwarded","for=evil");r.Header.Set("X-Forwarded-For","evil")
 if c.duplicate{r.Header.Add("x-polyroute-ingress-remote",c.remote)}
 w:=httptest.NewRecorder();handler.ServeHTTP(w,r)
 if w.Code!=c.status||called!=(c.status==200){t.Errorf("got %d called %v, want %d",w.Code,called,c.status)}
 }
}`)
    const result = await promisify(execFile)('go', ['test', '-count=1', './...'], { cwd: root, windowsHide: true, timeout: 120000 })
    expect(result.stdout).toContain('ok')
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }) }
}, 120000)
