export type RouteSegment =
  | { kind: 'static'; value: string }
  | { kind: 'param'; name: string }

export interface ParsedRouteDirectory {
  path: string
  segments: RouteSegment[]
}

/** Parse a route-root-relative directory, not an operating-system path. */
export function parseRouteDirectory(relativeDirectory: string): ParsedRouteDirectory {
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
  const segments: RouteSegment[] = relativeDirectory.split('/').map((segment) => {
    if (segment === '' || segment === '.' || segment === '..') {
      fail('empty and traversal segments are not supported')
    }
    if (segment.startsWith('[')) {
      const match = /^\[([A-Za-z_][A-Za-z0-9_]*)\]$/.exec(segment)
      if (!match) fail('parameters must use a single [name] identifier')
      const name = match![1]!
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
    path: '/' + segments.map((segment) => segment.kind === 'static' ? segment.value : `:${segment.name}`).join('/'),
    segments,
  }
}
