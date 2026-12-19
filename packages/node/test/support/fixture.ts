import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RouteManifest, RuntimeRoute } from '@nexusmc-cn/polyroute-core'
import { NODE_TOKEN_HEADER, ROUTE_ID_HEADER, ROUTE_PARAMS_HEADER, encodeRouteId, encodeRouteParams } from '@nexusmc-cn/polyroute-shared'

export const token = 'test-token-7b0996dce4a630f8'

export function nodeRoute(
  id: string,
  path: string,
  method: RuntimeRoute['method'] = 'GET',
  overrides: Partial<Extract<RuntimeRoute, { runtime: 'node' }>> = {},
): RuntimeRoute {
  return {
    id, path, method, source: 'src/routes/example/route.ts', language: 'typescript',
    runtime: 'node', entry: 'node/handlers.mjs', exportName: 'handler', ...overrides,
  }
}

export function headers(id: string, params: Record<string, string> = {}) {
  return {
    [NODE_TOKEN_HEADER]: token,
    [ROUTE_ID_HEADER]: encodeRouteId(id),
    [ROUTE_PARAMS_HEADER]: encodeRouteParams(params),
  }
}

export async function generation(
  routes: RuntimeRoute[],
  overrides: Partial<RouteManifest> = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'polyroute node '))
  const manifestPath = join(root, 'manifest.json')
  await mkdir(join(root, 'node'))
  await writeFile(join(root, 'node', 'handlers.mjs'), `
export function handler(request, reply) {
  return reply.header('x-executed-handler', 'handler').header('x-request-method', request.method).send({
    method: request.method,
    params: request.params,
    query: request.query,
    routeId: request.routeOptions.config.polyrouteRouteId,
    originalUrl: request.originalUrl,
  })
}
export async function explicitHead(request, reply) {
  reply.header('x-executed-handler', 'explicit-head')
  return request.method
}
export const badHandler = 'not a function'
export function options(request, reply) {
  return reply.header('x-executed-handler', 'options').code(204).send()
}
`)
  await writeFile(manifestPath, JSON.stringify({
    manifestVersion: 1, generationId: 'gen-a', gatewayArtifactId: 'gateway-a',
    nodeArtifactId: 'node-a', goRegistryId: 'registry-a', routes, ...overrides,
  }))
  return {
    root,
    options: { manifestPath, expectedNodeArtifactId: 'node-a', token },
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}
