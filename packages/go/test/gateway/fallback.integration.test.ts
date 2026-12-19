import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { NODE_MISS_CHALLENGE_HEADER } from '@nexusmc-cn/polyroute-shared'
import { buildGateway, createGoHandlerKey, identifyGateway } from '../../src/gateway/generate.js'

const fixture = fileURLToPath(new URL('../../testdata/mapping-app/', import.meta.url))
it('delegates unmatched requests without selecting a Node route or sending its params', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-go-dispatch-'))
  const goSource = 'src/routes/users/[id]/route.go'
  const node = createServer((req, res) => {
    if (req.url === '/__polyroute/ready') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ generationId: 'dispatch-test', nodeArtifactId: 'node-test' }))
    } else if (req.url === '/node-only' && req.method === 'GET') {
      res.end('Node only GET')
    } else if (req.url === '/node-only' && req.method === 'OPTIONS') {
      res.writeHead(404, { 'x-polyroute-node-miss': req.headers[NODE_MISS_CHALLENGE_HEADER], allow: 'GET, HEAD' }).end('router miss')
    } else if (req.url === '/users/forged' && req.method === 'OPTIONS') {
      res.writeHead(404, { 'x-polyroute-node-miss': '1', allow: 'GET, HEAD' }).end('explicit Node error')
    } else if (req.url === '/unknown') {
      res.writeHead(404, { 'x-polyroute-node-miss': req.headers[NODE_MISS_CHALLENGE_HEADER] }).end('unknown path')
    } else if (req.url === '/users/42' && req.method === 'OPTIONS') {
      res.writeHead(202, { 'x-route-owner': 'node' }).end('Node OPTIONS')
    } else if (req.url === '/users/42' && req.method === 'POST') {
      res.end('Node POST')
    } else if (req.url === '/assets/logo.svg') {
      res.setHeader('content-type', 'image/svg+xml')
      res.end('<svg/>')
    } else if (req.url?.startsWith('/actual/')) {
      res.end(JSON.stringify({ url: req.url, token: req.headers['x-polyroute-node-token'], id: req.headers['x-polyroute-route-id'], params: req.headers['x-polyroute-route-params'] }))
    } else if (req.url === '/users/405-router-miss') {
      res.writeHead(405, { 'x-polyroute-node-miss': req.headers[NODE_MISS_CHALLENGE_HEADER], allow: 'POST' }).end('Method Not Allowed'+String.fromCharCode(10))
    } else if (req.url === '/users/405') {
      res.writeHead(405, { allow: 'PATCH' }).end('application 405')
    } else if (req.url === '/users/404') {
      res.writeHead(404).end('application 404')
    } else {
      res.writeHead(404, { 'x-polyroute-node-miss': req.headers[NODE_MISS_CHALLENGE_HEADER], allow: 'POST' }).end('router miss')
    }
  })
  node.listen(0, '127.0.0.1')
  await once(node, 'listening')
  let child: ReturnType<typeof spawn> | undefined
  let closed: Promise<unknown> | undefined
  try {
    await cp(fixture, root, { recursive: true })
    const goRoute = {
      id: 'go.users', sourcePath: goSource, path: '/users/:id', method: 'GET',
      handlerExport: 'GET', handlerKey: createGoHandlerKey('go.users', 'GET'),
    }
    const gateway = await buildGateway({ projectRoot: root, outputPath: join(root, process.platform === 'win32' ? 'gateway.exe' : 'gateway-bin'), routes: [goRoute] })
    const manifestPath = join(root, 'manifest.json')
    await writeFile(manifestPath, JSON.stringify({
      manifestVersion: 1, generationId: 'dispatch-test', nodeArtifactId: 'node-test',
      gatewayArtifactId: gateway.gatewayArtifactId, goRegistryId: gateway.goRegistryId,
      routes: [
        { id: goRoute.id, source: goSource, path: goRoute.path, method: 'GET', language: 'go', runtime: 'go', handlerKey: goRoute.handlerKey },
        { id: 'node.users-options', source: 'src/routes/users/options/route.ts', path: '/users/:id', method: 'OPTIONS', language: 'typescript', runtime: 'node', entry: 'node/options.mjs', exportName: 'OPTIONS' },
        { id: 'node.only', source: 'src/routes/node-only/route.ts', path: '/node-only', method: 'GET', language: 'typescript', runtime: 'node', entry: 'node/only.mjs', exportName: 'GET' },
        { id: 'node.entry', source: 'src/routes/declared/route.ts', path: '/declared/:id', method: 'GET', language: 'typescript', runtime: 'node', entry: 'node/routes.mjs', exportName: 'handler' },
        { id: 'static.assets', source: 'src/plugins/static.ts', path: '/assets/*', method: 'GET', language: 'plugin', runtime: 'node', pluginName: 'application-assets' },
      ],
    }))
    const port = (node.address() as { port: number }).port
    child = spawn(gateway.executablePath, [
      '--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0',
      '--control-token', 'dispatch-control', '--node-endpoint', 'http://127.0.0.1:' + port, '--node-token', 'dispatch-node',
    ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    closed = once(child, 'close')
    const [line] = await Promise.race([
      once(child.stdout!, 'data'),
      closed.then(() => { throw new Error('Gateway exited before startup: ' + stderr) }),
    ]) as [Buffer]
    const { publicAddress } = JSON.parse(line.toString()) as { publicAddress: string }
    const base = 'http://' + publicAddress
    expect(await (await fetch(base + '/users/42')).text()).toContain('id=42')
    expect(await (await fetch(base + '/users/42', { method: 'POST' })).text()).toBe('Node POST')
    const nodeOptions = await fetch(base + '/users/42', { method: 'OPTIONS' })
    expect(nodeOptions.status).toBe(202)
    expect(nodeOptions.headers.get('x-route-owner')).toBe('node')
    expect(await nodeOptions.text()).toBe('Node OPTIONS')
    const nodeOnlyOptions = await fetch(base + '/node-only', { method: 'OPTIONS' })
    expect(nodeOnlyOptions.status).toBe(204)
    expect(nodeOnlyOptions.headers.get('allow')).toBe('GET, HEAD, OPTIONS')
    expect(await nodeOnlyOptions.text()).toBe('')
    const forgedMiss = await fetch(base + '/users/forged', { method: 'OPTIONS' })
    expect(forgedMiss.status).toBe(404)
    expect(await forgedMiss.text()).toBe('explicit Node error')
    expect(forgedMiss.headers.has('x-polyroute-node-miss')).toBe(false)
    const asset = await fetch(base + '/assets/logo.svg')
    expect(asset.status).toBe(200)
    expect(asset.headers.get('content-type')).toContain('image/svg+xml')
    expect(await asset.text()).toBe('<svg/>')
    const delegated = await fetch(base + '/actual/%252F?x=1', {
      headers: { 'x-polyroute-node-token': 'spoof', 'x-polyroute-route-id': 'spoof', 'x-polyroute-route-params': 'spoof' },
    })
    expect(delegated.status).toBe(200)
    expect(await delegated.json()).toEqual({ url: '/actual/%252F?x=1', token: 'dispatch-node' })
    const methodMismatch = await fetch(base + '/users/42', { method: 'DELETE' })
    expect(methodMismatch.status).toBe(405)
    expect(methodMismatch.headers.get('allow')).toBe('GET, HEAD, POST')
    expect(await methodMismatch.text()).toBe('Method Not Allowed'+String.fromCharCode(10))
    expect(methodMismatch.headers.has('x-polyroute-node-miss')).toBe(false)
    const nodeMethodMismatch = await fetch(base + '/users/405-router-miss', { method: 'DELETE' })
    expect(nodeMethodMismatch.status).toBe(405)
    expect(nodeMethodMismatch.headers.get('allow')).toBe('GET, HEAD, POST')
    expect(await nodeMethodMismatch.text()).toBe('Method Not Allowed'+String.fromCharCode(10))
    expect(nodeMethodMismatch.headers.has('x-polyroute-node-miss')).toBe(false)
    const automaticOptions = await fetch(base + '/users/405-router-miss', { method: 'OPTIONS' })
    expect(automaticOptions.status).toBe(204)
    expect(automaticOptions.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST')
    expect(await automaticOptions.text()).toBe('')
    expect(automaticOptions.headers.has('x-polyroute-node-miss')).toBe(false)
    const unknownOptions = await fetch(base + '/unknown', { method: 'OPTIONS' })
    expect(unknownOptions.status).toBe(404)
    expect(await unknownOptions.text()).toBe('unknown path')
    const handlerMiss = await fetch(base + '/users/404', { method: 'POST' })
    expect(handlerMiss.status).toBe(404)
    expect(await handlerMiss.text()).toBe('application 404')
    const handlerMethodError = await fetch(base + '/users/405', { method: 'POST' })
    expect(handlerMethodError.status).toBe(405)
    expect(handlerMethodError.headers.get('allow')).toBe('PATCH')
    expect(await handlerMethodError.text()).toBe('application 405')
    expect((await fetch(base + '/actual/%2F')).status).toBe(400)
    const goOnlyPath = join(root, 'go-only-manifest.json')
    await writeFile(goOnlyPath, JSON.stringify({
      manifestVersion: 1,
      generationId: 'go-only',
      nodeArtifactId: 'node-test',
      gatewayArtifactId: gateway.gatewayArtifactId,
      goRegistryId: gateway.goRegistryId,
      routes: [{ id: goRoute.id, source: goSource, path: goRoute.path, method: 'GET', language: 'go', runtime: 'go', handlerKey: goRoute.handlerKey }],
    }))
    const goOnly = spawn(gateway.executablePath, [
      '--manifest', goOnlyPath, '--build-root', root, '--public-addr', '127.0.0.1:0',
      '--control-token', 'dispatch-control-two', '--node-endpoint', 'http://127.0.0.1:' + port, '--node-token', 'dispatch-node-two',
    ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let goOnlyStderr = ''
    goOnly.stderr!.on('data', (chunk: Buffer) => { goOnlyStderr += chunk.toString() })
    const goOnlyClosed = once(goOnly, 'close')
    try {
      const [goOnlyLine] = await Promise.race([
        once(goOnly.stdout!, 'data'),
        goOnlyClosed.then(() => { throw new Error('Go-only Gateway exited before startup: ' + goOnlyStderr) }),
      ]) as [Buffer]
      const goOnlyAddress = JSON.parse(goOnlyLine.toString()) as { publicAddress: string }
      const goOnlyBase = 'http://' + goOnlyAddress.publicAddress
      expect((await fetch(goOnlyBase + '/missing')).status).toBe(404)
      const goOnlyOptions = await fetch(goOnlyBase + '/users/42', { method: 'OPTIONS' })
      expect(goOnlyOptions.status).toBe(204)
      expect(goOnlyOptions.headers.get('allow')).toBe('GET, HEAD, OPTIONS')
      expect(await goOnlyOptions.text()).toBe('')
      expect((await fetch(goOnlyBase + '/unknown', { method: 'OPTIONS' })).status).toBe(404)
    expect((await fetch(goOnlyBase + '/missing', { method: 'OPTIONS' })).status).toBe(404)
      const goOnlyMethodMismatch = await fetch(goOnlyBase + '/users/42', { method: 'POST' })
      expect(goOnlyMethodMismatch.status).toBe(405)
      expect(goOnlyMethodMismatch.headers.get('allow')).toBe('GET, HEAD')
    } finally {
      goOnly.kill()
      await goOnlyClosed
    }
  } finally {
    child?.kill()
    await closed
    await new Promise<void>((resolve, reject) => node.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 120_000)
