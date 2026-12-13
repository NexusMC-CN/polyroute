import type { RuntimeRoute } from './manifest.js'
import { NODE_HTTP_METHODS, validateRouteSet, type HttpMethod } from './conflict.js'
import { parseRoutePattern } from './path.js'
import { assertUniqueRouteIds, deriveRouteId, normalizeSourcePath } from './id.js'
import { createHash } from 'node:crypto'
import { deriveNodeArtifactId } from '../artifact/id.js'
import { freezeNodeConstraints, validateNodeRoutePath, nodeRouteStructure, type NodeRouteConstraints } from './native.js'
export interface FrozenNodeCatalog { catalogVersion: 1; routes: readonly { method: HttpMethod; path: string; constraints?: NodeRouteConstraints }[] }

const key = (method: string, path: string, constraints?: NodeRouteConstraints) => JSON.stringify([method, path, freezeNodeConstraints(constraints)])
export function freezeNodeRouteCatalog(value: unknown): FrozenNodeCatalog {
  const input = value as FrozenNodeCatalog | null
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.catalogVersion !== 1
    || Object.keys(input).some(name => !['catalogVersion', 'routes'].includes(name))
    || !Array.isArray(input.routes) || input.routes.length > 10000) throw new Error('Invalid Node route catalog')
  const seen = new Set<string>()
  const routes = input.routes.map(route => {
    if (!route || typeof route !== 'object' || Array.isArray(route)
      || Object.keys(route).some(name => !['method', 'path', 'constraints'].includes(name))
      || !NODE_HTTP_METHODS.includes(route.method) || typeof route.path !== 'string') throw new Error('Invalid Node route catalog entry')
    if (route.path === '*' && route.method !== 'OPTIONS') throw new Error('Native star routes are supported only for Node OPTIONS')
    validateNodeRoutePath(route.path)
    const constraints = freezeNodeConstraints(route.constraints)
    const identity = key(route.method, route.path, constraints)
    if (seen.has(identity)) throw new Error('Duplicate Node route catalog entry: ' + identity)
    seen.add(identity)
    return Object.freeze({ method: route.method, path: route.path, ...(constraints ? { constraints } : {}) })
  }).sort((a, b) => key(a.method, a.path, a.constraints).localeCompare(key(b.method, b.path, b.constraints), 'en'))
  const result = { catalogVersion: 1 as const, routes: Object.freeze(routes) }
  if (Buffer.byteLength(JSON.stringify(result)) > 1048576) throw new Error('Node route catalog exceeds size limit')
  return Object.freeze(result)
}

export function deriveDiscoveredRouteId(namespace: string, path: string, constraints?: NodeRouteConstraints): string {
  validateNodeRoutePath(path)
  const frozen = freezeNodeConstraints(constraints)
  return deriveRouteId({ namespace, language: 'plugin', sourceFile: 'node/catalog/' + createHash('sha256').update(frozen ? JSON.stringify([path, frozen]) : path).digest('hex') + '.json' })
}

/** Native Go registrations have source and URL identity, independent of method/order. */
export function deriveRegisteredGoRouteId(namespace: string, source: string, path: string): string {
  parseRoutePattern(path)
  const identity = JSON.stringify([normalizeSourcePath(source), path])
  return deriveRouteId({ namespace, language: 'go', sourceFile: 'go/catalog/' + createHash('sha256').update(identity).digest('hex') + '.json' })
}

export function materializeNodeRouteCatalog(namespace: string, known: readonly RuntimeRoute[], value: FrozenNodeCatalog): RuntimeRoute[] {
  const catalog = freezeNodeRouteCatalog(value)
  const expected = new Map<string, RuntimeRoute>()
  const headKey = (route: RuntimeRoute) => key('HEAD', nodeRouteStructure(route.path), 'constraints' in route ? route.constraints : undefined)
  const heads = new Set(known.filter(route => route.method === 'HEAD').map(headKey))
  for (const route of known.filter(route => route.runtime === 'node')) {
    expected.set(key(route.method, route.path, 'constraints' in route ? route.constraints : undefined), route)
    if (route.method === 'GET' && !heads.has(headKey(route))) expected.set(key('HEAD', route.path, 'constraints' in route ? route.constraints : undefined), { ...route, method: 'HEAD' })
  }
  const observed = new Set(catalog.routes.map(route => key(route.method, route.path, route.constraints)))
  for (const route of known.filter(route => route.runtime === 'node')) {
    if (!observed.has(key(route.method, route.path, 'constraints' in route ? route.constraints : undefined))) throw new Error('Missing declared Node route: ' + route.method + ' ' + route.path)
  }
  const routes: RuntimeRoute[] = [
    ...known.filter(route => route.runtime === 'go'),
    ...catalog.routes.map(({ method, path, constraints }): RuntimeRoute => expected.get(key(method, path, constraints)) ?? {
      id: deriveDiscoveredRouteId(namespace, path, constraints), source: 'node/catalog.json', runtime: 'node', language: 'plugin', pluginName: '__polyroute_native__', method, path,
      ...(constraints ? { constraints } : {}),
    }),
  ]
  assertUniqueRouteIds(routes.map(route => ({ id: route.id, sourceFile: route.source, language: route.language })))
  const conflict = validateRouteSet(routes.map(route => ({ ...route, methods: [route.method] })))[0]
  if (conflict) throw new Error('Discovered route collision: ' + conflict.method + ' ' + conflict.canonicalPath + ' between ' + conflict.sources.join(' and '))
  return routes
}

export function assertNodeCatalogMatches(expected: FrozenNodeCatalog, actual: FrozenNodeCatalog): void {
  if (JSON.stringify(freezeNodeRouteCatalog(expected)) !== JSON.stringify(freezeNodeRouteCatalog(actual))) throw new Error('Actual Fastify routes do not match the frozen Node catalog')
}

export function deriveDiscoveredNodeArtifactId(base: string, catalog: FrozenNodeCatalog): string {
  return deriveNodeArtifactId({ sourceDigest: base, artifactDigest: createHash('sha256').update(JSON.stringify(freezeNodeRouteCatalog(catalog))).digest('hex'),
    configDigest: 'node-route-catalog-v1', lockfileDigest: '', toolchainVersion: '' })
}
