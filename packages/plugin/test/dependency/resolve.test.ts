import Fastify from 'fastify'
import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as registry from '@nexusmc/polyroute-plugin'
import type { NodePluginContext, PolyRoutePlugin } from '@nexusmc/polyroute-plugin'

let app: ReturnType<typeof Fastify>

beforeEach(() => {
  app = Fastify({ exposeHeadRoutes: false })
})

afterEach(async () => {
  await app.close()
})

describe('registerPlugins', () => {
  it('awaits services in dependency order before activating hooks', async () => {
    const plugins: PolyRoutePlugin[] = [
      {
        name: 'headers',
        dependencies: ['site'],
        register(context) {
          const site = context.getDecorator<string>('site')
          context.addHook('onRequest', async (_request, reply) => {
            reply.header('x-site', site)
          })
        },
      },
      {
        name: 'site',
        dependencies: ['brand'],
        register(context) {
          const brand = context.getDecorator<string>('brand')
          context.decorate('site', brand + '/preview')
        },
      },
      {
        name: 'brand',
        async register(context) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          context.decorate('brand', 'PolyRoute')
        },
      },
    ]

    await registry.registerPlugins(app, plugins, [{ method: 'GET', url: '/home' }])
    app.get('/home', async () => 'home')
    const response = await app.inject('/home')
    expect(response.statusCode).toBe(200)
    expect(response.headers['x-site']).toBe('PolyRoute/preview')
  })

  it.each([
    { names: [['web', 'database']], error: /web.*database.*missing/i },
    { names: [['web', 'database'], ['database', 'web']], error: /cycle.*web.*database.*web/i },
    { names: [['web'], ['web']], error: /duplicate.*web/i },
  ])('rejects invalid graphs before registering any plugin ($names)', async ({ names, error }) => {
    const register: PolyRoutePlugin['register'] = (context) => {
      context.decorate('started', true)
    }
    const plugins: PolyRoutePlugin[] = [
      { name: 'independent', register },
      ...names.map(([name, ...dependencies]) => ({ name, dependencies, register })),
    ]

    await expect(registry.registerPlugins(app, plugins, [])).rejects.toThrow(error)
    expect(app.hasDecorator('started')).toBe(false)
  })

  it('adds route hooks to a selected group while retaining the existing handler and hooks', async () => {
    app.get('/internal', async () => 'ready')
    await registry.registerPlugins(app, [{
      name: 'profile-headers',
      register(context) {
        context.addHook('onRoute', (route) => {
          if ((route.method === 'GET' || route.method.includes('GET')) && route.url.startsWith('/profiles/')) {
            route.addHook('preHandler', async (_request, reply) => {
              reply.header('x-group', 'profiles')
            })
          }
        })
      },
    }], [
      { method: ['GET', 'HEAD'], url: '/profiles/:name' },
      { method: 'GET', url: '/groups' },
    ])
    const existingHook: preHandlerAsyncHookHandler = async (_request, reply) => {
      reply.header('x-existing', 'true')
    }
    app.route({ method: ['GET', 'HEAD'], url: '/profiles/:name', preHandler: existingHook, handler: async () => 'profile' })
    app.get('/groups', async () => 'groups')

    const profile = await app.inject('/profiles/mira')
    expect(profile.body).toBe('profile')
    expect(profile.headers['x-existing']).toBe('true')
    expect(profile.headers['x-group']).toBe('profiles')
    expect((await app.inject('/groups')).headers['x-group']).toBeUndefined()
    expect((await app.inject('/internal')).headers['x-group']).toBeUndefined()
  })

  it('does not expose route registration on the plugin context or through its methods', async () => {
    await registry.registerPlugins(app, [{
      name: 'service',
      register(context) {
        expect(context).not.toHaveProperty('route')
        expect(context).not.toHaveProperty('get')
        expect(context).not.toHaveProperty('register')
        expect(context.decorate('value', 1)).toBeUndefined()
      },
    }], [])
    expect((await app.inject('/unlisted')).statusCode).toBe(404)
  })

  it('rejects startup registration methods on a saved context after ready', async () => {
    let savedContext!: NodePluginContext
    await registry.registerPlugins(app, [{
      name: 'early',
      register(context) {
        savedContext = context
      },
    }], [])
    await app.ready()

    expect(() => savedContext.addHook('onRoute', () => {})).toThrow(/early.*registration.*closed/i)
    expect(() => savedContext.decorate('late', true)).toThrow(/early.*registration.*closed/i)
    expect(app.hasDecorator('late')).toBe(false)
  })

  it('rejects registering new plugins after ready even when register would do nothing', async () => {
    await app.ready()
    await expect(registry.registerPlugins(app, [{
      name: 'late',
      register() {},
    }], [])).rejects.toThrow(/node plugin registration is closed/i)
  })

  it('rejects late public routes through the Fastify hook receiver before listening', async () => {
    await registry.registerPlugins(app, [{
      name: 'on-ready',
      register(context) {
        context.addHook('onReady', async function () {
          this.get('/unlisted', async () => 'late')
        })
      },
    }], [])

    await expect(app.listen({ port: 0 })).rejects.toThrow(/already booted/i)
    expect(app.server.listening).toBe(false)
  })

  it('rejects an after callback route registered through a Fastify-bound decorator', async () => {
    const handler = async () => 'not a Manifest route'
    await registry.registerPlugins(app, [{
      name: 'deferred-routes',
      register(context) {
        context.decorate('registerLater', function (this: FastifyInstance) {
          this.after(() => this.get('/non-manifest', handler))
        })
        const registerLater = context.getDecorator<() => void>('registerLater')
        registerLater()
      },
    }], [{ method: 'GET', url: '/declared' }])
    app.get('/declared', async () => 'Manifest route')

    await expect(app.listen({ port: 0 })).rejects.toThrow(/not declared in the Runtime manifest/i)
    expect(app.server.listening).toBe(false)
  })
})
