import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from '../../../../fixtures/node-runtime/src/websocket.js'
import { startRuntime, type RuntimePlugin } from '../../../node/src/index.js'
import { buildGateway, createGoHandlerKey } from '../../src/gateway/generate.js'

let root: string
let base: string
let control: string
let initialManifest: Record<string, unknown>
let child: ReturnType<typeof spawn> | undefined
let closed: Promise<unknown> | undefined
let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined
let candidate: Awaited<ReturnType<typeof startRuntime>> | undefined
let nodeCanceled = 0
let nodeSocketsClosed = 0
const auth = { authorization: 'Bearer streaming' }

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'polyroute-public-stream-'))
  await cp(fileURLToPath(new URL('../../testdata/streaming-app/', import.meta.url)), root, { recursive: true })
  const routes = ['events', 'socket'].map(feature => ({ id: 'go.' + feature, sourcePath: 'src/routes/' + feature + '/route.go', path: '/go/' + feature + '/:id', method: 'GET', handlerExport: 'GET', handlerKey: createGoHandlerKey('go.' + feature, 'GET') }))
  const built = await buildGateway({ projectRoot: root, routes, outputPath: join(root, process.platform === 'win32' ? 'gateway.exe' : 'gateway'),
    gateway: { requestTimeoutMs: 200, middleware: [{ package: 'example.com/streaming/internal/policy', function: 'Apply' }] } })
  const manifestPath = join(root, 'manifest.json')
  initialManifest = { manifestVersion: 1, generationId: 'stream-a', nodeArtifactId: 'node-a', gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId, routes: [
    ...routes.map(({ id, path, method, handlerKey, sourcePath }) => ({ id, path, method, handlerKey, source: sourcePath, runtime: 'go', language: 'go' })),
    ...['events/:id', 'socket/:id', 'socket-count'].map(path => ({ id: 'node.' + path.split('/')[0], path: '/node/' + path, method: 'GET', source: 'events', runtime: 'node', language: 'plugin', pluginName: 'events' })),
  ] }
  await writeFile(manifestPath, JSON.stringify(initialManifest))
  runtime = await startRuntime({ manifestPath, token: 'stream-node', plugins: streamPlugins('node-a', 'stream-node') })
  child = spawn(built.executablePath, ['--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0', '--control-token', 'stream-control', '--node-endpoint', runtime.endpoint, '--node-token', 'stream-node'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr!.on('data', chunk => { stderr += chunk })
  closed = once(child, 'close')
  const [line] = await Promise.race([once(child.stdout!, 'data'), closed.then(() => { throw new Error(stderr) })]) as [Buffer]
  const startup = JSON.parse(line.toString()) as { publicAddress: string; controlAddress: string }
  base = 'http://' + startup.publicAddress
  control = 'http://' + startup.controlAddress
}, 120_000)

function streamPlugins(nodeArtifact: string, nodeToken: string): RuntimePlugin[] {
  return [{ name: 'events', plugin: async app => {
    // ws attaches to the standard Node HTTP server; no Fastify adapter is installed.
    const sockets = new WebSocketServer({ server: app.server, verifyClient: ({ req }) => req.headers['x-polyroute-node-token'] === nodeToken && /^\/node\/socket\/[^/]+(?:\?|$)/.test(req.url ?? '') })
    sockets.on('headers', (headers, request) => {
      headers.push('X-Polyroute-Leak: private-node-value')
      headers.push('X-Public-Route: ' + request.url!.split('?')[0]!.split('/').at(-1))
      headers.push('X-Public-Node: ' + nodeArtifact)
    })
    app.get('/node/socket-count', () => String(nodeSocketsClosed))
    app.get('/node/socket/:id', async (_request, reply) => reply.code(426).send())
    sockets.on('connection', (socket, request) => {
      if (request.headers['x-polyroute-forged'] !== undefined) { socket.close(1011, 'private request header leaked'); return }
      if (new URL(request.url!, 'http://localhost').pathname !== '/node/socket/alice') { socket.close(1011, 'wrong route path'); return }
      socket.on('message', (message, binary) => socket.send(message, { binary }))
      socket.on('close', () => { nodeSocketsClosed++ })
    })
    app.get('/node/events/:id', (request, reply) => {
      if ((request.params as { id: string }).id === 'canceled') return String(nodeCanceled)
      reply.hijack()
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-polyroute-leak': 'private-node-value' })
      reply.raw.write('data: first:' + (request.params as { id: string }).id + ':' + request.raw.url!.split('?')[1] + '\n\n')
      const timer = setTimeout(() => reply.raw.write('data: second\n\n'), 450)
      reply.raw.on('close', () => { clearTimeout(timer); nodeCanceled++ })
    })
  } }]
}

