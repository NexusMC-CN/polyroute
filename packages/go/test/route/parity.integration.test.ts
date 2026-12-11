import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { startRuntime } from '../../../node/src/index.js'
import { validateRouteSet } from '../../../core/src/index.js'
import { NODE_TOKEN_HEADER, ROUTE_ID_HEADER, ROUTE_PARAMS_HEADER, encodeRouteId, encodeRouteParams } from '../../../shared/src/index.js'
import { buildGateway, createGoHandlerKey, identifyGateway } from '../../src/gateway/generate.js'

const fixture = fileURLToPath(new URL('../../testdata/mapping-app/', import.meta.url))

it('rejects a more-specific Node route that would be shadowed by a Go parameter route', () => {
  expect(validateRouteSet([
    { id: 'go.users', path: '/users/:id', runtime: 'go', methods: ['GET'], source: 'src/routes/users/[id]/route.go' },
    { id: 'node.user-static', path: '/users/me', runtime: 'node', methods: ['GET'], source: 'src/routes/users/me/route.ts' },
  ])).toContainEqual(expect.objectContaining({
    kind: 'route-collision',
    method: 'GET',
    sources: ['src/routes/users/[id]/route.go', 'src/routes/users/me/route.ts'],
  }))
})
it('selects static paths first and matches Fastify route identity and params', async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'polyroute-go-parity-'))
  const root = join(temporaryRoot, 'app')
  let node: Awaited<ReturnType<typeof startRuntime>> | undefined
  let gateway: ReturnType<typeof spawn> | undefined
  try {
    await cp(fixture, root, { recursive: true })
    const methods = ['GET', 'HEAD', 'OPTIONS', 'POST'] as const
    const definitions = [
      { id: 'static', path: '/users/me', method: 'GET', handlerExport: 'GET' },
      { id: 'dynamic', path: '/users/:id', method: 'GET', handlerExport: 'GET' },
      { id: 'head', path: '/users/me', method: 'HEAD', handlerExport: 'HEAD' },
      { id: 'options', path: '/users/me', method: 'OPTIONS', handlerExport: 'OPTIONS' },
      { id: 'posted', path: '/users/me', method: 'POST', handlerExport: 'POST' },
    ]
    const goRoutes = definitions.map((route) => ({
      ...route,
      source: 'src/routes/users/[id]/route.go',
      sourcePath: 'src/routes/users/[id]/route.go',
      language: 'go' as const,
      runtime: 'go' as const,
      handlerKey: createGoHandlerKey(route.id, route.method),
    }))
    const identity = await identifyGateway(root, goRoutes)
    const manifest = {
      manifestVersion: 1 as const,
      generationId: 'parity-gen',
      gatewayArtifactId: identity.gatewayArtifactId,
      nodeArtifactId: 'parity-node',
      goRegistryId: identity.goRegistryId,
      routes: goRoutes.map(({ sourcePath, handlerExport, ...route }) => route),
    }
    const manifestPath = '.polyroute/build/parity/manifest.json'
    await mkdir(join(root, '.polyroute', 'build', 'parity'), { recursive: true })
    await writeFile(join(root, manifestPath), JSON.stringify(manifest))
    const built = await buildGateway({ projectRoot: root, outputPath: join(root, process.platform === 'win32' ? 'gateway.exe' : 'gateway'), routes: goRoutes, manifest, buildRoot: root })
    const token = 'parity-node-token'
    await mkdir(join(root, '.polyroute', 'build', 'parity', 'node'), { recursive: true })
    await writeFile(join(root, '.polyroute', 'build', 'parity', 'node', 'routes.mjs'), `export function route(request, reply) { return reply.header('x-route-id', request.routeOptions.config.polyrouteRouteId).send({ method: request.method, params: request.params }) }`)
    const nodeManifest = {
      ...manifest,
      routes: definitions.map((route) => ({ id: route.id, path: route.path, method: route.method, source: 'src/routes/example/route.ts', language: 'typescript', runtime: 'node', entry: 'node/routes.mjs', exportName: 'route' })),
    }
    const nodeManifestPath = join(root, '.polyroute', 'build', 'parity', 'node-manifest.json')
    await writeFile(nodeManifestPath, JSON.stringify(nodeManifest))
    node = await startRuntime({ manifestPath: nodeManifestPath, expectedNodeArtifactId: 'parity-node', token })
    const child = spawn(built.executablePath, ['--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0', '--control-addr', '127.0.0.1:0', '--control-token', 'parity-control', '--node-endpoint', node.endpoint, '--node-token', token], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    gateway = child
    const [line] = await Promise.race([once(child.stdout, 'data'), once(child, 'close').then(() => { throw new Error('Gateway exited before startup') })]) as [Buffer]
    const startup = JSON.parse(line.toString().trim()) as { publicAddress: string }
    const base = node.endpoint
    for (const method of methods) {
      const response = await fetch(base + '/users/me', { method, headers: { [NODE_TOKEN_HEADER]: token, [ROUTE_ID_HEADER]: encodeRouteId(method === 'HEAD' ? 'head' : method === 'OPTIONS' ? 'options' : method === 'POST' ? 'posted' : 'static'), [ROUTE_PARAMS_HEADER]: encodeRouteParams({}) } })
      expect(response.headers.get('x-route-id')).toBe(method === 'HEAD' ? 'head' : method === 'OPTIONS' ? 'options' : method === 'POST' ? 'posted' : 'static')
      if (method !== 'HEAD' && method !== 'OPTIONS') expect((await response.json()).params).toEqual({})
    }
    const dynamic = await fetch(base + '/users/42', { headers: { [NODE_TOKEN_HEADER]: token, [ROUTE_ID_HEADER]: encodeRouteId('dynamic'), [ROUTE_PARAMS_HEADER]: encodeRouteParams({ id: '42' }) } })
    expect(dynamic.headers.get('x-route-id')).toBe('dynamic')
    expect(await dynamic.json()).toEqual({ method: 'GET', params: { id: '42' } })
    const publicBase = 'http://' + startup.publicAddress
    for (const [path, decoded] of [['/users/42', '42'], ['/users/%E4%B8%AD', '中'], ['/users/%252F', '%2F']]) {
      expect(await (await fetch(publicBase + path)).text()).toContain('id=' + decoded)
      const shadow = await fetch(base + path, {
        headers: { [NODE_TOKEN_HEADER]: token, [ROUTE_ID_HEADER]: encodeRouteId('dynamic'), [ROUTE_PARAMS_HEADER]: encodeRouteParams({ id: decoded! }) },
      })
      expect(await shadow.json()).toEqual({ method: 'GET', params: { id: decoded } })
    }
    expect(await (await fetch(publicBase + '/users/42', { method: 'HEAD' })).text()).toBe('')
    expect((await fetch(publicBase + '/users/me', { method: 'OPTIONS' })).status).toBe(200)
    expect((await fetch(base + '/users/me/', { headers: { [NODE_TOKEN_HEADER]: token } })).status).toBe(404)
    expect((await fetch(base + '/unknown', { headers: { [NODE_TOKEN_HEADER]: token } })).status).toBe(404)
    expect((await fetch(publicBase + '/users/me/')).status).toBe(404)
    expect((await fetch(publicBase + '/unknown')).status).toBe(404)
    expect((await fetch(publicBase + '/users/%2F')).status).toBe(400)
    const mismatch = await fetch(publicBase + '/users/me', { method: 'DELETE' })
    expect(mismatch.status).toBe(405)
    expect(mismatch.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST')
  } finally {
    gateway?.kill()
    if (gateway) await once(gateway, 'close').catch(() => undefined)
    await node?.runtime.close()
    await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 })
  }
}, 120_000)
