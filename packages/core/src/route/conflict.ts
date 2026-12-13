import { parseRoutePattern, type ParsedRoutePattern, type RoutePatternSegment } from './path.js'
import { freezeNodeConstraints, nodeRouteEnvelope, type NodeRouteConstraints } from './native.js'
import { METHODS } from 'node:http'

export const HTTP_METHODS = Object.freeze(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const)
export const NODE_HTTP_METHODS: readonly string[] = Object.freeze(METHODS.filter(method => method !== 'CONNECT'))
export type HttpMethod = (typeof HTTP_METHODS)[number] | (string & {})

export interface RouteRegistration {
  id: string
  /** Canonical URL pattern, for example /users/:id or /assets/*. */
  path: string
  methods: readonly HttpMethod[]
  /** Non-empty project-relative source path required for build diagnostics. */
  source: string
  /** Runtime ownership is optional for compatibility with legacy callers. */
  runtime?: 'go' | 'node'
  constraints?: NodeRouteConstraints
}

export interface RouteConflict {
  kind: 'route-collision' | 'duplicate-method'
  method: HttpMethod
  /** Parameter names are replaced with :param; case and trailing slash are retained. */
  canonicalPath: string
  sources: [string, string]
  routeIds: [string, string]
}

function canonicalPath(pattern: ParsedRoutePattern): string {
  if (pattern.path === '*') return '*'
  const path = '/' + pattern.segments.map((segment) => {
    if (segment.kind === 'static') return segment.value
    if (segment.kind === 'param') return ':param'
    return '*'
  }).join('/')
  return path + (pattern.trailingSlash ? '/' : '')
}

export function compareRouteSpecificity(left: { path: string }, right: { path: string }): number {
  const a = parseRoutePattern(left.path)
  const b = parseRoutePattern(right.path)
  const length = Math.min(a.segments.length, b.segments.length)
  for (let index = 0; index < length; index++) {
    const first = a.segments[index]!
    const second = b.segments[index]!
    if (first.kind !== second.kind) {
      const rank = { static: 0, param: 1, wildcard: 2 } as const
      return rank[first.kind] - rank[second.kind]
    }
    if (first.kind === 'static' && second.kind === 'static' && first.value !== second.value) {
      return first.value < second.value ? -1 : 1
    }
  }
  if (a.segments.length !== b.segments.length) return b.segments.length - a.segments.length
  if (a.trailingSlash !== b.trailingSlash) return a.trailingSlash ? 1 : -1
  return 0
}

function fixedLength(pattern: ParsedRoutePattern): number {
  return pattern.segments.at(-1)?.kind === 'wildcard' ? pattern.segments.length - 1 : pattern.segments.length
}

function compatibleSegments(left: RoutePatternSegment, right: RoutePatternSegment): boolean {
  return left.kind !== 'static' || right.kind !== 'static' || left.value === right.value
}

function patternsIntersect(left: ParsedRoutePattern, right: ParsedRoutePattern): boolean {
  if (left.path === '*' || right.path === '*') return true
  const leftWildcard = left.segments.at(-1)?.kind === 'wildcard'
  const rightWildcard = right.segments.at(-1)?.kind === 'wildcard'
  if (!leftWildcard && !rightWildcard) {
    return left.trailingSlash === right.trailingSlash && left.segments.length === right.segments.length
      && left.segments.every((segment, index) => compatibleSegments(segment, right.segments[index]!))
  }
  if (!leftWildcard && left.segments.length <= fixedLength(right)) return false
  if (!rightWildcard && right.segments.length <= fixedLength(left)) return false
  const overlapLength = Math.min(fixedLength(left), fixedLength(right))
  for (let index = 0; index < overlapLength; index++) {
    if (!compatibleSegments(left.segments[index]!, right.segments[index]!)) return false
  }
  return true
}

function patternIsSubset(candidate: ParsedRoutePattern, container: ParsedRoutePattern): boolean {
  if (container.path === '*') return true
  if (candidate.path === '*') return false
  const containerWildcard = container.segments.at(-1)?.kind === 'wildcard'
  const candidateWildcard = candidate.segments.at(-1)?.kind === 'wildcard'
  if (!containerWildcard) {
    if (candidateWildcard || candidate.trailingSlash !== container.trailingSlash
      || candidate.segments.length !== container.segments.length) return false
    return candidate.segments.every((segment, index) => {
      const expected = container.segments[index]!
      return expected.kind !== 'static' || (segment.kind === 'static' && segment.value === expected.value)
    })
  }
  const containerPrefix = fixedLength(container)
  if (candidateWildcard) {
    if (fixedLength(candidate) < containerPrefix) return false
  } else if (candidate.segments.length <= containerPrefix) return false
  return container.segments.slice(0, containerPrefix).every((expected, index) => {
    const actual = candidate.segments[index]!
    return expected.kind !== 'static' || (actual.kind === 'static' && actual.value === expected.value)
  })
}

function effectiveMethods(methods: readonly HttpMethod[]): Set<HttpMethod> {
  const result = new Set(methods)
  if (result.has('GET')) result.add('HEAD')
  return result
}

