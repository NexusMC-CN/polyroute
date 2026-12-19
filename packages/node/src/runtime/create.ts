import { timingSafeEqual } from 'node:crypto'
import { NODE_HTTP_METHODS, assertNodeCatalogMatches, freezeNodeRouteCatalog, freezeNodeConstraints, nodeRouteStructure, type NodeRouteConstraints, type FrozenNodeCatalog, type HttpMethod, type RuntimeRoute } from '@nexusmc-cn/polyroute-core'
import { Readable } from 'node:stream'
import { registerPlugins, type RuntimePlugin } from '@nexusmc-cn/polyroute-plugin'
import fastify, { type FastifyInstance, type FastifyPluginAsync, type FastifyRequest, type RouteOptions } from 'fastify'
import { NODE_MISS_CHALLENGE_HEADER, NODE_MISS_HEADER, NODE_TOKEN_HEADER } from '@nexusmc-cn/polyroute-shared'
import { registerReadiness } from '../health/index.js'
import { loadRoutes } from '../route/load.js'
import { recordRuntimeCatalog } from '../route/catalog.js'
import { installRuntimeBridge } from '../bridge/runtime.js'
import { installStreamShutdown } from './stream.js'
import type { IpcBridgeConnection } from '@nexusmc-cn/polyroute-shared'

type NodeRoute = Extract<RuntimeRoute, { runtime: 'node' }> & {
  language: 'typescript' | 'rescript'
  entry: string
  exportName: string
}
type PlannedRoute = { route: NodeRoute; method: RouteOptions['method'] }
type ManifestRouteRegistration = { method: RouteOptions['method']; url: string; constraints?: NodeRouteConstraints }

