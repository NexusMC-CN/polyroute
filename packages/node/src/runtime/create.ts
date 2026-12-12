import { timingSafeEqual } from 'node:crypto'
import { HTTP_METHODS, type HttpMethod, type RuntimeRoute } from '@nexusmc/polyroute-core'
import { Readable } from 'node:stream'
import { registerPlugins, type RuntimePlugin } from '@nexusmc/polyroute-plugin'
import fastify, { type FastifyInstance, type FastifyPluginAsync, type FastifyRequest, type RouteOptions } from 'fastify'
import { NODE_MISS_CHALLENGE_HEADER, NODE_MISS_HEADER, NODE_TOKEN_HEADER } from '@nexusmc/polyroute-shared'
import { registerReadiness } from '../health/index.js'
import { loadRoutes } from '../route/load.js'
import { installRuntimeBridge } from '../bridge/runtime.js'
import type { GoBridgeConnection } from '@nexusmc/polyroute-shared'

type NodeRoute = Extract<RuntimeRoute, { runtime: 'node' }> & {
  language: 'typescript' | 'rescript'
  entry: string
  exportName: string
}
type PlannedRoute = { route: NodeRoute; method: RouteOptions['method'] }
type ManifestRouteRegistration = { method: RouteOptions['method']; url: string }

export interface RuntimeOptions {
  goBridge?: GoBridgeConnection
  manifestPath: string
  expectedNodeArtifactId?: string
  token?: string
  plugins?: readonly RuntimePlugin[]
}

export interface RuntimeRegistrationOptions {
  markRouterMiss?: boolean
  embedded?: boolean
}

export type PolyRouteOptions = Omit<RuntimeOptions, 'token'> & { token?: string }
export const polyroute: FastifyPluginAsync<PolyRouteOptions> = async function polyroute(app, options) {
  await registerRuntimeRoutes(app, options, { embedded: true })
}

