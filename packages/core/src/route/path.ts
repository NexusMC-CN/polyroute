export type RouteSegment =
  | { kind: 'static'; value: string }
  | { kind: 'param'; name: string }
  | { kind: 'wildcard'; name: string }

export type RoutePatternSegment = RouteSegment | { kind: 'wildcard' }

export interface ParseRouteDirectoryOptions {
  routeParams?: boolean
  catchAll?: boolean
}

export interface ParsedRoutePattern {
  path: string
  segments: RoutePatternSegment[]
  trailingSlash: boolean
}

export interface ParsedRouteDirectory {
  path: string
  segments: RouteSegment[]
}

/** Parse a route-root-relative directory, not an operating-system path. */
export function parseRouteDirectory(
  relativeDirectory: string,
  options: ParseRouteDirectoryOptions = {},
): ParsedRouteDirectory {
  const fail = (reason: string): never => {
    throw new Error(`Invalid route directory ${JSON.stringify(relativeDirectory)}: ${reason}`)
  }

  if (relativeDirectory === '') return { path: '/', segments: [] }
  if (relativeDirectory.startsWith('/') || /^[a-z]:/i.test(relativeDirectory)) {
    fail('expected a relative directory')
  }
  if (relativeDirectory.includes('\\') || /%2f|%5c/i.test(relativeDirectory)) {
    fail('path separators must be literal forward slashes')
  }

  const params = new Set<string>()
  const directories = relativeDirectory.split('/')
  const segments: RouteSegment[] = directories.map((segment, index) => {
    if (segment === '' || segment === '.' || segment === '..') {
      fail('empty and traversal segments are not supported')
    }
    if (segment.startsWith('[') || (options.routeParams && segment.startsWith('_'))) {
      const catchAll = options.catchAll ? /^\[\.\.\.([A-Za-z_][A-Za-z0-9_]*)\]$/.exec(segment) : null
      if (catchAll) {
        const name = catchAll[1]!
        if (index !== directories.length - 1) fail('catch-all must be the final directory')
        if (params.has(name)) fail(`duplicate parameter ${JSON.stringify(name)}`)
        params.add(name)
        return { kind: 'wildcard', name }
      }
      const match = /^\[([A-Za-z_][A-Za-z0-9_]*)\]$/.exec(segment)
      const underscoreMatch = options.routeParams ? /^_([A-Za-z_][A-Za-z0-9_]*)$/.exec(segment) : null
      if (!match && !underscoreMatch) fail('parameters must use a single [name] or _name identifier')
      const name = (match ?? underscoreMatch)![1]!
      if (params.has(name)) fail(`duplicate parameter ${JSON.stringify(name)}`)
      params.add(name)
      return { kind: 'param', name }
    }
    if (/[\[\]*:?#\u0000-\u001f\u007f]/.test(segment)) {
      fail('only static segments and single [name] parameters are supported')
    }
    return { kind: 'static', value: segment }
  })

  return {
    path: '/' + segments.map((segment) => {
      if (segment.kind === 'static') return segment.value
      if (segment.kind === 'wildcard') return '*'
      return `:${segment.name}`
    }).join('/'),
    segments,
  }
}

/** Parse the checked Fastify-compatible URL pattern subset. */
export function parseRoutePattern(path: string): ParsedRoutePattern {
  const fail = (reason: string): never => {
    throw new Error(`Invalid route path ${JSON.stringify(path)}: ${reason}`)
  }
  if (path === '*') return { path, segments: [{ kind: 'wildcard' }], trailingSlash: false }
  if (!path.startsWith('/') || path.startsWith('//')) fail('expected one leading slash')
  if (path === '/') return { path, segments: [], trailingSlash: false }
  const trailingSlash = path.endsWith('/')
  const body = path.slice(1, trailingSlash ? -1 : undefined)
  if (/\\|%2f|%5c|[\x00-\x1f\x7f]/i.test(body) || /[\[\]?#]/.test(body)) {
    fail('unsupported path character')
  }
  const rawSegments = body.split('/')
  if (rawSegments.some((segment) => segment === '')) fail('empty path segments are not supported')
  if (rawSegments.includes('*') && (rawSegments.at(-1) !== '*' || trailingSlash)) {
    fail('wildcard must be the final path segment without a trailing slash')
  }
  const segments = rawSegments.map((segment, index): RoutePatternSegment => {
    if (segment === '*') return { kind: 'wildcard' }
    if (segment.startsWith(':')) {
      const name = segment.slice(1)
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail('parameters must use :name identifiers')
      if (rawSegments.slice(0, index).includes(`:${name}`)) fail(`duplicate parameter ${JSON.stringify(name)}`)
      return { kind: 'param', name }
    }
    if (segment.includes('*') || segment.includes(':')) fail('parameters and wildcard must occupy a full segment')
    if (segment === '.' || segment === '..') fail('empty and traversal segments are not supported')
    return { kind: 'static', value: segment }
  })
  return { path, segments, trailingSlash }
}
