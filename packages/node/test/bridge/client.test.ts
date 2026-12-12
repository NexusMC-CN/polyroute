import { createServer, type RequestListener } from 'node:http'
import { once } from 'node:events'
import { expect, it, vi, onTestFinished, type TestContext } from 'vitest'
// Frozen v1 experiment: production uses only the async v2 constructor tested in facade.test.ts.
import { createGoBridgeClient } from '../../../../fixtures/bridge-ipc/src/bridge/http.js'

async function fixture(done: TestContext['onTestFinished'], handler: RequestListener, options = {}) {
  const server = createServer((request, response) => {
    response.setHeader('x-polyroute-bridge-artifact', 'gateway-a')
    response.setHeader('x-polyroute-bridge-protocol', '1')
    response.setHeader('content-type', 'application/json')
    handler(request, response)
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  done(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const address = server.address() as { port: number }
  const client = createGoBridgeClient({ protocolVersion: 1, endpoint: 'http://127.0.0.1:' + address.port,
    token: 'private-token', gatewayArtifactId: 'gateway-a', maxRequestBodyBytes: 1024, maxResponseBodyBytes: 1024,
    requestTimeoutMs: 2000, ...options })
  done(() => client.close())
  return client
}

it('sends concurrent JSON requests with isolated correlation IDs and protected identity', async ({ onTestFinished }) => {
  const ids = new Set<string>()
  const client = await fixture(onTestFinished, (req, res) => {
    expect(req.headers['x-polyroute-bridge-token']).toBe('private-token')
    expect(req.headers['x-polyroute-bridge-artifact']).toBe('gateway-a')
    expect(Number(req.headers['x-polyroute-bridge-deadline'])).toBeGreaterThan(Date.now())
    ids.add(String(req.headers['x-polyroute-bridge-request']))
    res.setHeader('set-cookie', ['a=1', 'b=2'])
    let body = ''; req.on('data', data => { body += data }); req.on('end', () => res.end(body))
  })
  const responses = await Promise.all(Array.from({ length: 10 }, (_, index) => client.request({ method: 'POST', path: '/quote?q=1', json: { index } })))
  expect(await Promise.all(responses.map(response => response.json()))).toEqual(Array.from({ length: 10 }, (_, index) => ({ index })))
  expect(responses[0]!.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
  expect(ids.size).toBe(10)
})

it('validates unsafe JSON, request limits and origin escapes before sending', async ({ onTestFinished }) => {
  let sent = 0
  const client = await fixture(onTestFinished, (_req, res) => { sent++; res.end('{}') })
  for (const input of [
    { method: 'POST', path: '/quote', json: { id: 9007199254740992 } },
    { method: 'POST', path: '/quote', json: 'a'.repeat(2048) },
    { method: 'GET', path: '//example.com' }, { method: 'GET', path: '/a/../quote' },
    { method: 'GET', path: '/%2e%2e/quote' }, { method: 'GET', path: '/__polyroute/ready' },
    { method: 'GET', path: '/quote', json: {} },
  ]) await expect(client.request(input)).rejects.toMatchObject({ kind: 'input' })
  expect(sent).toBe(0)
})

it('keeps business status and response separate from infrastructure errors', async ({ onTestFinished }) => {
  const client = await fixture(onTestFinished, (_req, res) => { res.statusCode = 409; res.end('{"code":"SOLD_OUT"}') })
  const error = await client.request({ method: 'POST', path: '/quote', json: {} }).catch(error => error)
  expect(error).toMatchObject({ kind: 'business', status: 409 })
  expect(await error.response.json()).toEqual({ code: 'SOLD_OUT' })
})

it('keeps two applications and their client close lifetimes independent', async ({ onTestFinished }) => {
  const first = await fixture(onTestFinished, (_req, res) => res.end('{"app":"first"}'))
  const second = await fixture(onTestFinished, (_req, res) => res.end('{"app":"second"}'))
  expect(await (await first.request({ method: 'GET', path: '/quote' })).json()).toEqual({ app: 'first' })
  expect(await (await second.request({ method: 'GET', path: '/quote' })).json()).toEqual({ app: 'second' })
  await first.close()
  expect(await (await second.request({ method: 'GET', path: '/quote' })).json()).toEqual({ app: 'second' })
})

it.each(['identity', 'json', 'redirect', 'oversized'])('rejects invalid %s responses', async mode => {
  const client = await fixture(onTestFinished, (_req, res) => {
    if (mode === 'identity') res.setHeader('x-polyroute-bridge-artifact', 'another-gateway')
    if (mode === 'redirect') { res.statusCode = 302; res.setHeader('location', 'http://example.com') }
    if (mode === 'oversized') { res.write('a'.repeat(2048)); return }
    res.end(mode === 'json' ? '{bad' : '{}')
  })
  await expect(client.request({ method: 'GET', path: '/quote' })).rejects.toMatchObject({ kind: 'protocol' })
})

it('distinguishes deadline and caller cancellation and closes the actual connection', async ({ onTestFinished }) => {
  let closed = 0
  const client = await fixture(onTestFinished, (_req, res) => { res.on('close', () => closed++) })
  await expect(client.request({ method: 'GET', path: '/slow', timeoutMs: 50 })).rejects.toMatchObject({ kind: 'timeout' })
  const controller = new AbortController()
  const request = client.request({ method: 'GET', path: '/slow', signal: controller.signal })
  setTimeout(() => controller.abort(), 50)
  await expect(request).rejects.toMatchObject({ kind: 'cancelled' })
  await vi.waitFor(() => expect(closed).toBe(2))
  await client.close()
  await expect(client.request({ method: 'GET', path: '/slow' })).rejects.toMatchObject({ kind: 'unavailable' })
})
