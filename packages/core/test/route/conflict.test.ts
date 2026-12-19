import { describe, expect, it } from 'vitest'
import * as core from '@nexusmc-cn/polyroute-core'

describe('validateRouteSet', () => {
  it.each(['/livez', '/readyz', '/__polyroute/ready'])('rejects routes reserved by the Gateway at %s', (path) => {
    expect(() => core.validateRouteSet([
      { id: 'reserved', path, methods: ['GET'], source: 'src/routes/reserved/route.ts', runtime: 'node' },
    ])).toThrow(/reserved.*gateway/i)
  })
  it.each([
    ['/users/:id', '/users/me', 'GET', 'GET', 'GET'],
    ['/users/:id', '/users/:other', 'GET', 'HEAD', 'HEAD'],
    ['/users/:id', '/:group/me', 'GET', 'GET', 'GET'],
    ['/:group/me', '/users/:id', 'GET', 'GET', 'GET'],
    ['/:group/me', '/users/*', 'GET', 'GET', 'GET'],
  ] as const)('reports an ownership conflict between Go %s and Node %s', (goPath, nodePath, goMethod, nodeMethod, conflictMethod) => {
    expect(core.validateRouteSet([
      { id: 'go', path: goPath, runtime: 'go', methods: [goMethod], source: 'route.go' },
      { id: 'node', path: nodePath, runtime: 'node', methods: [nodeMethod], source: 'route.ts' },
    ])).toContainEqual(expect.objectContaining({
      kind: 'route-collision', method: conflictMethod, sources: ['route.go', 'route.ts'],
    }))
  })

  it.each([
    ['/users/me', '/users/:id'],
    ['/users/:id', '/*'],
    ['/users/:id', '/users/*'],
    ['/users', '/users/*'],
    ['/users', '/users/'],
    ['/Users/:id', '/users/me'],
    ['/', '/*'],
  ])('permits Go %s with Node %s when Go is more specific or the patterns are disjoint', (goPath, nodePath) => {
    expect(core.validateRouteSet([
      { id: 'go', path: goPath, runtime: 'go', methods: ['GET'], source: 'route.go' },
      { id: 'node', path: nodePath, runtime: 'node', methods: ['GET'], source: 'route.ts' },
    ])).toEqual([])
  })

  it('allows explicit HEAD alongside GET in the same runtime', () => {
    expect(core.validateRouteSet([
      { id: 'node', path: '/users/*', runtime: 'node', methods: ['GET'], source: 'route.ts' },
      { id: 'head', path: '/users/*', runtime: 'node', methods: ['HEAD'], source: 'other.ts' },
    ])).toEqual([])
  })

  it('allows Node GET beside an overlapping explicit Go HEAD route', () => {
    expect(core.validateRouteSet([
      { id: 'node', path: '/shared/:id', runtime: 'node', methods: ['GET'], source: 'route.ts' },
      { id: 'go', path: '/shared/:slug', runtime: 'go', methods: ['HEAD'], source: 'route.go' },
    ])).toEqual([])
  })

  it('rejects Node HEAD when an overlapping Go GET route supplies implicit HEAD', () => {
    expect(core.validateRouteSet([
      { id: 'node', path: '/shared/:id', runtime: 'node', methods: ['HEAD'], source: 'route.ts' },
      { id: 'go', path: '/shared/:slug', runtime: 'go', methods: ['GET'], source: 'route.go' },
    ])).toContainEqual(expect.objectContaining({
      kind: 'route-collision', method: 'HEAD',
      sources: ['route.ts', 'route.go'],
    }))
  })

  it('reports both sources and the method for duplicate static paths', () => {
    expect(core.validateRouteSet([
      { id: 'ts', path: '/users', methods: ['GET'], source: 'src/routes/users/route.ts' },
      { id: 'go', path: '/users', methods: ['GET'], source: 'src/routes/users/route.go' },
    ])).toEqual([{
      kind: 'route-collision', method: 'GET', canonicalPath: '/users',
      sources: ['src/routes/users/route.ts', 'src/routes/users/route.go'],
      routeIds: ['ts', 'go'],
    }])
  })

  it('allows different methods at the same path and identity', () => {
    expect(core.validateRouteSet([
      { id: 'users', path: '/users', methods: ['GET'], source: 'src/routes/users/route.ts' },
      { id: 'users', path: '/users', methods: ['POST'], source: 'src/routes/users/route.ts' },
    ])).toEqual([])
  })

  it.each(['CONNECT', 'TRACE'])('rejects an unsupported preview method %s with the source location', (method) => {
    expect(() => core.validateRouteSet([
      { id: 'users', path: '/users', methods: [method as core.HttpMethod], source: 'src/users/route.ts' },
    ])).toThrow(/method.*src\/users\/route\.ts/i)
  })

  it('rejects assigning the same route id to two patterns across different methods', () => {
    expect(() => core.validateRouteSet([
      { id: 'user', path: '/users/:id', methods: ['GET'], source: 'src/users/[id]/route.ts' },
      { id: 'user', path: '/users/:name', methods: ['POST'], source: 'src/users/[id]/route.ts' },
    ])).toThrow(/route id.*user.*path.*\/users\/:id.*\/users\/:name/i)
  })

  it('ignores parameter names when detecting identical route structures', () => {
    expect(core.validateRouteSet([
      { id: 'by-id', path: '/users/:id', methods: ['GET'], source: 'src/routes/users/[id]/route.ts' },
      { id: 'by-name', path: '/users/:userId', methods: ['GET'], source: 'src/routes/users/[userId]/route.go' },
    ])).toEqual([{
      kind: 'route-collision', method: 'GET', canonicalPath: '/users/:param',
      sources: ['src/routes/users/[id]/route.ts', 'src/routes/users/[userId]/route.go'],
      routeIds: ['by-id', 'by-name'],
    }])
  })

  it('allows static and dynamic paths to coexist', () => {
    expect(core.validateRouteSet([
      { id: 'me', path: '/users/me', methods: ['GET'], source: 'src/routes/users/me/route.ts' },
      { id: 'user', path: '/users/:id', methods: ['GET'], source: 'src/routes/users/[id]/route.ts' },
    ])).toEqual([])
  })

  it('does not collapse case or trailing slashes', () => {
    expect(core.validateRouteSet([
      { id: 'lower', path: '/users', methods: ['GET'], source: 'src/routes/users/route.ts' },
      { id: 'upper', path: '/Users', methods: ['GET'], source: 'src/routes/Users/route.ts' },
      { id: 'slash', path: '/users/', methods: ['GET'], source: 'src/routes/users/route.go' },
      { id: 'root', path: '/', methods: ['GET'], source: 'src/routes/route.ts' },
    ])).toEqual([])
  })

  it('expands multiple methods without hiding collisions', () => {
    expect(core.validateRouteSet([
      { id: 'multi', path: '/users', methods: ['GET', 'POST'], source: 'src/routes/users/route.ts' },
      { id: 'post', path: '/users', methods: ['POST'], source: 'src/routes/users/route.go' },
    ])).toEqual([{
      kind: 'route-collision', method: 'POST', canonicalPath: '/users',
      sources: ['src/routes/users/route.ts', 'src/routes/users/route.go'],
      routeIds: ['multi', 'post'],
    }])
  })

  it('reports repeated methods within one registration', () => {
    expect(core.validateRouteSet([
      { id: 'multi', path: '/users', methods: ['GET', 'GET'], source: 'src/routes/users/route.ts' },
    ])).toEqual([{
      kind: 'duplicate-method', method: 'GET', canonicalPath: '/users',
      sources: ['src/routes/users/route.ts', 'src/routes/users/route.ts'],
      routeIds: ['multi', 'multi'],
    }])
  })

  it('reports each conflicting pair when more than two routes share one structure', () => {
    expect(core.validateRouteSet([
      { id: 'a', path: '/:a', methods: ['GET'], source: 'src/routes/[a]/route.ts' },
      { id: 'b', path: '/:b', methods: ['GET'], source: 'src/routes/[b]/route.go' },
      { id: 'c', path: '/:c', methods: ['GET'], source: 'src/routes/[c]/route.res' },
    ])).toEqual([
      {
        kind: 'route-collision', method: 'GET', canonicalPath: '/:param',
        sources: ['src/routes/[a]/route.ts', 'src/routes/[b]/route.go'], routeIds: ['a', 'b'],
      },
      {
        kind: 'route-collision', method: 'GET', canonicalPath: '/:param',
        sources: ['src/routes/[a]/route.ts', 'src/routes/[c]/route.res'], routeIds: ['a', 'c'],
      },
      {
        kind: 'route-collision', method: 'GET', canonicalPath: '/:param',
        sources: ['src/routes/[b]/route.go', 'src/routes/[c]/route.res'], routeIds: ['b', 'c'],
      },
    ])
  })

  it('rejects registrations without a source path instead of substituting the route id', () => {
    const registration = { id: 'missing-source', path: '/users', methods: ['GET'] }
    expect(() => core.validateRouteSet([
      registration as core.RouteRegistration,
    ])).toThrow(/missing-source.*source.*non-empty/i)
  })

  it.each(['', ' \t '])('rejects an empty source path %j', (source) => {
    expect(() => core.validateRouteSet([
      { id: 'empty-source', path: '/users', methods: ['GET'], source },
    ])).toThrow(/empty-source.*source.*non-empty/i)
  })

  it.each(['/files/*/other', '/files/**', '/files/*/', '/files/[...rest]', '/files/:rest*', '/files/:', '/files/:id/:id', '/files/../admin'])
  ('rejects unsupported path %j with the source location', (path) => {
    expect(() => core.validateRouteSet([
      { id: 'invalid', path, methods: ['GET'], source: 'src/routes/files/route.ts' },
    ])).toThrow(/src\/routes\/files\/route\.ts/)
  })
})

describe('compareRouteSpecificity', () => {
  it('sorts static segments ahead of parameters independently of registration order', () => {
    const routes = [
      { path: '/:group/me' },
      { path: '/users/:id' },
      { path: '/users/me' },
    ]
    expect(routes.sort(core.compareRouteSpecificity).map((route) => route.path)).toEqual([
      '/users/me', '/users/:id', '/:group/me',
    ])
  })
})
