import { expect, it } from 'vitest'
import { createRuntime, getRuntimeCatalog } from '../../src/index.js'
import { generation } from '../support/fixture.js'
import { NODE_TOKEN_HEADER } from '@nexusmc-cn/polyroute-shared'

it('discovers native prefix aliases and generated HEAD without static route declarations', async ({ onTestFinished }) => {
  const fixture = await generation([])
  onTestFinished(fixture.cleanup)
  const runtime = await createRuntime({ ...fixture.options, routeMode: 'discover', plugins: [{
    name: 'native', options: { prefix: '/api' }, plugin: async scope => { scope.get('/', async () => 'hello'); scope.get('/users/:id', async () => 'user') },
  }] })
  onTestFinished(() => runtime.close())
  expect(getRuntimeCatalog(runtime).routes).toEqual(expect.arrayContaining([
    { method: 'GET', path: '/api' }, { method: 'GET', path: '/api/' },
    { method: 'HEAD', path: '/api' }, { method: 'HEAD', path: '/api/' },
    { method: 'GET', path: '/api/users/:id' }, { method: 'HEAD', path: '/api/users/:id' },
  ]))
})
it('keeps ordinary runtime startup strict and rejects a frozen catalog drift', async ({ onTestFinished }) => {
  const fixture = await generation([])
  onTestFinished(fixture.cleanup)
  const plugins = [{ name: 'native', plugin: async (scope: import('fastify').FastifyInstance) => { scope.get('/changed', async () => 'x') } }]
  await expect(createRuntime({ ...fixture.options, plugins })).rejects.toThrow(/Manifest/)
  await expect(createRuntime({ ...fixture.options, plugins, expectedCatalog: { catalogVersion: 1, routes: [] } })).rejects.toThrow(/catalog/)
})
it('freezes and executes native host and version constraints and advanced patterns', async ({ onTestFinished }) => {
  const fixture = await generation([])
  onTestFinished(fixture.cleanup)
  const runtime = await createRuntime({ ...fixture.options, routeMode: 'discover', plugins: [{ name: 'constraints', plugin: async scope => {
    scope.get('/host', { constraints: { host: 'example.com' } }, async () => 'host')
    scope.get('/host', { constraints: { host: /^api\.example$/i } }, async () => 'regex-host')
    scope.get('/versioned', { constraints: { version: '1.0.0' } }, async () => 'v1')
    scope.get('/versioned', { constraints: { version: '2.0.0' } }, async () => 'v2')
    scope.get('/optional/:id?', async request => request.params)
    scope.get('/numeric/:id(\\d+)', async request => request.params)
    scope.get('/file/:name.:ext', async request => request.params)
    scope.route({ method: 'TRACE', url: '/trace', handler: async () => 'trace' })
    scope.addHttpMethod('PROPFIND', { hasBody: false })
    scope.route({ method: 'PROPFIND', url: '/properties', handler: async () => 'properties' })
  } }] })
  onTestFinished(() => runtime.close())
  const auth = { [NODE_TOKEN_HEADER]: fixture.options.token }
  expect((await runtime.inject({ url: '/host', headers: { ...auth, host: 'example.com' } })).body).toBe('host')
  expect((await runtime.inject({ url: '/host', headers: { ...auth, host: 'API.example' } })).body).toBe('regex-host')
  for (const version of ['1.0.0', '2.0.0']) expect((await runtime.inject({ url: '/versioned', headers: { ...auth, 'accept-version': version } })).body).toBe('v' + version[0])
  expect((await runtime.inject({ url: '/optional', headers: auth })).statusCode).toBe(200)
  expect((await runtime.inject({ url: '/numeric/42', headers: auth })).json()).toEqual({ id: '42' })
  expect((await runtime.inject({ url: '/file/readme.md', headers: auth })).json()).toEqual({ name: 'readme', ext: 'md' })
  expect((await runtime.inject({ method: 'TRACE', url: '/trace', headers: auth })).body).toBe('trace')
  expect((await runtime.inject({ method: 'PROPFIND', url: '/properties', headers: auth })).body).toBe('properties')
  const versionMiss = await runtime.inject({ method: 'POST', url: '/versioned', headers: { ...auth, 'accept-version': '1.x' } })
  expect(versionMiss.statusCode).toBe(405)
  expect(versionMiss.headers.allow).toBe('GET, HEAD')
  const hostMiss = await runtime.inject({ method: 'POST', url: '/host', headers: { ...auth, host: 'example.com' } })
  expect(hostMiss.statusCode).toBe(405)
  const catalog = getRuntimeCatalog(runtime)
  expect(catalog.routes.filter(route => route.path === '/versioned' && route.method === 'GET')).toHaveLength(2)
  expect(catalog.routes.find(route => route.path === '/host' && typeof route.constraints?.host === 'object')?.constraints?.host).toEqual({ source: '^api\\.example$', flags: 'i' })
})

