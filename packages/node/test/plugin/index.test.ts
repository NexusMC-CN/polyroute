import type { FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'
import { createRuntime } from '@nexusmc/polyroute-node'
import type { PolyRoutePlugin } from '@nexusmc/polyroute-plugin'
import { NODE_READY_PATH, NODE_TOKEN_HEADER } from '@nexusmc/polyroute-shared'
import { generation, headers, nodeRoute, token } from '../support/fixture.js'

describe('Node plugins', () => {
  it('rejects a plugin route declared after the manifest routes and closes startup', async ({ onTestFinished }) => {
    const fixture = await generation([nodeRoute('declared', '/declared')])
    onTestFinished(fixture.cleanup)
    const plugin: PolyRoutePlugin = {
      name: 'deferred-route',
      register(context) {
        context.decorate('registerLate', function (this: FastifyInstance) {
          this.after(() => this.get('/late', async () => 'late'))
        })
        const registerLate = context.getDecorator<() => void>('registerLate')
        registerLate()
      },
    }

    await expect(createRuntime({ ...fixture.options, plugins: [plugin] })).rejects.toThrow(/not declared in the Runtime manifest/i)
  })
  it('declares only effective Node routes to plugins, including aliases and Go HEAD overrides', async ({ onTestFinished }) => {
    const fixture = await generation([
      nodeRoute('view', '/view'),
      nodeRoute('explicit-get', '/explicit'),
      nodeRoute('explicit-head', '/explicit', 'HEAD', { exportName: 'explicitHead' }),
      nodeRoute('go-get', '/go-owned'),
      {
        id: 'go-head', path: '/go-owned', method: 'HEAD', source: 'src/go-owned/route.go',
        language: 'go', runtime: 'go', handlerKey: 'go_head',
      },
    ])
    onTestFinished(fixture.cleanup)
    const registrations: unknown[] = []
    const plugin: PolyRoutePlugin = {
      name: 'route-audit',
      register(context) {
        context.addHook('onRoute', (route) => {
          registrations.push({ url: route.url, method: route.method })
        })
      },
    }
    const runtime = await createRuntime({ ...fixture.options, plugins: [plugin] })
    onTestFinished(() => runtime.close())

    expect(registrations).toEqual([
      { url: '/view', method: ['GET', 'HEAD'] },
      { url: '/explicit', method: 'GET' },
      { url: '/explicit', method: 'HEAD' },
      { url: '/go-owned', method: 'GET' },
    ])
    const goHead = await runtime.inject({ method: 'HEAD', url: '/go-owned', headers: headers('go-get') })
    expect(goHead.statusCode).toBe(502)
  })
  it('checks the private route contract before plugins can answer a request', async ({ onTestFinished }) => {
    const fixture = await generation([nodeRoute('value', '/value/:id')])
    onTestFinished(fixture.cleanup)
    const handled: string[] = []
    const plugin: PolyRoutePlugin = {
      name: 'early-reply',
      register(context) {
        context.addHook('onRequest', async (request, reply) => {
          handled.push(request.url)
          return reply.header('x-plugin', 'early-reply').code(202).send({ plugin: true })
        })
      },
    }
    const runtime = await createRuntime({ ...fixture.options, plugins: [plugin] })
    onTestFinished(() => runtime.close())

    for (const [url, incoming, status] of [
      ['/value/abc', { ...headers('value', { id: 'abc' }), [NODE_TOKEN_HEADER]: 'wrong' }, 401],
      ['/value/abc', headers('somewhere-else', { id: 'abc' }), 502],
      ['/value/abc', headers('value', { id: 'wrong' }), 502],
      ['/absent', headers('value', { id: 'abc' }), 502],
      ['/absent', { [NODE_TOKEN_HEADER]: token }, 404],
    ] as const) {
      const response = await runtime.inject({ url, headers: incoming })
      expect(response.statusCode, url).toBe(status)
      expect(response.headers['x-plugin']).toBeUndefined()
      expect(response.headers['x-executed-handler']).toBeUndefined()
    }

    const readiness = await runtime.inject({ url: NODE_READY_PATH, headers: { [NODE_TOKEN_HEADER]: token } })
    expect(readiness.json()).toEqual({ generationId: 'gen-a', nodeArtifactId: 'node-a' })
    expect(handled).toEqual([])

    const allowed = await runtime.inject({ url: '/value/abc', headers: headers('value', { id: 'abc' }) })
    expect(allowed.statusCode).toBe(202)
    expect(allowed.headers['x-plugin']).toBe('early-reply')
    expect(allowed.json()).toEqual({ plugin: true })
    expect(handled).toEqual(['/value/abc'])
  })

  it('lets route plugins attach local hooks to a GET and HEAD route', async ({ onTestFinished }) => {
    const fixture = await generation([nodeRoute('view', '/view')])
    onTestFinished(fixture.cleanup)
    const registrations: unknown[] = []
    const plugin: PolyRoutePlugin = {
      name: 'response-header',
      register(context) {
        context.addHook('onRoute', (route) => {
          registrations.push({ url: route.url, method: route.method })
          route.addHook('onRequest', async (request, reply) => {
            reply.header('x-plugin-method', request.method)
          })
        })
      },
    }
    const runtime = await createRuntime({ ...fixture.options, plugins: [plugin] })
    onTestFinished(() => runtime.close())

    expect(registrations).toEqual([{ url: '/view', method: ['GET', 'HEAD'] }])
    for (const method of ['GET', 'HEAD'] as const) {
      const response = await runtime.inject({ method, url: '/view', headers: headers('view') })
      expect(response.statusCode).toBe(200)
      expect(response.headers['x-plugin-method']).toBe(method)
      expect(response.headers['x-executed-handler']).toBe('handler')
      if (method === 'HEAD') expect(response.body).toBe('')
    }
  })
})