export interface RuntimeOptions {
  nodeInstanceId?:string
  routeMode?: 'strict' | 'discover'
  expectedCatalog?: FrozenNodeCatalog
  goBridge?: IpcBridgeConnection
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
  if (registration.embedded && options.routeMode === 'discover') throw new Error('Route discovery requires a managed private Node Runtime')
  if (options.expectedCatalog) assertNodeCatalogMatches(options.expectedCatalog, freezeNodeRouteCatalog({
    catalogVersion: 1, routes: manifest.routes.filter(route => route.runtime === 'node').map(route => ({ method: route.method, path: route.path, ...('constraints' in route && route.constraints ? { constraints: route.constraints } : {}) })),
  }))
  if (options.goBridge) {
    if (options.goBridge.gatewayArtifactId !== manifest.gatewayArtifactId) throw new Error('Go bridge does not match the Node Manifest Gateway artifact')
    await installRuntimeBridge(runtime, options.goBridge, registration.embedded ? undefined : options.nodeInstanceId)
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

  const explicitHead = new Set(manifest.routes
    .filter((route) => route.method === 'HEAD')
    .map((route) => headKey(route.path, 'constraints' in route ? route.constraints : undefined)))
  const runtimeRoutes: PlannedRoute[] = [...routes.keys()].map((route) => ({
    route,
    method: route.method === 'GET' && !explicitHead.has(headKey(route.path)) ? ['GET', 'HEAD'] : route.method,
  }))
  const pluginRoutes = manifest.routes
    .filter((route): route is Extract<RuntimeRoute, { runtime: 'node' }> & { language: 'plugin'; pluginName: string } => route.runtime === 'node' && route.language === 'plugin')
  const expectedNode = runtimeRoutes.map(({ route, method }) => ({ method, url: route.path }))
  const expectedPlugins = pluginRoutes.map((route) => ({
    method: pluginHasHeadOverride(route, pluginRoutes) ? route.method
      : route.method === 'GET' && !explicitHead.has(headKey(route.path, route.constraints)) ? ['GET', 'HEAD'] : route.method,
    url: route.path,
    ...('constraints' in route && route.constraints ? { constraints: route.constraints } : {}),
  }))
  const expected = [...expectedNode, ...expectedPlugins]
  const registered: ManifestRouteRegistration[] = []
  const rootAliases: ManifestRouteRegistration[] = []
  const finalRegistrationChecks: Array<() => void> = []
  const mountPrefix = registration.embedded ? runtime.prefix.replace(/\/$/, '') : ''
  const rootMethods = new Set<string>()
  const routeIds = new Map<string, string>()
  for (const { route, method } of runtimeRoutes) registerRouteIdentity(routeIds, method, route.path, route.id)
  for (const route of pluginRoutes) {
    const methods = route.method === 'GET'
      && !pluginHasHeadOverride(route, pluginRoutes)
      && !explicitHead.has(headKey(route.path, route.constraints))
      ? ['GET', 'HEAD']
      : [route.method]
    for (const method of methods) registerRouteIdentity(routeIds, method, route.path, route.id, route.constraints)
  }
  runtime.addHook('onRoute', (routeOptions) => {
    const routeMethods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method]
    if (routeMethods.includes('HEAD')) {
      // Native generated HEAD routes already carry their own onSend handler.
      // Run after it so it never receives our null payload in place of a body.
      const existing = routeOptions.onSend
      routeOptions.onSend = [...(Array.isArray(existing) ? existing : existing ? [existing] : []), async (request, reply, payload) => {
        return request.method === 'HEAD' ? suppressHeadBody(reply, payload) : payload
      }]
    }
    const constraints = snapshotConstraints(routeOptions.constraints)
    const native = routeOptions as typeof routeOptions & { prefix?: string; routePath?: string }
    {
      const initialUrl = routeOptions.url
      const initialMethod = JSON.stringify(routeOptions.method)
      const initialConstraints = JSON.stringify(constraints)
      const aliasPrefix = (native.routePath === '' || native.routePath === '/') && native.prefix
        ? native.prefix.replace(/\/$/, '') : undefined
      finalRegistrationChecks.push(() => {
        const nativeAlias = aliasPrefix !== undefined && (routeOptions.url === aliasPrefix || routeOptions.url === aliasPrefix + '/')
        if ((!nativeAlias && routeOptions.url !== initialUrl) || JSON.stringify(routeOptions.method) !== initialMethod) {
          throw new Error('A later onRoute hook changed route registration; URL and method mutation is not supported during discovery')
        }
        if (JSON.stringify(snapshotConstraints(routeOptions.constraints)) !== initialConstraints) throw new Error('A later onRoute hook changed route constraints')
      })
    }
    if ((native.routePath === '/' || native.routePath === '') && native.prefix && !registration.embedded) {
      const prefix = native.prefix.replace(/\/$/, '')
      rootAliases.push({ method: routeOptions.method, url: prefix, constraints }, { method: routeOptions.method, url: prefix + '/', constraints })
    }
    const { method } = routeOptions
    if (routeOptions.url === undefined) return
    const url = mountPrefix ? routeOptions.url.slice(mountPrefix.length) || '/' : routeOptions.url
    if (mountPrefix && url === '/') {
      // Fastify exposes both mounted root aliases, including generated HEAD routes.
      const methods = (Array.isArray(method) ? method : [method]).filter(item => !rootMethods.has(routeKey({ method: item, url, constraints })))
      for (const item of methods) rootMethods.add(routeKey({ method: item, url, constraints }))
      if (methods.length > 0) registered.push({ method: methods, url, constraints })
    } else registered.push({ method, url, constraints })
    const ids = (Array.isArray(method) ? method : [method])
      .map((item) => routeIds.get(routeKey({ method: item, url, constraints })))
      .filter((id): id is string => id !== undefined)
    if (new Set(ids).size > 1) {
      throw new Error(`Fastify route ${method} ${url} maps to multiple Manifest Route IDs`)
    }
    const id = ids[0]
    if (id !== undefined) {
      routeOptions.config = { ...routeOptions.config, polyrouteRouteId: id }
    }
  })