afterAll(async () => { child?.kill(); await closed; await runtime?.runtime.close(); await candidate?.runtime.close(); if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 }) })

it.each(['go', 'node'])('flushes %s SSE events incrementally beyond the ordinary request deadline and cancels on disconnect', async language => {
  const controller = new AbortController()
  const response = await fetch(base + '/' + language + '/events/alice?keep=yes', { headers: { ...auth, 'x-polyroute-forged': 'untrusted' }, signal: controller.signal })
  try {
    expect(response.status).toBe(200)
    expect(response.headers.has('x-polyroute-leak')).toBe(false)
    expect(response.headers.get('x-policy')).toBe('applied')
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe('data: first:alice:keep=yes\n\n')
    const second = await reader.read()
    expect(second.done).toBe(false)
    expect(new TextDecoder().decode(second.value)).toBe('data: second\n\n')
  } finally { controller.abort() }
  const until = Date.now() + 2_000
  while (Date.now() < until) {
    if (Number(await (await fetch(base + '/' + language + '/events/canceled', { headers: auth })).text()) > 0) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(language + ' upstream did not observe client disconnect')
})

it.each(['go', 'node'])('upgrades %s routes through the public port and forwards bidirectional text/binary frames past the HTTP deadline', async language => {
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/' + language + '/socket/alice?keep=yes', { headers: { ...auth, 'x-polyroute-forged': 'untrusted' } })
  let responseHeaders: import('node:http').IncomingHttpHeaders = {}
  socket.on('upgrade', response => { responseHeaders = response.headers })
  socket.on('error', () => undefined)
  try {
    await once(socket, 'open')
    expect(responseHeaders['x-policy']).toBe('applied')
    expect(responseHeaders['x-public-route']).toBe('alice')
    expect(responseHeaders['x-polyroute-leak']).toBeUndefined()
    const first = once(socket, 'message')
    socket.send('hello from public client')
    const [text, binaryText] = await first
    expect(text.toString()).toBe('hello from public client')
    expect(binaryText).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 350))
    const payload = Buffer.alloc(256 * 1024, 0xa7)
    const second = once(socket, 'message')
    socket.send(payload)
    const [bytes, binary] = await second
    expect(Buffer.from(bytes)).toEqual(payload)
    expect(binary).toBe(true)
    const pong = once(socket, 'pong')
    const fragment = Buffer.alloc(8 * 1024, 0x57)
    socket.send(fragment, { fin: false })
    socket.ping('fragment still open')
    expect((await pong)[0].toString()).toBe('fragment still open')
    const fragmented = once(socket, 'message')
    socket.send(Buffer.from([1, 2, 3]))
    expect(Buffer.from((await fragmented)[0])).toEqual(Buffer.concat([fragment, Buffer.from([1, 2, 3])]))
    const third = once(socket, 'message')
    socket.send('')
    expect((await third)[0].byteLength).toBe(0)
    const disconnected = once(socket, 'close')
    socket.close(1000, 'done')
    await disconnected
    const until = Date.now() + 2_000
    while (Date.now() < until) {
      const countPath = language === 'go' ? '/go/socket/canceled' : '/node/socket-count'
      if (Number(await (await fetch(base + countPath, { headers: auth })).text()) > 0) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error(language + ' WebSocket handler did not close after public client disconnect')
  } finally { socket.terminate() }
})

