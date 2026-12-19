import { request } from 'node:http'
import { symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { RuntimeRoute } from '@nexusmc-cn/polyroute-core'
import { createRuntime, startRuntime } from '@nexusmc-cn/polyroute-node'
import { NODE_PROBE_HEADER, NODE_READY_PATH, NODE_TOKEN_HEADER, ROUTE_PARAMS_HEADER } from '@nexusmc-cn/polyroute-shared'
import { generation, headers, nodeRoute, token } from '../support/fixture.js'

describe('manifest runtime', () => {
  it('runs TypeScript and ReScript exports with the original Fastify request and reply', async ({ onTestFinished }) => {
    const fixture = await generation([
      nodeRoute('ts-value', '/value/:id'),
      nodeRoute('rescript-value', '/script/:id', 'GET', { language: 'rescript' }),
    ])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime(fixture.options)
    onTestFinished(() => runtime.close())
    const response = await runtime.inject({
      url: '/value/%E8%A5%BF%E5%AE%89?details=one', headers: headers('ts-value', { id: '西安' }),
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers['x-executed-handler']).toBe('handler')
    expect(response.json()).toEqual({
      method: 'GET', params: { id: '西安' }, query: { details: 'one' }, routeId: 'ts-value',
      originalUrl: '/value/%E8%A5%BF%E5%AE%89?details=one',
    })
    const rescript = await runtime.inject({ url: '/script/42', headers: headers('rescript-value', { id: '42' }) })
    expect(rescript.statusCode).toBe(200)
    expect(rescript.json().params).toEqual({ id: '42' })
  })

  it('authenticates readiness and handlers with the startup token', async ({ onTestFinished }) => {
    const fixture = await generation([nodeRoute('health', '/health')])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime(fixture.options)
    onTestFinished(() => runtime.close())
    const readiness = await runtime.inject({
      url: NODE_READY_PATH, headers: { [NODE_TOKEN_HEADER]: token, [NODE_PROBE_HEADER]: '1' },
    })
    expect(readiness.statusCode).toBe(200)
    expect(readiness.json()).toEqual({ generationId: 'gen-a', nodeArtifactId: 'node-a' })
    expect((await runtime.inject({ url: NODE_READY_PATH })).statusCode).toBe(401)
    const unauthorized = await runtime.inject({
      url: '/health', headers: { ...headers('health'), [NODE_TOKEN_HEADER]: 'wrong' },
    })
    expect(unauthorized.statusCode).toBe(401)
    expect(unauthorized.headers['x-executed-handler']).toBeUndefined()
  })

  it('hides the Gateway miss challenge from handlers and authenticates genuine router misses', async ({ onTestFinished }) => {
    const fixture = await generation([nodeRoute('health', '/health')])
    onTestFinished(fixture.cleanup)
    await writeFile(join(fixture.root, 'node', 'handlers.mjs'), [
      'export function handler(request, reply) {',
      '  return reply.send({ header: request.headers["x-polyroute-node-miss-challenge"] ?? null, raw: request.raw.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "x-polyroute-node-miss-challenge") })',
      '}',
    ].join('\n'))
    const runtime = await createRuntime(fixture.options)
    onTestFinished(() => runtime.close())
    const challenge = '0123456789abcdef'.repeat(4)
    const handled = await runtime.inject({
      url: '/health',
      headers: { ...headers('health'), 'x-polyroute-node-miss-challenge': challenge },
    })
    expect(handled.json()).toEqual({ header: null, raw: [] })
    const miss = await runtime.inject({
      url: '/absent',
      headers: { [NODE_TOKEN_HEADER]: token, 'x-polyroute-node-miss-challenge': challenge },
    })
    expect(miss.statusCode).toBe(404)
    expect(miss.headers['x-polyroute-node-miss']).toBe(challenge)
  })

  it('rejects application routes that collide with the Gateway readiness endpoint', async ({ onTestFinished }) => {
    const fixture = await generation([nodeRoute('app-ready', NODE_READY_PATH)])
    onTestFinished(fixture.cleanup)
    await expect(createRuntime(fixture.options)).rejects.toThrow(/reserved by the Gateway/i)
  })
  it.each(['missingExport', 'badHandler'])('refuses to start with invalid export %s', async (exportName) => {
    const fixture = await generation([
      nodeRoute('first', '/first'), nodeRoute('broken', '/broken', 'GET', { exportName }),
    ])
    onTestFinished(fixture.cleanup)
    await expect(startRuntime(fixture.options)).rejects.toThrow(/broken.*export/i)
  })
  it('checks the artifact ID before importing any handler module', async ({ onTestFinished }) => {
    const fixture = await generation([nodeRoute('health', '/health')], { nodeArtifactId: 'wrong-artifact' })
    onTestFinished(fixture.cleanup)
    await writeFile(join(fixture.root, 'node', 'handlers.mjs'), 'throw new Error("unexpected import")')
    await expect(createRuntime(fixture.options)).rejects.toThrow(/nodeArtifactId/)
  })

  it('validates manifest schema before creating the Fastify server', async ({ onTestFinished }) => {
    const fixture = await generation([], { manifestVersion: 99 as 1 })
    onTestFinished(fixture.cleanup)
    await expect(createRuntime(fixture.options)).rejects.toThrow(/manifestVersion/)
  })

  it.each(['TRACE', 'CONNECT'])('rejects an out-of-scope %s manifest before it can serve', async (method) => {
    const fixture = await generation([nodeRoute('outside-preview', '/preview', method as RuntimeRoute['method'])])
    onTestFinished(fixture.cleanup)
    const startup = startRuntime(fixture.options).then(async ({ runtime }) => {
      await runtime.close()
      return 'unexpectedly started'
    })
    await expect(startup).rejects.toThrow(/method/i)
  })

  it('rejects a node module reached through a link outside the generation', async ({ onTestFinished }) => {
    const fixture = await generation([nodeRoute('external', '/external', 'GET', { entry: 'node/outside/handlers.mjs' })])
    onTestFinished(fixture.cleanup)
    const outside = await generation([])
    onTestFinished(outside.cleanup)
    await symlink(join(outside.root, 'node'), join(fixture.root, 'node', 'outside'), 'junction')
    await expect(createRuntime(fixture.options)).rejects.toThrow(/external.*generation/i)
  })

  it.each([
    ['wrong Route ID', headers('somewhere-else', { id: 'abc' })],
    ['wrong parameter value', headers('selected', { id: 'xyz' })],
    ['extra parameter', headers('selected', { id: 'abc', extra: '1' })],
    ['malformed params', { ...headers('selected'), [ROUTE_PARAMS_HEADER]: '!' }],
    ['missing metadata', { [NODE_TOKEN_HEADER]: token }],
  ])('routes through Fastify regardless of legacy Gateway metadata (%s)', async (_case, incomingHeaders) => {
    const fixture = await generation([nodeRoute('selected', '/value/:id')])
    onTestFinished(fixture.cleanup)
    const runtime = await createRuntime(fixture.options)
    onTestFinished(() => runtime.close())
    const response = await runtime.inject({ url: '/value/abc', headers: incomingHeaders })
    expect(response.statusCode).toBe(200)
    expect(response.headers['x-executed-handler']).toBe('handler')
  })

  it('starts a private HTTP server on an available loopback port', async ({ onTestFinished }) => {
    const fixture = await generation([])
    onTestFinished(fixture.cleanup)
    const { runtime, endpoint } = await startRuntime(fixture.options)
    onTestFinished(() => runtime.close())
    expect(runtime.server.address()).toMatchObject({ address: '127.0.0.1' })
    const response = await fetch(new URL(NODE_READY_PATH, endpoint), {
      headers: { [NODE_TOKEN_HEADER]: token, [NODE_PROBE_HEADER]: '1' },
    })
    expect(await response.json()).toEqual({ generationId: 'gen-a', nodeArtifactId: 'node-a' })
  })

  it('rejects an empty startup token before listening', async ({ onTestFinished }) => {
    const fixture = await generation([])
    onTestFinished(fixture.cleanup)
    await expect(startRuntime({ ...fixture.options, token: '' })).rejects.toThrow(/token/i)
  })

  it('rejects invalid raw path segments before invoking a handler over HTTP', async ({ onTestFinished }) => {
    const fixture = await generation([nodeRoute('value', '/value/:id')])
    onTestFinished(fixture.cleanup)
    const { runtime, endpoint } = await startRuntime(fixture.options)
    onTestFinished(() => runtime.close())
    const address = new URL(endpoint)
    for (const target of ['/value/%2F', '/value/%5c', '/value/%2e', '/value/..', '/value/%FF', '/value/%']) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request({
          hostname: address.hostname, port: address.port, path: target, headers: headers('value'),
        }, (response) => {
          response.resume()
          resolve(response.statusCode)
        })
        req.on('error', reject)
        req.end()
      })
      expect(status, target).toBe(400)
    }
  })
})
