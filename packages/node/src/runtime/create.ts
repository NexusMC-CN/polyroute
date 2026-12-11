import { timingSafeEqual } from 'node:crypto'
import type { RuntimeRoute } from '@nexusmc/polyroute-core'
import { Readable } from 'node:stream'
import { registerPlugins, type ManifestRouteRegistration, type PolyRoutePlugin } from '@nexusmc/polyroute-plugin'
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest, type RouteOptions } from 'fastify'
import {
  NODE_TOKEN_HEADER,
  ROUTE_ID_HEADER,
  ROUTE_PARAMS_HEADER,
  parseRouteId,
  parseRouteParams,
  type RouteParams,
} from '@nexusmc/polyroute-shared'
import { hasRouteMetadata, registerReadiness } from '../health/index.js'
import { loadRoutes } from '../route/load.js'

type NodeRoute = Extract<RuntimeRoute, { runtime: 'node' }>
type PlannedRoute = { route: NodeRoute; method: RouteOptions['method'] }

export interface RuntimeOptions {
  manifestPath: string
  expectedNodeArtifactId: string
  token: string
  plugins?: readonly PolyRoutePlugin[]
}

/** Load a complete generation and register its Node routes before serving requests. */
export async function createRuntime(options: RuntimeOptions): Promise<FastifyInstance> {
  if (typeof options.token !== 'string' || options.token.trim().length === 0) {
    throw new Error('Node runtime requires a startup token')
  }
  const token = Buffer.from(options.token)
  const { manifest, routes } = await loadRoutes(options.manifestPath, options.expectedNodeArtifactId)
  const runtime = fastify({
    exposeHeadRoutes: false,
    rewriteUrl: (request) => normalizeRoutingUrl(request.url ?? ''),
    // The transport already bounds the URL. Avoid a shorter limit than the Gateway for params.
    routerOptions: { maxParamLength: Number.MAX_SAFE_INTEGER },
  })
  runtime.addHook('onRequest', async (request, reply) => {
    const supplied = request.headers[NODE_TOKEN_HEADER]
    if (typeof supplied !== 'string' || !matchesToken(supplied, token)) {
      return reply.code(401).send({ code: 'POLYROUTE_UNAUTHORIZED' })
    }

    const originalUrl = request.originalUrl
    if (!validPath(originalUrl)) return reply.code(400).send({ code: 'POLYROUTE_INVALID_PATH' })
    request.raw.url = originalUrl
  })
  runtime.addHook('onSend', async (request, reply, payload) => {
    if (request.method === 'HEAD') return suppressHeadBody(reply, payload)
    return payload
  })

  const explicitHead = new Set(manifest.routes
    .filter((route) => route.method === 'HEAD')
    .map((route) => structuralPath(route.path)))

  const runtimeRoutes: PlannedRoute[] = [...routes.keys()].map((route) => ({
    route,
    method: route.method === 'GET' && !explicitHead.has(structuralPath(route.path)) ? ['GET', 'HEAD'] : route.method,
  }))

  const registeredRuntimeRoutes: ManifestRouteRegistration[] = []
  runtime.addHook('onRoute', ({ method, url }) => {
    if (url !== undefined) registeredRuntimeRoutes.push({ method, url })
  })

  try {
    registerReadiness(runtime, { generationId: manifest.generationId, nodeArtifactId: manifest.nodeArtifactId })
    runtime.addHook('onRequest', async (request, reply) => {
      const { polyrouteRouteId: actual } = request.routeOptions.config as { polyrouteRouteId?: string }
      if (actual === undefined && !hasRouteMetadata(request)) {
        return reply.code(404).send({ code: 'POLYROUTE_NOT_FOUND' })
      }

      const expected = readExpectedId(request)
      if (actual === undefined || expected !== actual || !sameParams(request)) {
        return sendMismatch(reply, expected, actual ?? null)
      }
    })
    await registerPlugins(runtime, options.plugins ?? [], runtimeRoutes.map(({ route, method }) => ({ method, url: route.path })))
    for (const { route, method } of runtimeRoutes) {
      runtime.route({
        method,
        url: route.path,
        config: { polyrouteRouteId: route.id },
        handler: routes.get(route)!,
      })
    }
    await runtime.ready()
    assertRegisteredRoutes(runtimeRoutes.map(({ route, method }) => ({ method, url: route.path })), registeredRuntimeRoutes)
  } catch (error) {
    await runtime.close()
    throw error
  }
  return runtime
}

