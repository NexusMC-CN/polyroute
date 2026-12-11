import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { request } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, afterAll, expect, it } from 'vitest'
import { startRuntime } from '../../../node/src/index.js'
import { buildGateway, createGoHandlerKey } from '../../src/gateway/generate.js'

let base: string
let child: ReturnType<typeof spawn> | undefined
let closed: Promise<unknown> | undefined
let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined
let root: string
const auth = { authorization: 'Bearer allowed' }

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'polyroute-middleware-http-'))
  await mkdir(join(root, 'src/routes/go'), { recursive: true })
  await mkdir(join(root, 'internal/policy'), { recursive: true })
  await mkdir(join(root, 'node'), { recursive: true })
  await writeFile(join(root, 'go.mod'), 'module example.com/middleware\n\ngo 1.26.0\n')
  await writeFile(join(root, 'src/routes/go/route.go'), [
    'package goapi',
    'import ("net/http"; "io"; "fmt")',
    'func GET(w http.ResponseWriter, r *http.Request) {',
    ' if r.PathValue("id") == "unwind" { return }',
    ' w.Header().Set("x-polyroute-leak", "go"); w.Header().Set("Trailer", "X-Polyroute-Trailer, X-Public-Trailer")',
    ' http.SetCookie(w, &http.Cookie{Name:"go", Value:"yes"})',
    ' if _, ok := w.(http.Flusher); !ok { http.Error(w,"missing flusher",500); return }',
    ' fmt.Fprint(w, r.PathValue("id") + "|" + r.Header.Get("X-Order")); w.(http.Flusher).Flush()',
    ' w.Header().Set("X-Polyroute-Trailer", "secret"); w.Header().Set("X-Public-Trailer", "done")',
    '}',
    'func POST(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, r.PathValue("id")+"|"+r.URL.RawQuery+"|"); if _,err:=io.Copy(w,r.Body); err!=nil { return } }',
  ].join('\n'))
  await writeFile(join(root, 'internal/policy/policy.go'), [
    'package policy',
    'import ("net/http"; "net/url"; "strings"; "context"; "sync/atomic"; "fmt"; "io"; "bytes"; "time")',
    'var canceled atomic.Int64',
    'var flushErrors atomic.Int64',
    'func Auth(next http.Handler) http.Handler { return http.HandlerFunc(func(w http.ResponseWriter,r *http.Request) {',
    ' if r.Header.Get("X-Polyroute-Forged") != "" { http.Error(w,"ingress leak",500); return }',
    ' if r.Header.Get("Authorization") != "Bearer allowed" { w.Header().Set("x-polyroute-secret","hidden"); http.Error(w,"denied",401); return }',
    ' if r.URL.Path == "/cancel" { w.(http.Flusher).Flush(); <-r.Context().Done(); if r.Context().Err() == context.Canceled { canceled.Add(1) }; return }',
    ' if r.URL.Path == "/cancel-count" { fmt.Fprint(w,canceled.Load()); return }',
    ' if r.URL.Path == "/flush-error" { controller:=http.NewResponseController(w); _=controller.SetWriteDeadline(time.Now().Add(-time.Second)); if controller.Flush()!=nil { flushErrors.Add(1) }; return }',
    ' if r.URL.Path == "/flush-count" { fmt.Fprint(w,flushErrors.Load()); return }',
    ' if r.Header.Get("X-Read-Body") == "yes" { body,err:=io.ReadAll(r.Body); if err!=nil { http.Error(w,"body limit",413); return }; r.Body=io.NopCloser(bytes.NewReader(body)) }',
    ' if r.URL.Path == "/redirect" { http.Redirect(w,r,"/go/redirected",307); return }',
    ' if r.URL.Path == "/deadline" { <-r.Context().Done(); http.Error(w,"deadline",504); return }',
    ' r.Header.Set("X-Order","outer"); http.SetCookie(w,&http.Cookie{Name:"policy",Value:"yes"})',
    ' next.ServeHTTP(w,r); w.Header().Add("X-Unwind","outer")',
    '}) }',
    'func Rewrite(next http.Handler) http.Handler { return http.HandlerFunc(func(w http.ResponseWriter,r *http.Request) {',
    ' r.Header.Set("X-Order",r.Header.Get("X-Order")+",inner")',
    ' r.Header.Set("x-polyroute-node-token","forged"); r.Header.Set("x-polyroute-node-miss-challenge","forged")',
    ' if target:=r.Header.Get("X-Rewrite"); target!="" {',
    '  rewritten,err:=url.Parse(target); if err!=nil { r.URL.RawPath=target; r.URL.Path=target } else { rewritten.RawQuery=r.URL.RawQuery; r.URL=rewritten }; r.RequestURI=r.URL.RequestURI()',
    ' }',
    ' if strings.HasPrefix(r.URL.Path,"/method/") { r.Method="POST"; r.URL.Path=strings.Replace(r.URL.Path,"/method/","/go/",1); r.URL.RawPath="" }',
    ' if r.Header.Get("X-Mutate-Query") == "yes" { r.URL.RawQuery="changed=1" }',
    ' if r.Header.Get("X-Detach") == "yes" { r=r.WithContext(context.Background()) }',
    ' next.ServeHTTP(w,r); w.Header().Add("X-Unwind","inner")',
    '}) }',
  ].join('\n'))
  await writeFile(join(root, 'node/handler.mjs'), [
    'export async function handler(request, reply) {',
    ' if (request.params.id === "unwind") return reply.send()',
    ' return reply.header("x-polyroute-node-secret", "hidden").send({ id: request.params.id, query: request.query, body: request.body ?? null, order: request.headers["x-order"], challenge: request.headers["x-polyroute-node-miss-challenge"] ?? null })',
    '}',
  ].join('\n'))
  const sourcePath = 'src/routes/go/route.go'
  const routes = ['GET', 'POST'].map(method => ({ id: 'go.'+method, sourcePath, path: '/go/:id', method, handlerExport: method, handlerKey: createGoHandlerKey('go.'+method, method) }))
  const built = await buildGateway({ projectRoot: root, outputPath: join(root, process.platform === 'win32' ? 'gateway.exe' : 'gateway'), routes,
    gateway: { maxRequestBodyBytes: 32, requestTimeoutMs: 150, middleware: ['Auth','Rewrite'].map(fn => ({ package: 'example.com/middleware/internal/policy', function: fn })) } })
  const manifestPath = join(root, 'manifest.json')
  await writeFile(manifestPath, JSON.stringify({ manifestVersion: 1, generationId: 'middleware-http', nodeArtifactId: 'node-http', gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId,
    routes: [
      ...routes.map(({ id, path, method, handlerKey }) => ({ id, path, method, handlerKey, source: sourcePath, language: 'go', runtime: 'go' })),
      ...['GET', 'POST'].map(method => ({ id: 'node.'+method, path: '/node/:id', method, source: 'src/routes/node/route.ts', language: 'typescript', runtime: 'node', entry: 'node/handler.mjs', exportName: 'handler' })),
    ] }))
  runtime = await startRuntime({ manifestPath, token: 'actual-node-token' })
  child = spawn(built.executablePath, ['--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0', '--control-token', 'separate-control-token', '--node-endpoint', runtime.endpoint, '--node-token', 'actual-node-token'], { cwd: root, stdio: ['ignore','pipe','pipe'] })
  let stderr = ''
  child.stderr!.on('data', chunk => { stderr += chunk })
  closed = once(child, 'close')
  const [line] = await Promise.race([once(child.stdout!, 'data'), closed.then(() => { throw new Error(stderr) })]) as [Buffer]
  base = 'http://' + (JSON.parse(line.toString()) as { publicAddress: string }).publicAddress
}, 120_000)