it('detects constrained catalog drift and preserves both constrained prefix roots', async ({ onTestFinished }) => {
  const fixture = await generation([])
  onTestFinished(fixture.cleanup)
  const plugin = { name: 'root', options: { prefix: '/api' }, plugin: async (app: import('fastify').FastifyInstance) => {
    app.get('/', { constraints: { host: 'a.example' } }, async () => 'a')
    app.get('/', { constraints: { host: 'b.example' } }, async () => 'b')
  } }
  const runtime = await createRuntime({ ...fixture.options, routeMode: 'discover', plugins: [plugin] })
  onTestFinished(() => runtime.close())
  const catalog = getRuntimeCatalog(runtime)
  expect(catalog.routes.filter(route => route.path === '/api' && route.method === 'GET')).toHaveLength(2)
  const drift = { ...catalog, routes: catalog.routes.map(route => ({ ...route, constraints: { host: 'changed.example' } })) }
  let failure: unknown
  try { const value = await createRuntime({ ...fixture.options, expectedCatalog: drift, plugins: [plugin] }); await value.close() }
  catch (error) { failure = error }
  expect(failure).toBeInstanceOf(Error)
})

it('preserves Fastify star OPTIONS for root and arbitrary path requests', async ({ onTestFinished }) => {
  const fixture = await generation([])
  onTestFinished(fixture.cleanup)
  const runtime = await createRuntime({ ...fixture.options, routeMode: 'discover', plugins: [{ name: 'cors-shape', plugin: async scope => {
    scope.options('*', async (_request, reply) => reply.code(204).send())
  } }] })
  onTestFinished(() => runtime.close())
  expect(getRuntimeCatalog(runtime).routes).toEqual([{ method: 'OPTIONS', path: '*' }])
  for (const url of ['/', '/anything']) expect((await runtime.inject({ method: 'OPTIONS', url, headers: { [NODE_TOKEN_HEADER]: fixture.options.token } })).statusCode).toBe(204)
})

it('rejects path or method mutation in a later native onRoute hook', async ({ onTestFinished }) => {
  const fixture = await generation([])
  onTestFinished(fixture.cleanup)
  for (const field of ['url', 'method'] as const) {
    await expect(createRuntime({ ...fixture.options, routeMode: 'discover', plugins: [{ name: 'rewrite', plugin: async scope => {
      scope.addHook('onRoute', route => { if (route.url === '/original') { if (field === 'url') route.url = '/changed'; else route.method = 'POST' } })
      scope.get('/original', async () => 'changed')
    } }] })).rejects.toThrow(/changed.*registration|registration.*changed/)
  }
})

it('rejects constraints added after the platform onRoute hook', async ({ onTestFinished }) => {
  const fixture = await generation([])
  onTestFinished(fixture.cleanup)
  await expect(createRuntime({ ...fixture.options, routeMode: 'discover', plugins: [{ name: 'late-constraints', plugin: async scope => {
    scope.addHook('onRoute', route => { route.constraints = { host: 'example.com' } })
    scope.get('/original', async () => 'host')
  } }] })).rejects.toThrow(/constraints/)
})
