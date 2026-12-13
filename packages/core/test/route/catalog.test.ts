import { expect, it } from 'vitest'
import { freezeNodeRouteCatalog, materializeNodeRouteCatalog, deriveDiscoveredNodeArtifactId } from '../../src/route/catalog.js'
import type { RuntimeRoute } from '../../src/index.js'

it('freezes equivalent method registrations in a stable order', () => {
  const a = { method: 'GET', path: '/docs' }, b = { method: 'HEAD', path: '/docs' }
  const left = freezeNodeRouteCatalog({ catalogVersion: 1, routes: [b, a] })
  expect(left).toEqual(freezeNodeRouteCatalog({ catalogVersion: 1, routes: [a, b] }))
  expect(Object.isFrozen(left.routes)).toBe(true)
  expect(deriveDiscoveredNodeArtifactId('input-a', left)).not.toBe(deriveDiscoveredNodeArtifactId('input-b', left))
})
it.each([
  { catalogVersion: 2, routes: [] }, { catalogVersion: 1, routes: [{ method: 'bad method', path: '/x' }] },
  { catalogVersion: 1, routes: [{ method: 'GET', path: '/x', constraints: { unknown: 'a' } }] },
  { catalogVersion: 1, routes: [{ method: 'GET', path: '/x' }, { method: 'GET', path: '/x' }] },
])('rejects unsupported or duplicated actual registrations %j', value => {
  expect(() => freezeNodeRouteCatalog(value)).toThrow()
})

it('freezes native patterns, methods and distinct constraints into stable route identities', () => {
  const input = { catalogVersion: 1, routes: [
    { method: 'GET', path: '/users/:id?' },
    { method: 'GET', path: '/numeric/:id(\\d+)' },
    { method: 'TRACE', path: '/trace' },
    { method: 'GET', path: '/files/:name.:ext' },
    { method: 'GET', path: '/versioned', constraints: { version: '1.0.0' } },
    { method: 'HEAD', path: '/versioned', constraints: { version: '1.0.0' } },
    { method: 'GET', path: '/versioned', constraints: { version: '2.0.0', host: { source: '^api\\.example$', flags: 'i' } } },
  ] }
  const catalog = freezeNodeRouteCatalog(input)
  const routes = materializeNodeRouteCatalog('app', [], catalog)
  const versions = routes.filter(route => route.path === '/versioned')
  expect(versions).toHaveLength(3)
  expect(new Set(versions.map(route => route.id)).size).toBe(2)
  expect(routes.find(route => route.method === 'TRACE')).toBeDefined()
  expect(JSON.parse(JSON.stringify(catalog))).toEqual(catalog)
})

it('rejects possible Go shadowing of native complex paths and constrained routes', () => {
  const go: RuntimeRoute = { id: 'go', source: 'src/route.go', path: '/users/:id', method: 'GET', runtime: 'go', language: 'go', handlerKey: 'handler_go' }
  for (const route of [
    { method: 'GET', path: '/users/:id(\\d+)' },
    { method: 'GET', path: '/users/:id?' },
    { method: 'GET', path: '/users/me', constraints: { host: 'example.com' } },
  ]) expect(() => materializeNodeRouteCatalog('app', [go], freezeNodeRouteCatalog({ catalogVersion: 1, routes: [route] }))).toThrow(/collision/)
})

it('retains an explicit regex GET identity for its automatic HEAD beside a generic HEAD', () => {
  const known: RuntimeRoute[] = [
    { id: 'numeric', source: 'plugin.mjs', path: '/users/:id(\\d+)', method: 'GET', runtime: 'node', language: 'plugin', pluginName: 'heads' },
    { id: 'generic', source: 'plugin.mjs', path: '/users/:slug', method: 'HEAD', runtime: 'node', language: 'plugin', pluginName: 'heads' },
  ]
  const routes = materializeNodeRouteCatalog('app', known, freezeNodeRouteCatalog({ catalogVersion: 1, routes: [
    { method: 'GET', path: '/users/:id(\\d+)' }, { method: 'HEAD', path: '/users/:id(\\d+)' }, { method: 'HEAD', path: '/users/:slug' },
  ] }))
  expect(routes.find(route => route.path === '/users/:id(\\d+)' && route.method === 'HEAD')!.id).toBe('numeric')
})
it('retains explicit identities and assigns stable auto identities including HEAD', () => {
  const known: RuntimeRoute[] = [{ id: 'explicit', source: 'plugins/local.js', path: '/known', method: 'GET', runtime: 'node', language: 'plugin', pluginName: 'local' }]
  const catalog = freezeNodeRouteCatalog({ catalogVersion: 1, routes: [
    { method: 'GET', path: '/known' }, { method: 'HEAD', path: '/known' },
    { method: 'GET', path: '/generated/:id' }, { method: 'HEAD', path: '/generated/:id' },
  ] })
  const routes = materializeNodeRouteCatalog('app', known, catalog)
  expect(routes).toHaveLength(4)
  expect(routes.filter(route => route.path === '/known').map(route => route.id)).toEqual(['explicit', 'explicit'])
  const generated = routes.filter(route => route.path === '/generated/:id')
  expect(generated[0]!.id).toBe(generated[1]!.id)
  expect(generated[0]!.id).not.toBe(materializeNodeRouteCatalog('another', [], catalog)[0]!.id)
  expect(() => materializeNodeRouteCatalog('app', known, freezeNodeRouteCatalog({ catalogVersion: 1, routes: [] }))).toThrow(/missing/i)
})
it('rejects a Go shadow but permits a less specific Node wildcard fallback', () => {
  const go: RuntimeRoute = { id: 'go', source: 'src/routes/route.go', path: '/users/:id', method: 'GET', runtime: 'go', language: 'go', handlerKey: 'handler_go' }
  expect(() => materializeNodeRouteCatalog('app', [go], freezeNodeRouteCatalog({ catalogVersion: 1, routes: [{ method: 'GET', path: '/users/me' }] }))).toThrow(/collision/)
  expect(materializeNodeRouteCatalog('app', [go], freezeNodeRouteCatalog({ catalogVersion: 1, routes: [{ method: 'GET', path: '/*' }] }))).toHaveLength(2)
})

it('retains native star OPTIONS and its ownership including the root path', () => {
  const star = freezeNodeRouteCatalog({ catalogVersion: 1, routes: [{ method: 'OPTIONS', path: '*' }] })
  expect(materializeNodeRouteCatalog('app', [], star)[0]!.path).toBe('*')
  const go: RuntimeRoute = { id: 'go', source: 'src/route.go', path: '/', method: 'OPTIONS', runtime: 'go', language: 'go', handlerKey: 'go' }
  expect(materializeNodeRouteCatalog('app', [go], star)).toHaveLength(2)
})