afterAll(async () => { child?.kill(); await closed; await runtime?.runtime.close(); if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 }) })

it('authenticates Go and real Fastify requests while leaving probes independent', async () => {
  for (const path of ['/go/42', '/node/42']) {
    const denied = await fetch(base + path)
    expect(denied.status).toBe(401)
    expect(await denied.text()).toContain('denied')
    expect(denied.headers.has('x-polyroute-secret')).toBe(false)
  }
  expect((await fetch(base + '/readyz')).status).toBe(200)
  expect((await fetch(base + '/livez')).status).toBe(200)
  expect((await fetch(base + '/__polyroute/ready')).status).toBe(404)
})

it('preserves middleware order, response cookies, streaming and private-header protection', async () => {
  const go = await fetch(base + '/go/42', { headers: { ...auth, 'X-Polyroute-Forged': 'untrusted' } })
  expect(go.status).toBe(200)
  expect(await go.text()).toBe('42|outer,inner')
  expect(go.headers.getSetCookie()).toEqual(['policy=yes', 'go=yes'])
  expect(go.headers.has('x-polyroute-leak')).toBe(false)
  expect(go.headers.get('trailer')).not.toMatch(/polyroute/i)
  const unwind = await fetch(base + '/go/unwind', { headers: auth })
  expect(unwind.headers.get('x-unwind')).toBe('inner, outer')
  await unwind.text()
  const node = await fetch(base + '/node/42', { headers: auth })
  expect(node.status).toBe(200)
  expect(await node.json()).toMatchObject({ id: '42', order: 'outer,inner', challenge: null })
  expect(node.headers.has('x-polyroute-node-secret')).toBe(false)
})

