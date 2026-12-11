import { parseRouteDirectory, type RouteSegment } from './route-path.js'

export const HTTP_METHODS = Object.freeze(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const)
export type HttpMethod = (typeof HTTP_METHODS)[number]

export interface RouteRegistration {
  id: string
  /** Canonical URL pattern, for example /users/:id. */
  path: string
  methods: readonly HttpMethod[]
  /** Non-empty project-relative source path required for build diagnostics. */
  source: string
}

export interface RouteConflict {
  kind: 'route-collision' | 'duplicate-method'
  method: HttpMethod
  /** Parameter names are replaced with :param; case and trailing slash are retained. */
  canonicalPath: string
  sources: [string, string]
  routeIds: [string, string]
}

interface ParsedPattern {
  segments: RouteSegment[]
  trailingSlash: boolean
}

function parsePattern(path: string): ParsedPattern {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error(`Invalid route path ${JSON.stringify(path)}: expected one leading slash`)
  }
  if (path === '/') return { segments: [], trailingSlash: false }

  const trailingSlash = path.endsWith('/')
  const body = path.slice(1, trailingSlash ? -1 : undefined)
  if (/[\[\]]/.test(body)) throw new Error(`Invalid route path ${JSON.stringify(path)}: use :name parameters`)
  const directory = body.split('/').map((segment) => segment.startsWith(':') ? `[${segment.slice(1)}]` : segment).join('/')
  return { segments: parseRouteDirectory(directory).segments, trailingSlash }
}

function canonicalPath(pattern: ParsedPattern): string {
  const path = '/' + pattern.segments.map((segment) => segment.kind === 'static' ? segment.value : ':param').join('/')
  return path + (pattern.trailingSlash ? '/' : '')
}

/**
 * Compares full patterns from left to right. At the first differing segment,
 * a static segment precedes a parameter, including crossing patterns such as
 * /users/:id and /:group/me. Only fully matching routes are candidates.
 */
export function compareRouteSpecificity(left: { path: string }, right: { path: string }): number {
  const a = parsePattern(left.path)
  const b = parsePattern(right.path)
  const length = Math.min(a.segments.length, b.segments.length)
  for (let index = 0; index < length; index++) {
    const first = a.segments[index]!
    const second = b.segments[index]!
    if (first.kind !== second.kind) return first.kind === 'static' ? -1 : 1
    if (first.kind === 'static' && second.kind === 'static' && first.value !== second.value) {
      return first.value < second.value ? -1 : 1
    }
  }
  if (a.segments.length !== b.segments.length) return b.segments.length - a.segments.length
  if (a.trailingSlash !== b.trailingSlash) return a.trailingSlash ? 1 : -1
  return 0
}

/** Checks method/pattern registrations; one Route ID can expose several methods of the same path. */
export function validateRouteSet(routes: readonly RouteRegistration[]): RouteConflict[] {
  const registrations = new Map<string, RouteRegistration[]>()
  const pathById = new Map<string, string>()
  const conflicts: RouteConflict[] = []

  for (const route of routes) {
    const source = route.source
    if (typeof source !== 'string' || source.trim().length === 0) {
      throw new Error(`Invalid route ${JSON.stringify(route.id)}: source must be a non-empty source path`)
    }
    let path: string
    try {
      path = canonicalPath(parsePattern(route.path))
    } catch (error) {
      throw new Error(`Invalid route from ${JSON.stringify(source)}: ${(error as Error).message}`, { cause: error })
    }
    const priorPath = pathById.get(route.id)
    if (priorPath !== undefined && priorPath !== route.path) {
      throw new Error(`Route id collision ${JSON.stringify(route.id)} has multiple paths: ${JSON.stringify(priorPath)} and ${JSON.stringify(route.path)}`)
    }
    pathById.set(route.id, route.path)
    const methods = new Set<HttpMethod>()
    for (const method of route.methods) {
      if (!HTTP_METHODS.includes(method)) {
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
      const key = JSON.stringify([method, path])
      const priors = registrations.get(key) ?? []
      for (const prior of priors) {
        conflicts.push({
          kind: 'route-collision', method, canonicalPath: path,
          sources: [prior.source, source], routeIds: [prior.id, route.id],
        })
      }
      priors.push(route)
      registrations.set(key, priors)
    }
  }
  return conflicts
}