  if (!registration.embedded) registerReadiness(runtime, { generationId: manifest.generationId, nodeArtifactId: manifest.nodeArtifactId, ...(options.nodeInstanceId?{nodeInstanceId:options.nodeInstanceId}:{}) })
  registerPlugins(runtime, options.plugins ?? [])
  if (registration.markRouterMiss) {
    runtime.after((error) => {
      if (error) throw error
      try {
        runtime.setNotFoundHandler(async (request, reply) => {
          const url = normalizeRoutingUrl(request.url)
          const version = request.headers['accept-version']
          const constraints = { host: request.host, version: typeof version === 'string' ? version : undefined }
          const requestedMethod = request.method.toUpperCase() as HttpMethod
          if (NODE_HTTP_METHODS.includes(requestedMethod)
            && runtime.findRoute({ method: requestedMethod, url, constraints }) !== null) {
            return reply.code(404).send({ code: 'POLYROUTE_NOT_FOUND' })
          }

          const allowed = NODE_HTTP_METHODS.filter((method) => runtime.findRoute({ method, url, constraints }) !== null)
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
  runtime.addHook('onReady', async () => {
    for (const check of finalRegistrationChecks) check()
    if (!options.expectedCatalog && options.routeMode !== 'discover') { assertRegisteredRoutes(expected, registered); return }
    const actual = registered.flatMap(({ method, url, constraints }) => (Array.isArray(method) ? method : [method]).map(item => ({ method: item, path: url, ...(constraints ? { constraints } : {}) })))
    const present = new Set(actual.map(route => routeKey({ method: route.method, url: route.path, constraints: route.constraints })))
    // Fastify omits onRoute for an internal GET prefix-root alias. Confirm
    // candidate aliases with its native exact-route API after boot.
    for (const alias of rootAliases) for (const method of Array.isArray(alias.method) ? alias.method : [alias.method]) {
      const key = routeKey({ method, url: alias.url, constraints: alias.constraints })
      if (!present.has(key) && runtime.hasRoute({ method: method as HttpMethod, url: alias.url, constraints: restoreConstraints(alias.constraints) })) {
        actual.push({ method, path: alias.url, ...(alias.constraints ? { constraints: alias.constraints } : {}) }); present.add(key)
      }
    }
    const catalog = recordRuntimeCatalog(runtime, { catalogVersion: 1, routes: actual })
    if (options.expectedCatalog) assertNodeCatalogMatches(options.expectedCatalog, catalog)
  })
}

function pluginHasHeadOverride(
  route: Extract<RuntimeRoute, { runtime: 'node' }> & { language: 'plugin'; pluginName: string },
  plugins: readonly (Extract<RuntimeRoute, { runtime: 'node' }> & { language: 'plugin'; pluginName: string })[],
): boolean {
  const trimTrailingSlash = (path: string) => path.length > 1 ? path.replace(/\/$/, '') : path
  return plugins.some((candidate) => candidate.pluginName === route.pluginName
    && JSON.stringify(candidate.constraints) === JSON.stringify(route.constraints)
    && candidate.method === 'HEAD'
    && trimTrailingSlash(candidate.path) === trimTrailingSlash(route.path))
}

/** Start a private loopback Fastify instance for the Node Runtime child. */
export async function createRuntime(options: RuntimeOptions): Promise<FastifyInstance> {
  const runtime = fastify({
    trustProxy: 'loopback',
    rewriteUrl: (request) => normalizeRoutingUrl(request.url ?? ''),
    // The transport already bounds the URL. Avoid a shorter limit than the Gateway for params.
    routerOptions: { maxParamLength: Number.MAX_SAFE_INTEGER },
  })
  installStreamShutdown(runtime)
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

function registerRouteIdentity(ids: Map<string, string>, method: RouteOptions['method'], url: string, id: string, constraints?: NodeRouteConstraints) {
  const methods = Array.isArray(method) ? method : [method]
  for (const item of methods) ids.set(routeKey({ method: item, url, constraints }), id)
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
  return routes.flatMap(({ method, url, constraints }) => {
    const methods = Array.isArray(method) ? method : [method]
    return methods.map((item) => routeKey({ method: item, url, constraints }))
  })
}

function routeKey(route: ManifestRouteRegistration): string {
  const methods = Array.isArray(route.method) ? [...route.method].sort() : [route.method]
  return JSON.stringify([methods, route.url, freezeNodeConstraints(route.constraints)])
}

function snapshotConstraints(value: RouteOptions['constraints']): Readonly<NodeRouteConstraints> | undefined {
  if (!value) return undefined
  const host = value.host
  return freezeNodeConstraints({ ...value, ...(host instanceof RegExp ? { host: { source: host.source, flags: host.flags } } : {}) })
}

function restoreConstraints(value?: NodeRouteConstraints): RouteOptions['constraints'] {
  if (!value) return undefined
  const host = value.host
  return { ...value, ...(host && typeof host === 'object' ? { host: new RegExp(host.source, host.flags) } : {}) } as RouteOptions['constraints']
}

function formatRouteKey(key: string): string {
  const [method, url] = JSON.parse(key) as [string | string[], string]
  return `${Array.isArray(method) ? method.join(',') : method} ${url}`
}

function structuralPath(path: string): string {
  return nodeRouteStructure(path)
}

function headKey(path: string, constraints?: NodeRouteConstraints): string {
  return JSON.stringify([structuralPath(path), freezeNodeConstraints(constraints)])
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