it('rematches rewritten Go and Fastify paths, preserving query and request bodies', async () => {
  for (const target of ['/go/new', '/node/new']) {
    const response = await fetch(base + '/old?q=kept', { method: 'POST', headers: { ...auth, 'X-Rewrite': target, 'X-Read-Body': 'yes', 'content-type': 'text/plain' }, body: 'payload' })
    expect(response.status).toBe(200)
    if (target.startsWith('/go')) expect(await response.text()).toBe('new|q=kept|payload')
    else expect(await response.json()).toMatchObject({ id: 'new', query: { q: 'kept' }, body: 'payload' })
  }
  const method = await fetch(base + '/method/changed', { headers: auth })
  expect(await method.text()).toBe('changed||')
  const redirect = await fetch(base + '/redirect', { headers: auth, redirect: 'manual' })
  expect(redirect.status).toBe(307)
  expect(redirect.headers.get('location')).toBe('/go/redirected')
})

it('rejects unsafe or reserved rewrites and retains ingress body and deadline limits', async () => {
  for (const target of ['/readyz', '/livez', '/__polyroute/ready', '/go/%2F', '/go/%5C', '/go/..', '/go/%zz', 'http://elsewhere/go/42', '//elsewhere/go/42']) {
    const response = await fetch(base + '/old', { headers: { ...auth, 'X-Rewrite': target } })
    expect(response.status, target).toBe(400)
    await response.text()
  }
  const large = await fetch(base + '/old', { method: 'POST', headers: { ...auth, 'X-Rewrite': '/node/42' }, body: 'x'.repeat(64) })
  expect(large.status).toBe(413)
  await large.text()
  const deadline = await fetch(base + '/deadline', { headers: auth, signal: AbortSignal.timeout(2000) })
  expect(deadline.status).toBe(504)
  await deadline.text()
  for (const header of ['X-Mutate-Query', 'X-Detach']) {
    const invalid = await fetch(base + '/go/42', { headers: { ...auth, [header]: 'yes' } })
    expect(invalid.status).toBe(400)
    await invalid.text()
  }
})

it('propagates client cancellation into middleware rather than waiting for its deadline', async () => {
  const controller = new AbortController()
  const response = await fetch(base + '/cancel', { headers: auth, signal: controller.signal })
  controller.abort()
  await expect(response.text()).rejects.toThrow()
  const deadline = Date.now() + 2000
  for (;;) {
    const count = await (await fetch(base + '/cancel-count', { headers: auth })).text()
    if (count === '1') break
    if (Date.now() >= deadline) throw new Error('Middleware did not observe client cancellation')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
})

it('closes an oversized unfinished chunked body without waiting for the sender to finish', async () => {
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(base + '/old', { method: 'POST', headers: { ...auth, 'X-Rewrite': '/node/42', 'X-Read-Body': 'yes' } }, response => {
      response.resume()
      response.on('end', () => { clearTimeout(timer); req.destroy(); resolve(response.statusCode!) })
    })
    const timer = setTimeout(() => { req.destroy(); reject(new Error('Oversized body kept the connection waiting')) }, 1000)
    req.on('error', error => { clearTimeout(timer); reject(error) })
    req.write('x'.repeat(64))
  })
  expect(status).toBe(413)
})

it('preserves ResponseController flush errors through the public response filter', async () => {
  await fetch(base + '/flush-error', { headers: auth }).then(response => response.text()).catch(() => undefined)
  const count = await (await fetch(base + '/flush-count', { headers: auth })).text()
  expect(Number(count)).toBeGreaterThanOrEqual(1)
})