it('authenticates upgrade requests at public middleware and at the private Fastify boundary', async () => {
  for (const url of [base + '/go/socket/alice', base + '/node/socket/alice', runtime!.endpoint + '/node/socket/alice']) {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(url, { headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16, 0x43).toString('base64') } }, response => {
        response.resume()
        response.on('end', () => resolve(response.statusCode!))
      })
      req.on('error', reject)
      req.on('upgrade', (_response, socket) => { socket.destroy(); reject(new Error('Unauthorized request upgraded')) })
      req.end()
    })
    expect(status).toBe(401)
  }
})

it('pins existing streams while a healthy Node-only reload switches new connections and closes retired Node streams within budget', async () => {
  const oldNode = new WebSocket(base.replace('http:', 'ws:') + '/node/socket/alice', { headers: auth })
  const existingGo = new WebSocket(base.replace('http:', 'ws:') + '/go/socket/alice', { headers: auth })
  const controller = new AbortController()
  let fresh: WebSocket | undefined
  let budget: ReturnType<typeof setTimeout> | undefined
  oldNode.on('error', () => undefined)
  existingGo.on('error', () => undefined)
  try {
    await Promise.all([once(oldNode, 'open'), once(existingGo, 'open')])
    const response = await fetch(base + '/node/events/alice?keep=yes', { headers: auth, signal: controller.signal })
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: first:alice:keep=yes\n\n')
    const manifestPath = join(root, 'manifestb.json')
    const next = { ...initialManifest, generationId: 'stream-b', nodeArtifactId: 'node-b' }
    await writeFile(manifestPath, JSON.stringify(next))
    candidate = await startRuntime({ manifestPath, token: 'stream-node-b', plugins: streamPlugins('node-b', 'stream-node-b') })
    const reloaded = await fetch(control + '/__polyroute/control/reload', { method: 'POST', headers: { 'content-type': 'application/json', 'x-polyroute-control-token': 'stream-control' },
      body: JSON.stringify({ generationId: 'stream-b', nodeArtifactId: 'node-b', gatewayArtifactId: initialManifest.gatewayArtifactId, goRegistryId: initialManifest.goRegistryId, manifestPath, nodeEndpoint: candidate.endpoint, nodeToken: 'stream-node-b' }) })
    expect(reloaded.status).toBe(200)
    await reloaded.text()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: second\n\n')
    const oldReply = once(oldNode, 'message')
    oldNode.send('still on old Node')
    expect((await oldReply)[0].toString()).toBe('still on old Node')
    fresh = new WebSocket(base.replace('http:', 'ws:') + '/node/socket/alice', { headers: auth })
    fresh.on('error', () => undefined)
    let freshArtifact: string | string[] | undefined
    fresh.on('upgrade', response => { freshArtifact = response.headers['x-public-node'] })
    await once(fresh, 'open')
    expect(freshArtifact).toBe('node-b')
    const oldClosed = once(oldNode, 'close')
    const retired = runtime!.runtime.close().then(() => true)
    expect(await Promise.race([retired, new Promise<boolean>(resolve => { budget = setTimeout(() => resolve(false), 1_800) })])).toBe(true)
    await oldClosed
    expect(await reader.read().then(value => value.done, () => true)).toBe(true)
    const goReply = once(existingGo, 'message')
    existingGo.send('Gateway stayed active')
    expect((await goReply)[0].toString()).toBe('Gateway stayed active')
    const live = await fetch(base + '/livez')
    expect(live.status).toBe(200)
    await live.text()
  } finally { clearTimeout(budget); controller.abort(); oldNode.terminate(); existingGo.terminate(); fresh?.terminate() }
})

it('ends active Go and Node WebSockets when the Gateway process stops', async () => {
  const sockets = ['go', 'node'].map(language => new WebSocket(base.replace('http:', 'ws:') + '/' + language + '/socket/alice', { headers: auth }))
  for (const socket of sockets) socket.on('error', () => undefined)
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.all(sockets.map(socket => once(socket, 'open')))
    const disconnected = Promise.all(sockets.map(socket => once(socket, 'close')))
    child!.kill()
    expect(await Promise.race([Promise.all([closed, disconnected]).then(() => true), new Promise<boolean>(resolve => { deadline = setTimeout(() => resolve(false), 1_800) })])).toBe(true)
  } finally { clearTimeout(deadline); for (const socket of sockets) socket.terminate() }
})
