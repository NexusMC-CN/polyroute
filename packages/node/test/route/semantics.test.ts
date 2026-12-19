import { describe, expect, it } from 'vitest'
import { createRuntime } from '@nexusmc-cn/polyroute-node'
import type { RuntimeRoute } from '@nexusmc-cn/polyroute-core'
import { NODE_TOKEN_HEADER } from '@nexusmc-cn/polyroute-shared'
import { generation, headers, nodeRoute, token } from '../support/fixture.js'

const goHead: RuntimeRoute = {
  id: 'go-head', path: '/shared/:slug', method: 'HEAD', source: 'src/shared/route.go',
  language: 'go', runtime: 'go', handlerKey: 'go_head',
}

describe('Fastify route semantics', () => {
  it('uses normalized encoded paths for method detection without marking handler 404 as a router miss', async ({ onTestFinished }) => {
    const fixture = await generation([])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime({ ...fixture.options, routeMode: 'discover', plugins: [{
      name: 'encoded', plugin: async app => {
        app.get('/caf@', async () => 'ok')
        app.get('/missing@', async (_request, reply) => reply.callNotFound())
      },
    }] })
    onTestFinished(() => runtime.close())
    for (const method of ['POST', 'OPTIONS'] as const) {
      const response = await runtime.inject({ method, url: '/caf%40', headers: { [NODE_TOKEN_HEADER]: token } })
      expect(response.statusCode).toBe(405)
      expect(response.headers.allow).toBe('GET, HEAD')
    }
    const intentional = await runtime.inject({ url: '/missing%40', headers: { [NODE_TOKEN_HEADER]: token } })
    expect(intentional.statusCode).toBe(404)
    expect(intentional.headers['x-polyroute-node-miss']).toBeUndefined()
  })

  it('rejects late route mutation even during direct strict startup', async ({ onTestFinished }) => {
    const fixture = await generation([{ id: 'declared', path: '/declared', method: 'POST', source: 'plugin.mjs', language: 'plugin', runtime: 'node', pluginName: 'late' }])
    onTestFinished(fixture.cleanup)
    let failure: unknown
    try {
      const runtime = await createRuntime({ ...fixture.options, plugins: [{ name: 'late', plugin: async app => {
      app.addHook('onRoute', route => { if (route.url === '/declared') route.url = '/undeclared' })
      app.post('/declared', async () => 'changed')
      } }] })
      await runtime.close()
    } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toMatch(/changed.*registration/)
  })

  it('registers HEAD aliases where the manifest has no explicit HEAD', async ({ onTestFinished }) => {
    const fixture = await generation([
      nodeRoute('get-fallback', '/fallback'),
      nodeRoute('get-head', '/head'),
      nodeRoute('explicit', '/head', 'HEAD', { exportName: 'explicitHead' }),
      nodeRoute('node-shared', '/shared/:id'),
      goHead,
    ])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime(fixture.options)
    onTestFinished(() => runtime.close())

    const fallback = await runtime.inject({ method: 'HEAD', url: '/fallback', headers: headers('get-fallback') })
    expect(fallback.statusCode).toBe(200)
    expect(fallback.headers['x-executed-handler']).toBe('handler')
    expect(fallback.headers['x-request-method']).toBe('HEAD')
    expect(fallback.body).toBe('')
    const explicit = await runtime.inject({ method: 'HEAD', url: '/head', headers: headers('explicit') })
    expect(explicit.statusCode).toBe(200)
    expect(explicit.headers['x-executed-handler']).toBe('explicit-head')
    expect(explicit.body).toBe('')
    const shared = await runtime.inject({ method: 'HEAD', url: '/shared/a', headers: headers('node-shared', { id: 'a' }) })
    expect(shared.statusCode).toBe(405)
    expect(shared.headers.allow).toBe('GET, HEAD')
    expect(shared.headers['x-polyroute-node-miss']).toBe('1')
    expect(shared.headers['x-executed-handler']).toBeUndefined()
  })

  it('uses Fastify path specificity for crossing routes and aliases, preserving case and trailing slash', async ({ onTestFinished }) => {
    const fixture = await generation([
      nodeRoute('dynamic', '/:group/me'),
      nodeRoute('static-first', '/users/:id'),
      nodeRoute('exact', '/users/me'),
      nodeRoute('exact-trailing', '/users/me/'),
      nodeRoute('articles', '/articles/:id'),
      nodeRoute('other-latest', '/:group/latest'),
    ])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime(fixture.options)
    onTestFinished(() => runtime.close())
    for (const [url, id, params] of [
      ['/users/me?term=skip', 'exact', {}],
      ['/users/me/', 'exact-trailing', {}],
      ['/Users/me', 'dynamic', { group: 'Users' }],
      ['/users/123', 'static-first', { id: '123' }],
      ['/articles/latest', 'articles', { id: 'latest' }],
    ] as const) {
      for (const method of ['GET', 'HEAD'] as const) {
        const response = await runtime.inject({ method, url, headers: headers(id, params) })
        expect(response.statusCode, `${method} ${url}`).toBe(200)
      }
    }
  })

  it('executes only registered OPTIONS handlers and delegates public method errors to the Gateway', async ({ onTestFinished }) => {
    const fixture = await generation([
      nodeRoute('get', '/get'), nodeRoute('explicit-options', '/options', 'OPTIONS', { exportName: 'options' }),
    ])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime(fixture.options)
    onTestFinished(() => runtime.close())
    const explicit = await runtime.inject({ method: 'OPTIONS', url: '/options', headers: headers('explicit-options') })
    expect(explicit.statusCode).toBe(204)
    expect(explicit.headers['x-executed-handler']).toBe('options')
    for (const method of ['OPTIONS', 'POST'] as const) {
      const unknown = await runtime.inject({ method, url: '/get', headers: { [NODE_TOKEN_HEADER]: token } })
      expect(unknown.statusCode).toBe(405)
      expect(unknown.headers.allow).toBe('GET, HEAD')
      expect(unknown.headers['x-polyroute-node-miss']).toBe('1')
    }  })

  it('matches once-decoded path segments and preserves the original HTTP target', async ({ onTestFinished }) => {
    const fixture = await generation([
      nodeRoute('value', '/value/:id'), nodeRoute('punctuation', '/café@work;room'),
    ])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime(fixture.options)
    onTestFinished(() => runtime.close())
    const raw = '/caf%C3%A9%40work%3Broom?term=%2F'
    const staticResponse = await runtime.inject({ url: raw, headers: headers('punctuation') })
    expect(staticResponse.statusCode).toBe(200)
    expect(staticResponse.json().originalUrl).toBe(raw)

    for (const [segment, id] of [['%252F', '%2F'], ['한글@', '한글@'], ['x'.repeat(200), 'x'.repeat(200)]]) {
      const dynamic = await runtime.inject({ url: '/value/' + segment, headers: headers('value', { id }) })
      expect(dynamic.statusCode, segment).toBe(200)
      expect(dynamic.json().params).toEqual({ id })
    }
  })
})