export async function startRuntime(options: RuntimeOptions): Promise<{ runtime: FastifyInstance; endpoint: string }> {
  const runtime = await createRuntime(options)
  try {
    const endpoint = await runtime.listen({ host: '127.0.0.1', port: 0 })
    return { runtime, endpoint }
  } catch (error) {
    await runtime.close()
    throw error
  }
}

function assertRegisteredRoutes(expected: readonly ManifestRouteRegistration[], actual: readonly ManifestRouteRegistration[]) {
  const expectedKeys = expected.map(routeKey).sort()
  const actualKeys = actual.map(routeKey).sort()
  if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
    throw new Error('Fastify routes do not match the Node Manifest')
  }
}

function routeKey(route: ManifestRouteRegistration): string {
  const methods = Array.isArray(route.method) ? [...route.method] : [route.method]
  methods.sort()
  return JSON.stringify([methods, route.url])
}

function structuralPath(path: string): string {
  return path.replace(/\/:[^/]+/g, '/:')
}

function matchesToken(supplied: string, token: Buffer): boolean {
  const bytes = Buffer.from(supplied)
  return bytes.length === token.length && timingSafeEqual(bytes, token)
}

function readExpectedId(request: FastifyRequest): string | null {
  try {
    return parseRouteId(request.headers[ROUTE_ID_HEADER])
  } catch {
    return null
  }
}

function sameParams(request: FastifyRequest): boolean {
  let expected: RouteParams
  try {
    expected = parseRouteParams(request.headers[ROUTE_PARAMS_HEADER])
  } catch {
    return false
  }
  const actual = request.params as RouteParams
  const names = Object.keys(expected)
  return names.length === Object.keys(actual).length
    && names.every((name) => Object.hasOwn(actual, name) && actual[name] === expected[name])
}

function sendMismatch(reply: FastifyReply, expectedRouteId: string | null, actualRouteId: string | null) {
  return reply.code(502).send({ code: 'POLYROUTE_ROUTE_MISMATCH', expectedRouteId, actualRouteId })
}

function splitUrl(url: string): [path: string, search: string] {
  const delimiter = url.indexOf('?')
  return delimiter < 0 ? [url, ''] : [url.slice(0, delimiter), url.slice(delimiter)]
}

function normalizeRoutingUrl(url: string): string {
  const [path, search] = splitUrl(url)
  // Fastify decodes these characters in params but preserves them in static path matching.
  // They are legal in static segments and safe to present as literals to the router.
  return path.replace(/%(?:24|26|2b|2c|3b|3d|40)/gi, (encoded) => decodeURIComponent(encoded)) + search
}

function validPath(url: string): boolean {
  const [path] = splitUrl(url)
  if (!path.startsWith('/')) return false
  try {
    return path.split('/').every((segment) => {
      const decoded = decodeURIComponent(segment)
      return decoded !== '.' && decoded !== '..' && !decoded.includes('/') && !decoded.includes('\\')
    })
  } catch {
    return false
  }
}

async function suppressHeadBody(reply: FastifyReply, payload: unknown) {
  if (payload instanceof Readable) {
    payload.destroy()
  } else if (payload instanceof ReadableStream) {
    await payload.cancel()
  } else if (payload instanceof Response) {
    await payload.body?.cancel()
    return new Response(null, payload)
  } else if (!reply.hasHeader('content-length') && (typeof payload === 'string' || Buffer.isBuffer(payload))) {
    reply.header('content-length', Buffer.byteLength(payload))
  }
  return null
}
