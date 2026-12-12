import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, afterAll, expect, it } from 'vitest'
import { buildGateway, identifyGateway } from '../../src/index.js'
import { createGoBridgeClient } from '../../../node/src/index.js'

let root: string
let child: ReturnType<typeof spawn> | undefined
let closed: Promise<unknown> | undefined
let startup: { publicAddress: string; controlAddress: string; bridge?: Record<string, unknown> }
let client: ReturnType<typeof createGoBridgeClient>
let artifact: string
const bridge = { routes: [
  { method: 'POST', path: '/quote', package: 'example.com/bridge/service/internal/pricing', function: 'Quote' },
  { method: 'GET', path: '/wait', package: 'example.com/bridge/service/internal/pricing', function: 'Wait' },
  { method: 'GET', path: '/large', package: 'example.com/bridge/service/internal/pricing', function: 'Large' },
], maxRequestBodyBytes: 128, maxResponseBodyBytes: 256, requestTimeoutMs: 1000 }

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'polyroute-bridge-http-'))
  await mkdir(join(root, 'service/internal/pricing'), { recursive: true })
  await writeFile(join(root, 'go.mod'), 'module example.com/bridge\n\ngo 1.26.0\n')
  await writeFile(join(root, 'service/internal/pricing/pricing.go'), [
    'package pricing', 'import ("net/http"; "encoding/json"; "strings")',
    'func Quote(w http.ResponseWriter,r *http.Request) { var v struct { Quantity int }; d:=json.NewDecoder(r.Body); d.DisallowUnknownFields(); if d.Decode(&v)!=nil || v.Quantity<1 { http.Error(w,"invalid quantity",400); return }; w.Header().Set("Content-Type","application/json"); if v.Quantity>9 { w.WriteHeader(422); w.Write([]byte("{\\"code\\":\\"SOLD_OUT\\"}")); return }; json.NewEncoder(w).Encode(map[string]any{"quantity":v.Quantity,"amount":"9223372036854775807","at":"2026-12-12T12:00:00+08:00"}) }',
    'func Wait(w http.ResponseWriter,r *http.Request) { <-r.Context().Done() }',
    'func Large(w http.ResponseWriter,r *http.Request) { w.Header().Set("Content-Type","application/json"); json.NewEncoder(w).Encode(strings.Repeat("x",512)) }',
  ].join('\n'))
  const initial = await identifyGateway(root, [], { gateway: { bridge } })
  const without = await identifyGateway(root, [])
  expect(initial.gatewayArtifactId).not.toBe(without.gatewayArtifactId)
  expect(initial.goRegistryId).toBe(without.goRegistryId)
  const mod = await readFile(join(root, 'go.mod'), 'utf8')
  const built = await buildGateway({ projectRoot: root, routes: [], gateway: { bridge }, outputPath: join(root, 'gateway.exe') })
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(mod)
  artifact = built.gatewayArtifactId
  const manifest = { manifestVersion: 1, generationId: 'bridge-test', nodeArtifactId: 'node-test', gatewayArtifactId: artifact, goRegistryId: built.goRegistryId, routes: [] }
  const manifestPath = join(root, 'manifest.json')
  await writeFile(manifestPath, JSON.stringify(manifest))
  child = spawn(built.executablePath, ['--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0', '--node-token', 'node-token', '--control-token', 'control-token'],
    { cwd: root, env: { ...process.env, POLYROUTE_BRIDGE_TOKEN: 'bridge-token' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  closed = once(child, 'close')
  let stderr = ''; child.stderr!.on('data', data => { stderr += data })
  const lines = createInterface({ input: child.stdout! })
  const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw new Error(stderr) })]) as [string]
  startup = JSON.parse(line)
  expect(startup.bridge).toBeDefined()
  client = createGoBridgeClient({ ...startup.bridge, protocolVersion: 1, token: 'bridge-token', gatewayArtifactId: artifact } as Parameters<typeof createGoBridgeClient>[0])
}, 120000)
afterAll(async () => { await client?.close(); child?.kill(); await closed; if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 }) })

it('calls a private compiled Go handler using JSON without publishing its route', async () => {
  const response = await client.request({ method: 'POST', path: '/quote', json: { Quantity: 2 } })
  expect(await response.json()).toMatchObject({ quantity: 2, amount: '9223372036854775807' })
  expect((await fetch('http://' + startup.publicAddress + '/quote', { method: 'POST', body: '{}' })).status).not.toBe(200)
})
it('separates private credentials and rejects the wrong artifact before handler execution', async () => {
  for (const token of ['control-token', 'node-token', 'wrong']) {
    const response = await fetch(String(startup.bridge!.endpoint) + '/quote', { method: 'POST', body: '{}', headers: { 'x-polyroute-bridge-token': token } })
    expect(response.status).toBe(401)
  }
  const response = await fetch(String(startup.bridge!.endpoint) + '/quote', { method: 'POST', body: '{}', headers: {
    'x-polyroute-bridge-token': 'bridge-token', 'x-polyroute-bridge-protocol': '1', 'x-polyroute-bridge-artifact': 'another-artifact',
  } })
  expect(response.status).toBe(409)
})
it('preserves input and business errors, deadline and bounded responses', async () => {
  await expect(client.request({ method: 'POST', path: '/quote', json: { Quantity: 0 } })).rejects.toMatchObject({ kind: 'input', status: 400 })
  await expect(client.request({ method: 'POST', path: '/quote', json: { Quantity: 10 } })).rejects.toMatchObject({ kind: 'business', status: 422 })
  await expect(client.request({ method: 'GET', path: '/wait', timeoutMs: 50 })).rejects.toMatchObject({ kind: 'timeout' })
  await expect(client.request({ method: 'GET', path: '/large' })).rejects.toMatchObject({ kind: 'protocol' })
})

it('enforces Go-side body and JSON limits independently of the Node client', async () => {
  for (const [body, expected] of [['a'.repeat(256), 413], ['{bad', 400]] as const) {
    const response = await fetch(String(startup.bridge!.endpoint) + '/quote', { method: 'POST', body, headers: {
      'x-polyroute-bridge-token': 'bridge-token', 'x-polyroute-bridge-protocol': '1',
      'x-polyroute-bridge-artifact': artifact, 'x-polyroute-bridge-request': 'a'.repeat(32),
      'x-polyroute-bridge-deadline': String(Date.now() + 1000), 'content-type': 'application/json',
    } })
    expect(response.status).toBe(expected)
    await response.text()
  }
})
