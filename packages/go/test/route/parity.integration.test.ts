import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { startRuntime } from '../../../node/src/index.js'
import { NODE_TOKEN_HEADER, ROUTE_ID_HEADER, ROUTE_PARAMS_HEADER, encodeRouteId, encodeRouteParams } from '../../../shared/src/index.js'
import { buildGateway, createGoHandlerKey, identifyGateway } from '../../src/gateway/generate.js'

const fixture = fileURLToPath(new URL('../../testdata/mapping-app/', import.meta.url))

it('keeps a Node static route ahead of a Go parameter route for adversarial manifest orders', async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'polyroute-go-specificity-'))
  const root = join(temporaryRoot, 'app')
  try {
    await cp(fixture, root, { recursive: true })
    const id = 'go.users.by-id'
    const goRoute = {
      id, source: 'src/routes/users/[id]/route.go', sourcePath: 'src/routes/users/[id]/route.go',
      path: '/users/:id', method: 'GET', language: 'go' as const, runtime: 'go' as const,
      handlerKey: createGoHandlerKey(id, 'GET'), handlerExport: 'GET',
    }
    const identity = await identifyGateway(root, [goRoute])
    const nodeRoutes = [
      { id: 'node.go-health', source: 'src/routes/health/route.ts', path: '/go-health', method: 'GET', language: 'typescript', runtime: 'node', entry: 'node/routes.mjs', exportName: 'route' },
      { id: 'node.user-static', source: 'src/routes/users/me/route.ts', path: '/users/me', method: 'GET', language: 'typescript', runtime: 'node', entry: 'node/routes.mjs', exportName: 'route' },
    ]
    const goManifestRoute = { id, source: goRoute.source, path: goRoute.path, method: 'GET', language: 'go', runtime: 'go', handlerKey: goRoute.handlerKey }
    const manifestPath = '.polyroute/build/specificity/manifest.json'
    await mkdir(join(root, '.polyroute', 'build', 'specificity', 'node'), { recursive: true })
    await writeFile(join(root, '.polyroute', 'build', 'specificity', 'node', 'routes.mjs'), `export function route(request, reply) { return reply.header('x-selected-route', request.routeOptions.config.polyrouteRouteId).send({ params: request.params }) }`)
    for (const [index, orderedRoutes] of [
      [nodeRoutes[0]!, goManifestRoute, nodeRoutes[1]!],
      [goManifestRoute, nodeRoutes[0]!, nodeRoutes[1]!],
      [nodeRoutes[1]!, goManifestRoute, nodeRoutes[0]!],
    ].entries()) {
      const manifest = {
        manifestVersion: 1 as const,
        generationId: `specificity-${index}`,
        gatewayArtifactId: identity.gatewayArtifactId,
        nodeArtifactId: 'specificity-node',
        goRegistryId: identity.goRegistryId,
        routes: orderedRoutes,
      }
      await writeFile(join(root, manifestPath), JSON.stringify(manifest))
      const shadowManifest = {
        ...manifest,
        routes: nodeRoutes,
      }
      const shadowPath = join(root, '.polyroute', 'build', 'specificity', `node-${index}.json`)
      await writeFile(shadowPath, JSON.stringify(shadowManifest))
      const token = `specificity-token-${index}`
      const node = await startRuntime({ manifestPath: shadowPath, expectedNodeArtifactId: 'specificity-node', token })
      const built = await buildGateway({
        projectRoot: root,
        outputPath: join(root, `gateway-${index}${process.platform === 'win32' ? '.exe' : ''}`),
        routes: [goRoute],
        goModuleDir: '.',
      })
      const child = spawn(built.executablePath, [
        '--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0',
        '--control-addr', '127.0.0.1:0', '--control-token', `control-token-${index}`,
        '--node-endpoint', node.endpoint, '--node-token', token,
      ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
      try {
        const [line] = await Promise.race([once(child.stdout, 'data'), once(child, 'close').then(() => { throw new Error('Gateway exited before startup') })]) as [Buffer]
        const startup = JSON.parse(line.toString().trim()) as { publicAddress: string }
        const response = await fetch(`http://${startup.publicAddress}/users/me`)
        expect(response.headers.get('x-selected-route')).toBe('node.user-static')
        expect(await response.json()).toEqual({ params: {} })
      } finally {
        child.kill()
        await once(child, 'close').catch(() => undefined)
        await node.runtime.close()
      }
    }
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 })
  }
}, 120_000)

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