function crossRuntimeConflict(
  left: RouteRegistration,
  leftPath: ParsedRoutePattern,
  right: RouteRegistration,
  rightPath: ParsedRoutePattern,
): boolean {
  const node = left.runtime === 'node' ? left : right
  const nodePattern = left.runtime === 'node' ? leftPath : rightPath
  const goPattern = left.runtime === 'go' ? leftPath : rightPath
  const optionalRoot = node.path.endsWith('?') && nodeRouteEnvelope(node.path).complex
    && patternsIntersect(parseRoutePattern(nodePattern.path.replace(/\/\*$/, '') || '/'), goPattern)
  if (!patternsIntersect(leftPath, rightPath) && !optionalRoot) return false
  const hasDeclaredMethodOverlap = left.methods.some((method) => right.methods.includes(method))
  const goRoute = left.runtime === 'go' ? left : right
  const nodeRoute = left.runtime === 'node' ? left : right
  const nodeHeadShadowsGoGet = nodeRoute.methods.includes('HEAD') && goRoute.methods.includes('GET')
  if (!hasDeclaredMethodOverlap && !nodeHeadShadowsGoGet) return false
  if (nodeRouteEnvelope(nodeRoute.path).complex) return true
  const leftSubset = patternIsSubset(leftPath, rightPath)
  const rightSubset = patternIsSubset(rightPath, leftPath)
  if (leftSubset && !rightSubset) return left.runtime === 'node'
  if (rightSubset && !leftSubset) return right.runtime === 'node'
  return true
}

/** Checks method/pattern registrations; one Route ID can expose several methods of the same path. */
export function validateRouteSet(routes: readonly RouteRegistration[]): RouteConflict[] {
  const registrations: { route: RouteRegistration; pattern: ParsedRoutePattern; canonical: string }[] = []
  const pathById = new Map<string, string>()
  const conflicts: RouteConflict[] = []

  for (const route of routes) {
    const source = route.source
    if (typeof source !== 'string' || source.trim().length === 0) {
      throw new Error(`Invalid route ${JSON.stringify(route.id)}: source must be a non-empty source path`)
    }
    let pattern: ParsedRoutePattern
    try {
      pattern = route.runtime === 'node' ? nodeRouteEnvelope(route.path).pattern : parseRoutePattern(route.path)
      if (route.runtime === 'node') freezeNodeConstraints(route.constraints)
    } catch (error) {
      throw new Error(`Invalid route from ${JSON.stringify(source)}: ${(error as Error).message}`, { cause: error })
    }
    const path = canonicalPath(pattern)
    if (route.path === '*' && (route.runtime !== 'node' || route.methods.some(method => method !== 'OPTIONS'))) {
      throw new Error('Native star routes are supported only for Node OPTIONS')
    }
    if (['/livez', '/readyz', '/__polyroute/ready'].includes(route.path)) {
      throw new Error('Invalid route from ' + JSON.stringify(source) + ': path ' + JSON.stringify(route.path) + ' is reserved by the Gateway')
    }
    const priorPath = pathById.get(route.id)
    if (priorPath !== undefined && priorPath !== route.path) {
      throw new Error(`Route id collision ${JSON.stringify(route.id)} has multiple paths: ${JSON.stringify(priorPath)} and ${JSON.stringify(route.path)}`)
    }
    pathById.set(route.id, route.path)
    const methods = new Set<HttpMethod>()
    const registration = { route, pattern, canonical: path }
    for (const method of route.methods) {
      const supportedMethods: readonly string[] = route.runtime === 'node' ? NODE_HTTP_METHODS : HTTP_METHODS
      if (!supportedMethods.includes(method)) {
        throw new Error(`Unsupported HTTP method ${JSON.stringify(method)} from ${JSON.stringify(source)}`)
      }
      if (methods.has(method)) {
        conflicts.push({
          kind: 'duplicate-method', method, canonicalPath: path,
          sources: [source, source], routeIds: [route.id, route.id],
        })
        continue
      }
      methods.add(method)
    }
    for (const prior of registrations) {
      if (route.runtime !== undefined && prior.route.runtime !== undefined && route.runtime !== prior.route.runtime) {
        if (crossRuntimeConflict(route, pattern, prior.route, prior.pattern)) {
          const method = ([...effectiveMethods(route.methods)].find((candidate) => effectiveMethods(prior.route.methods).has(candidate)))!
          conflicts.push({
            kind: 'route-collision', method, canonicalPath: path,
            sources: [prior.route.source, source], routeIds: [prior.route.id, route.id],
          })
        }
        continue
      }
      const overlap = route.methods.some((method) => prior.route.methods.includes(method))
      const sameStructure = route.runtime === 'node' && (nodeRouteEnvelope(route.path).complex || nodeRouteEnvelope(prior.route.path).complex)
        ? route.path === prior.route.path : canonicalPath(pattern) === prior.canonical
      const sameConstraints = JSON.stringify(freezeNodeConstraints(route.constraints)) === JSON.stringify(freezeNodeConstraints(prior.route.constraints))
      if (overlap && sameStructure && sameConstraints) {
        const method = route.methods.find((candidate) => prior.route.methods.includes(candidate))!
        conflicts.push({
          kind: 'route-collision', method, canonicalPath: path,
          sources: [prior.route.source, source], routeIds: [prior.route.id, route.id],
        })
      }
    }
    registrations.push(registration)
  }
  return conflicts
}
