import type { RuntimeRoute } from '@nexusmc/polyroute-core'
import Fastify from 'fastify'
import { polyroute } from '@nexusmc/polyroute'
import { createRuntime, startRuntime } from '@nexusmc/polyroute-node'
import type { RuntimePlugin } from '@nexusmc/polyroute-plugin'
import autoload from '@fastify/autoload'
import { request } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NODE_TOKEN_HEADER } from '@nexusmc/polyroute-shared'
import { loadPluginModules } from '@nexusmc/polyroute-plugin'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { describe, expect, it, onTestFinished } from 'vitest'
import { generation, nodeRoute, token } from '../support/fixture.js'

function pluginRoute(
  id: string,
  pluginName: string,
  path: string,
  method: RuntimeRoute['method'] = 'GET',
): RuntimeRoute {
  return {
    id, pluginName, path, method, source: `plugins/${pluginName}/routes.ts`,
    language: 'plugin', runtime: 'node',
  }
}

describe('native Node plugins', () => {
  it.each([
    ['/users/:slug(\\d+)', '/users/:id(\\d+)'],
    ['/files/:base.:suffix', '/files/:name.:ext'],
    ['/optional/:slug?', '/optional/:id?'],
    ['/literal(foo:slug)', '/literal(foo:id)'],
    ['/static/(:slug)', '/static/(:id)'],
  ])('recognizes equivalent native HEAD patterns despite parameter renaming %s', async (head, get) => {
    const fixture = await generation([pluginRoute('head', 'renamed', head, 'HEAD'), pluginRoute('get', 'renamed', get)])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime({ ...fixture.options, plugins: [{ name: 'renamed', plugin: async app => {
      app.head(head, async () => 'head')
      app.get(get, async () => 'get')
    } }] })
    onTestFinished(() => runtime.close())
  })
  it('keeps native regex GET HEAD aliases separate from a generic explicit HEAD', async ({ onTestFinished }) => {
    const fixture = await generation([
      pluginRoute('numeric', 'heads', '/users/:id(\\d+)'),
      pluginRoute('generic-head', 'heads', '/users/:slug', 'HEAD'),
    ])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime({ ...fixture.options, plugins: [{ name: 'heads', plugin: async app => {
      app.get('/users/:id(\\d+)', async () => 'numeric')
      app.head('/users/:slug', async () => 'generic')
    } }] })
    onTestFinished(() => runtime.close())
    expect((await runtime.inject({ method: 'HEAD', url: '/users/42', headers: { [NODE_TOKEN_HEADER]: token } })).statusCode).toBe(200)
  })
  it('preserves independently constrained embedded roots and automatic HEAD aliases', async ({ onTestFinished }) => {
    const fixture = await generation([
      { ...pluginRoute('v1', 'versions', '/'), constraints: { version: '1.0.0' } },
      { ...pluginRoute('v2-head', 'versions', '/', 'HEAD'), constraints: { version: '2.0.0' } },
      { ...pluginRoute('v2', 'versions', '/'), constraints: { version: '2.0.0' } },
    ])
    onTestFinished(fixture.cleanup)
    const app = Fastify()
    onTestFinished(() => app.close())
    app.register(polyroute, { manifestPath: fixture.options.manifestPath, prefix: '/api', plugins: [{ name: 'versions', plugin: async scope => {
      scope.get('/', { constraints: { version: '1.0.0' } }, async () => 'one')
      scope.head('/', { constraints: { version: '2.0.0' } }, async () => 'head-two')
      scope.get('/', { constraints: { version: '2.0.0' }, exposeHeadRoute: false }, async () => 'two')
    } }] })
    await app.ready()
    for (const version of ['1.0.0', '2.0.0']) {
      expect((await app.inject({ url: '/api', headers: { 'accept-version': version } })).statusCode).toBe(200)
      expect((await app.inject({ method: 'HEAD', url: '/api/', headers: { 'accept-version': version } })).statusCode).toBe(200)
    }
  })

  it('does not let a HEAD in another version suppress a GET automatic alias', async ({ onTestFinished }) => {
    const fixture = await generation([
      { ...pluginRoute('v1', 'versions', '/v'), constraints: { version: '1.0.0' } },
      { ...pluginRoute('v2-head', 'versions', '/v', 'HEAD'), constraints: { version: '2.0.0' } },
    ])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime({ ...fixture.options, plugins: [{ name: 'versions', plugin: async scope => {
      scope.get('/v', { constraints: { version: '1.0.0' } }, async () => 'one')
      scope.head('/v', { constraints: { version: '2.0.0' } }, async () => 'two')
    } }] })
    onTestFinished(() => runtime.close())
    expect((await runtime.inject({ method: 'HEAD', url: '/v', headers: { [NODE_TOKEN_HEADER]: token, 'accept-version': '1.0.0' } })).statusCode).toBe(200)
  })
  it('registers callback and async plugins in configured order with Fastify encapsulation', async ({ onTestFinished }) => {
    const fixture = await generation([
      pluginRoute('parent-route', 'parent', '/parent'),
      pluginRoute('child-route', 'child', '/child/:id'),
    ])
    onTestFinished(fixture.cleanup)
    const order: string[] = []
    const plugins: RuntimePlugin[] = [
      {
        name: 'parent',
        plugin: (scope, _options, done) => {
          order.push('parent')
          scope.decorate('brand', 'PolyRoute')
          scope.get('/parent', async function () { return this.brand })
          done()
        },
      },
      {
        name: 'child',
        plugin: async (scope, options) => {
          order.push('child')
          scope.get('/child/:id', async (request) => ({
            id: request.params.id,
            label: options.label,
            routeId: request.routeOptions.config.polyrouteRouteId,
          }))
        },
        options: { label: 'native' },
      },
    ]

    const runtime = await createRuntime({ ...fixture.options, plugins })
    onTestFinished(() => runtime.close())
    expect(order).toEqual(['parent', 'child'])
    expect((await runtime.inject({ url: '/parent', headers: { [NODE_TOKEN_HEADER]: token } })).body).toBe('PolyRoute')
    expect((await runtime.inject({ url: '/child/42', headers: { [NODE_TOKEN_HEADER]: token } })).json()).toEqual({
      id: '42', label: 'native', routeId: 'child-route',
    })
  })

  it('rejects plugin routes that are not declared in the Manifest', async ({ onTestFinished }) => {
    const fixture = await generation([])
    onTestFinished(fixture.cleanup)
    const plugin: RuntimePlugin = {
      name: 'unlisted',
      plugin: async (scope) => { scope.get('/unlisted', async () => 'not declared') },
    }
    await expect(createRuntime({ ...fixture.options, plugins: [plugin] }))
      .rejects.toThrow(/not match the Node Manifest.*unexpected GET \/unlisted/i)
  })

  it('rejects a declared plugin route the module does not register', async ({ onTestFinished }) => {
    const fixture = await generation([pluginRoute('missing-route', 'declared', '/declared')])
    onTestFinished(fixture.cleanup)
    const plugin: RuntimePlugin = { name: 'declared', plugin: async () => {} }
    await expect(createRuntime({ ...fixture.options, plugins: [plugin] }))
      .rejects.toThrow(/not match the Node Manifest.*missing GET \/declared/i)
  })

  it('keeps plugin and handler 404 responses separate from a bare router miss', async ({ onTestFinished }) => {
    const fixture = await generation([pluginRoute('owned', 'site', '/owned')])
    onTestFinished(fixture.cleanup)
    const plugin: RuntimePlugin = {
      name: 'site',
      plugin: async (scope) => {
        scope.get('/owned', async (_request, reply) => reply.code(404).send({ code: 'PLUGIN_404' }))
        scope.setNotFoundHandler(async (_request, reply) => reply.code(404).send({ code: 'PLUGIN_NOT_FOUND' }))
      },
      options: { prefix: '/site' },
    }
    const scopedFixture = await generation([pluginRoute('owned', 'site', '/site/owned')])
    onTestFinished(scopedFixture.cleanup)
    const runtime = await createRuntime({ ...scopedFixture.options, plugins: [plugin] })
    onTestFinished(() => runtime.close())

    const handled = await runtime.inject({ url: '/site/owned', headers: { [NODE_TOKEN_HEADER]: token } })
    expect(handled.statusCode).toBe(404)
    expect(handled.json()).toEqual({ code: 'PLUGIN_404' })
    expect(handled.headers['x-polyroute-node-miss']).toBeUndefined()

    const customMiss = await runtime.inject({ url: '/site/missing', headers: { [NODE_TOKEN_HEADER]: token } })
    expect(customMiss.statusCode).toBe(404)
    expect(customMiss.json()).toEqual({ code: 'PLUGIN_NOT_FOUND' })
    expect(customMiss.headers['x-polyroute-node-miss']).toBeUndefined()

    const empty = await generation([])
    onTestFinished(empty.cleanup)
    const ordinary = await createRuntime(empty.options)
    onTestFinished(() => ordinary.close())
    const miss = await ordinary.inject({ url: '/absent', headers: { [NODE_TOKEN_HEADER]: token } })
    expect(miss.statusCode).toBe(404)
    expect(miss.headers['x-polyroute-node-miss']).toBe('1')
  })

  it('allows Fastify to choose application routes without trusting Gateway Route ID or params', async ({ onTestFinished }) => {
    const fixture = await generation([nodeRoute('value', '/value/:id')])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime(fixture.options)
    onTestFinished(() => runtime.close())

    const response = await runtime.inject({
      url: '/value/abc',
      headers: {
        [NODE_TOKEN_HEADER]: token,
        'x-polyroute-route-id': 'a-different-route',
        'x-polyroute-route-params': 'invalid',
      },
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers['x-executed-handler']).toBe('handler')
    expect(response.json().params).toEqual({ id: 'abc' })
  })

  it('loads ESM and CommonJS autoload routes with routeParams and exact declarations', async ({ onTestFinished }) => {
    const fixture = await generation([
      pluginRoute('autoload-user', 'autoload', '/users/:id'),
      pluginRoute('autoload-user-head', 'autoload', '/users/:id', 'HEAD'),
      pluginRoute('autoload-user-head-slash', 'autoload', '/users/:id/', 'HEAD'),
      pluginRoute('autoload-static', 'autoload', '/status'),
      pluginRoute('autoload-static-head', 'autoload', '/status', 'HEAD'),
      pluginRoute('autoload-static-slash-head', 'autoload', '/status/', 'HEAD'),
    ])
    onTestFinished(fixture.cleanup)
    const project = await mkdtemp(join(tmpdir(), 'polyroute autoload '))
    onTestFinished(() => rm(project, { recursive: true, force: true }))
    const dir = join(project, 'routes')
    await mkdir(join(dir, 'users', '_id'), { recursive: true })
    await mkdir(join(dir, 'status'), { recursive: true })
    await writeFile(join(project, 'package.json'), JSON.stringify({ type: 'module' }))
    await writeFile(join(dir, 'users', '_id', 'index.mjs'), `
export default async function (app) {
  app.get('/', async (request) => ({ id: request.params.id, module: 'esm', routeId: request.routeOptions.config.polyrouteRouteId }))
}
`)
    await writeFile(join(dir, 'status', 'index.cjs'), `
module.exports = async function (app) {
  app.get('/', async (request) => ({ status: 'ready', module: 'cjs', routeId: request.routeOptions.config.polyrouteRouteId }))
}
`)
    const runtime = await createRuntime({
      ...fixture.options,
      plugins: [{ name: 'autoload', plugin: autoload, options: { dir, routeParams: true } }],
    })
    onTestFinished(() => runtime.close())

    const user = await runtime.inject({ url: '/users/42', headers: { [NODE_TOKEN_HEADER]: token } })
    expect(user.statusCode).toBe(200)
    expect(user.json()).toEqual({ id: '42', module: 'esm', routeId: 'autoload-user' })
    const status = await runtime.inject({ url: '/status', headers: { [NODE_TOKEN_HEADER]: token } })
    expect(status.statusCode).toBe(200)
    expect(status.json()).toEqual({ status: 'ready', module: 'cjs', routeId: 'autoload-static' })
  })

  it('serves static wildcard routes with GET, HEAD, MIME, and generation-root options', async ({ onTestFinished }) => {
    const fixture = await generation([pluginRoute('assets', 'static', '/assets/*')])
    onTestFinished(fixture.cleanup)
    const root = join(fixture.root, 'node', 'plugin-includes', 'static')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'hello.txt'), 'hello static')
    const module = pathToFileURL(createRequire(import.meta.url).resolve('@fastify/static')).href
    const plugins = await loadPluginModules([{
      name: 'static', module,
      options: { root: 'node/plugin-includes/static', prefix: '/assets/' },
      includes: { root: 'node/plugin-includes/static' },
    }], fixture.root, fixture.root)
    const runtime = await createRuntime({
      ...fixture.options,
      plugins,
    })
    onTestFinished(() => runtime.close())

    const get = await runtime.inject({ url: '/assets/hello.txt', headers: { [NODE_TOKEN_HEADER]: token } })
    expect(get.statusCode).toBe(200)
    expect(get.headers['content-type']).toMatch(/^text\/plain/)
    expect(get.body).toBe('hello static')
    const head = await runtime.inject({ method: 'HEAD', url: '/assets/hello.txt', headers: { [NODE_TOKEN_HEADER]: token } })
    expect(head.statusCode).toBe(200)
    expect(head.headers['content-type']).toMatch(/^text\/plain/)
    expect(head.body).toBe('')
    const missing = await runtime.inject({ url: '/assets/missing.txt', headers: { [NODE_TOKEN_HEADER]: token } })
    expect(missing.statusCode).toBe(404)
    expect(missing.headers['x-polyroute-node-miss']).toBeUndefined()
    const server = await startRuntime({
      ...fixture.options,
      plugins,
    })
    onTestFinished(() => server.runtime.close())
    const endpoint = new URL(server.endpoint)
    const unsafe = await new Promise<number | undefined>((resolveStatus, reject) => {
      const outgoing = request({
        hostname: endpoint.hostname,
        port: Number(endpoint.port),
        path: '/assets/%2e%2e/secret.txt',
        headers: { [NODE_TOKEN_HEADER]: token },
      }, (response) => {
        response.resume()
        resolveStatus(response.statusCode)
      })
      outgoing.on('error', reject)
      outgoing.end()
    })
    expect(unsafe).toBe(400)
  })

  it('mounts into an application without requiring private Gateway credentials', async ({ onTestFinished }) => {
    const fixture = await generation([pluginRoute('mounted-public', 'public-mount', '/mounted-public')])
    onTestFinished(fixture.cleanup)
    const app = Fastify()
    app.decorate('databaseName', 'public-host-db')
    app.register(polyroute, {
      manifestPath: fixture.options.manifestPath,
      plugins: [{
        name: 'public-mount',
        plugin: async (scope) => {
          const databaseName = scope.getDecorator<string>('databaseName')
          scope.get('/mounted-public', async () => databaseName)
        },
      }],
    })
    onTestFinished(() => app.close())
    await app.ready()

    const response = await app.inject('/mounted-public')
    expect(response.statusCode).toBe(200)
    expect(response.body).toBe('public-host-db')
  })
  it('mounts as a Fastify plugin and inherits the host app scope without owning its listener', async ({ onTestFinished }) => {
    const fixture = await generation([pluginRoute('mounted', 'mount', '/mounted')])
    onTestFinished(fixture.cleanup)
    const app = Fastify()
    app.decorate('databaseName', 'host-db')
    app.addHook('onRequest', async (_request, reply) => { reply.header('x-host-hook', 'active') })
    app.setNotFoundHandler(async (_request, reply) => reply.code(404).send({ code: 'HOST_404' }))
    app.get('/outside', async () => 'host route')
    app.register(polyroute, {
      ...fixture.options,
      plugins: [{
        name: 'mount',
        plugin: async (scope) => {
          const databaseName = scope.getDecorator<string>('databaseName')
          scope.get('/mounted', async () => databaseName)
        },
      }],
    })
    onTestFinished(() => app.close())
    await app.ready()

    const mounted = await app.inject({ url: '/mounted', headers: { [NODE_TOKEN_HEADER]: token } })
    expect(mounted.statusCode).toBe(200)
    expect(mounted.body).toBe('host-db')
    expect(mounted.headers['x-host-hook']).toBe('active')
    const outside = await app.inject('/outside')
    expect(outside.statusCode).toBe(200)
    expect(outside.body).toBe('host route')
    const notFound = await app.inject({ url: '/not-found', headers: { [NODE_TOKEN_HEADER]: token } })
    expect(notFound.statusCode).toBe(404)
    expect(notFound.json()).toEqual({ code: 'HOST_404' })
    expect(notFound.headers['x-polyroute-node-miss']).toBeUndefined()
    expect(app.server.listening).toBe(false)
  })

  it('inherits nested Fastify prefixes and closes its plugin resources with the host', async ({ onTestFinished }) => {
    const fixture = await generation([pluginRoute('mounted', 'mount', '/mounted'), pluginRoute('root', 'mount', '/')])
    onTestFinished(fixture.cleanup)
    const app = Fastify()
    onTestFinished(() => app.close())
    const closed: string[] = []
    app.addHook('onClose', async () => { closed.push('host') })
    app.register(async parent => {
      parent.decorate('tenantName', 'tenant-db')
      parent.register(polyroute, {
        manifestPath: fixture.options.manifestPath,
        prefix: '/v1',
        plugins: [{ name: 'mount', plugin: async scope => {
          const database = scope.getDecorator<string>('tenantName')
          scope.get('/mounted', async () => database)
          scope.get('/', async () => 'root')
          scope.addHook('onClose', async () => { closed.push('plugin') })
        } }],
      })
    }, { prefix: '/api' })
    await app.ready()
    expect((await app.inject('/api/v1/mounted')).body).toBe('tenant-db')
    expect((await app.inject('/api/v1/')).body).toBe('root')
    expect((await app.inject('/api/v1')).body).toBe('root')
    expect((await app.inject({ method: 'HEAD', url: '/api/v1/' })).body).toBe('')
    expect((await app.inject('/outside')).statusCode).toBe(404)
    expect(app.server.listening).toBe(false)
    await app.close()
    expect(closed).toEqual(['plugin', 'host'])
  })
})