/** Mount the Manifest routes into an existing Fastify scope without taking over its listener. */
export async function registerRuntimeRoutes(
  runtime: FastifyInstance,
  options: RuntimeOptions,
  registration: RuntimeRegistrationOptions = {},
): Promise<void> {
  const token = typeof options.token === 'string' && options.token.trim().length > 0
    ? Buffer.from(options.token)
    : undefined
  if (!token && !registration.embedded) {
    throw new Error('Node runtime requires a startup token')
  }
  const { manifest, routes } = await loadRoutes(options.manifestPath, options.expectedNodeArtifactId)
  if (options.goBridge) {
    if (options.goBridge.gatewayArtifactId !== manifest.gatewayArtifactId) throw new Error('Go bridge does not match the Node Manifest Gateway artifact')
    installRuntimeBridge(runtime, options.goBridge)
  }
  const missChallenges = new WeakMap<FastifyRequest, string>()
  runtime.addHook('onRequest', async (request, reply) => {
    if (token) {
      const supplied = request.headers[NODE_TOKEN_HEADER]
      if (typeof supplied !== 'string' || !matchesToken(supplied, token)) {
        return reply.code(401).send({ code: 'POLYROUTE_UNAUTHORIZED' })
      }
      const challenge = request.headers[NODE_MISS_CHALLENGE_HEADER]
      if (typeof challenge === 'string' && /^[a-f0-9]{64}$/.test(challenge)) {
        missChallenges.set(request, challenge)
      }
    }
    delete request.headers[NODE_MISS_CHALLENGE_HEADER]
    delete request.raw.headers[NODE_MISS_CHALLENGE_HEADER]
    for (let index = request.raw.rawHeaders.length - 2; index >= 0; index -= 2) {
      if (request.raw.rawHeaders[index]!.toLowerCase() === NODE_MISS_CHALLENGE_HEADER) {
        request.raw.rawHeaders.splice(index, 2)
      }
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
  const pluginRoutes = manifest.routes
    .filter((route): route is Extract<RuntimeRoute, { runtime: 'node' }> & { language: 'plugin'; pluginName: string } => route.runtime === 'node' && route.language === 'plugin')
  const expectedNode = runtimeRoutes.map(({ route, method }) => ({ method, url: route.path }))
  const expectedPlugins = pluginRoutes.map((route) => ({
    method: pluginHasHeadOverride(route, pluginRoutes) ? route.method
      : route.method === 'GET' && !explicitHead.has(structuralPath(route.path)) ? ['GET', 'HEAD'] : route.method,
    url: route.path,
  }))
  const expected = [...expectedNode, ...expectedPlugins]
  const registered: ManifestRouteRegistration[] = []
  const mountPrefix = registration.embedded ? runtime.prefix.replace(/\/$/, '') : ''
  const rootMethods = new Set<string>()
  const routeIds = new Map<string, string>()
  for (const { route, method } of runtimeRoutes) registerRouteIdentity(routeIds, method, route.path, route.id)
  for (const route of pluginRoutes) {
    const methods = route.method === 'GET'
      && !pluginHasHeadOverride(route, pluginRoutes)
      && !explicitHead.has(structuralPath(route.path))
      ? ['GET', 'HEAD']
      : [route.method]
    for (const method of methods) registerRouteIdentity(routeIds, method, route.path, route.id)
  }
  runtime.addHook('onRoute', (routeOptions) => {
    const { method } = routeOptions
    if (routeOptions.url === undefined) return
    const url = mountPrefix ? routeOptions.url.slice(mountPrefix.length) || '/' : routeOptions.url
    if (mountPrefix && url === '/') {
      // Fastify exposes both mounted root aliases, including generated HEAD routes.
      const methods = (Array.isArray(method) ? method : [method]).filter(item => !rootMethods.has(item))
      for (const item of methods) rootMethods.add(item)
      if (methods.length > 0) registered.push({ method: methods, url })
    } else registered.push({ method, url })
    const ids = (Array.isArray(method) ? method : [method])
      .map((item) => routeIds.get(routeKey({ method: item, url })))
      .filter((id): id is string => id !== undefined)
    if (new Set(ids).size > 1) {
      throw new Error(`Fastify route ${method} ${url} maps to multiple Manifest Route IDs`)
    }
    const id = ids[0]
    if (id !== undefined) {
      routeOptions.config = { ...routeOptions.config, polyrouteRouteId: id }
    }
  })

  if (!registration.embedded) registerReadiness(runtime, { generationId: manifest.generationId, nodeArtifactId: manifest.nodeArtifactId })
  registerPlugins(runtime, options.plugins ?? [])
  if (registration.markRouterMiss) {
    runtime.after((error) => {
      if (error) throw error
      try {
        runtime.setNotFoundHandler(async (request, reply) => {
          const url = request.url
          const requestedMethod = request.method.toUpperCase() as HttpMethod
          if (HTTP_METHODS.includes(requestedMethod)
            && runtime.findRoute({ method: requestedMethod, url }) !== null) {
            return reply.code(404).send({ code: 'POLYROUTE_NOT_FOUND' })
          }

          const allowed = HTTP_METHODS.filter((method) => runtime.findRoute({ method, url }) !== null)
          const missMarker = missChallenges.get(request) ?? '1'
          if (allowed.length === 0) {
            return reply.header(NODE_MISS_HEADER, missMarker).code(404).send({ code: 'POLYROUTE_NOT_FOUND' })
          }
          if (allowed.includes('GET') && !allowed.includes('HEAD')) allowed.push('HEAD')
          allowed.sort()
          return reply.header(NODE_MISS_HEADER, missMarker)
            .header('allow', allowed.join(', '))
            .code(405)
            .send({ code: 'POLYROUTE_METHOD_NOT_ALLOWED' })
        })
      } catch (cause) {
        if (!(cause instanceof Error) || !/not found handler already set/i.test(cause.message)) throw cause
      }
    })
  }
  for (const { route, method } of runtimeRoutes) {
    runtime.route({
      method,
      url: route.path,
      exposeHeadRoute: false,
      config: { polyrouteRouteId: route.id },
      handler: routes.get(route)!,
    })
  }
  runtime.addHook('onReady', async () => assertRegisteredRoutes(expected, registered))
}

function pluginHasHeadOverride(
  route: Extract<RuntimeRoute, { runtime: 'node' }> & { language: 'plugin'; pluginName: string },
  plugins: readonly (Extract<RuntimeRoute, { runtime: 'node' }> & { language: 'plugin'; pluginName: string })[],
): boolean {
  const trimTrailingSlash = (path: string) => path.length > 1 ? path.replace(/\/$/, '') : path
  return plugins.some((candidate) => candidate.pluginName === route.pluginName
    && candidate.method === 'HEAD'
    && trimTrailingSlash(candidate.path) === trimTrailingSlash(route.path))
}

/** Start a private loopback Fastify instance for the Node Runtime child. */
export async function createRuntime(options: RuntimeOptions): Promise<FastifyInstance> {
  const runtime = fastify({
    rewriteUrl: (request) => normalizeRoutingUrl(request.url ?? ''),
    // The transport already bounds the URL. Avoid a shorter limit than the Gateway for params.
    routerOptions: { maxParamLength: Number.MAX_SAFE_INTEGER },
  })
  try {
    await registerRuntimeRoutes(runtime, options, { markRouterMiss: true })
    await runtime.ready()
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

function registerRouteIdentity(ids: Map<string, string>, method: RouteOptions['method'], url: string, id: string) {
  const methods = Array.isArray(method) ? method : [method]
  for (const item of methods) ids.set(routeKey({ method: item, url }), id)
}

function assertRegisteredRoutes(expected: readonly ManifestRouteRegistration[], actual: readonly ManifestRouteRegistration[]) {
  const expectedKeys = expandRouteRegistrations(expected).sort()
  const actualKeys = expandRouteRegistrations(actual).sort()
  if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
    const actualCounts = countKeys(actualKeys)
    const expectedCounts = countKeys(expectedKeys)
    const unexpected = [...actualCounts]
      .filter(([key, count]) => count > (expectedCounts.get(key) ?? 0))
      .map(([key, count]) => `unexpected ${formatRouteKey(key)}${count > 1 ? ` (${count})` : ''}`)
    const missing = [...expectedCounts]
      .filter(([key, count]) => count > (actualCounts.get(key) ?? 0))
      .map(([key, count]) => `missing ${formatRouteKey(key)}${count > 1 ? ` (${count})` : ''}`)
    const details = [...unexpected, ...missing]
    throw new Error(`Fastify routes do not match the Node Manifest${details.length ? `: ${details.join('; ')}` : ''}`)
  }
}

function countKeys(keys: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  return counts
}

function expandRouteRegistrations(routes: readonly ManifestRouteRegistration[]): string[] {
  return routes.flatMap(({ method, url }) => {
    const methods = Array.isArray(method) ? method : [method]
    return methods.map((item) => routeKey({ method: item, url }))
  })
}

function routeKey(route: { method: RouteOptions['method']; url: string }): string {
  const methods = Array.isArray(route.method) ? [...route.method].sort() : [route.method]
  return JSON.stringify([methods, route.url])
}

function formatRouteKey(key: string): string {
  const [method, url] = JSON.parse(key) as [string | string[], string]
  return `${Array.isArray(method) ? method.join(',') : method} ${url}`
}

function structuralPath(path: string): string {
  return path.replace(/\/:([^/]+)/g, '/:')
}

function matchesToken(supplied: string, token: Buffer): boolean {
  const bytes = Buffer.from(supplied)
  return bytes.length === token.length && timingSafeEqual(bytes, token)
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

async function suppressHeadBody(reply: import('fastify').FastifyReply, payload: unknown) {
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
