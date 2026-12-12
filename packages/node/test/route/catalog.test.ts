import { expect, it } from 'vitest'
import { createRuntime, getRuntimeCatalog } from '../../src/index.js'
import { generation } from '../support/fixture.js'
import { NODE_TOKEN_HEADER } from '@nexusmc/polyroute-shared'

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
it('rejects constraints instead of treating constrained routes as ordinary paths', async ({ onTestFinished }) => {
  const fixture = await generation([])
  onTestFinished(fixture.cleanup)
  await expect(createRuntime({ ...fixture.options, routeMode: 'discover', plugins: [{ name: 'constraints', plugin: async scope => {
    scope.get('/host', { constraints: { host: 'example.com' } }, async () => 'host')
  } }] })).rejects.toThrow(/constraints/)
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
