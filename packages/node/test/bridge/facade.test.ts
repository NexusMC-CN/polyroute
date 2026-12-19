import Fastify, { type FastifyInstance } from 'fastify'
import { performance } from 'node:perf_hooks'
import { afterEach, expect, it, vi } from 'vitest'
import { encodeIpcFrame } from '@nexusmc-cn/polyroute-shared'
import { createRuntime, createGoBridgeClient, updateRuntimeBridge } from '../../src/index.js'
import { installRuntimeBridge } from '../../src/bridge/runtime.js'
import { localServer, response } from './ipc/support.js'
import { generation } from '../support/fixture.js'
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
async function echoServer() {
  const server = await localServer((frame, socket) => { if (frame.kind === 3) socket.write(encodeIpcFrame(response(frame))) }); cleanup.push(() => server.close()); return server
}
async function recoveryServer() {
  let handshakes = 0, blocked = false, invalid = false
  const held = new Set<import('node:net').Socket>()
  const server = await localServer((frame, socket) => {
    if (frame.kind !== 3 || frame.metadata?.operation === 'wait.bytes') return
    if (frame.metadata?.operation === 'fail.json') socket.write(encodeIpcFrame({ ...response(frame), kind: 5, metadata: { kind: 'business', code: 'REJECTED', message: 'Rejected' }, payload: new Uint8Array() }))
    else socket.write(encodeIpcFrame(response(frame)))
  }, ack => {
    handshakes++
    if (blocked) for (const socket of server.sockets) { socket.cork(); held.add(socket) }
    return invalid ? { ...ack, metadata: { ...ack.metadata, sessionId: 'invalid' } } : ack
  })
  cleanup.push(() => server.close())
  return { ...server, get handshakes() { return handshakes }, set blocked(value: boolean) { blocked = value }, set invalid(value: boolean) { invalid = value }, release() { blocked = false; for (const socket of held) socket.uncork(); held.clear() } }
}
async function disconnect(server: Awaited<ReturnType<typeof recoveryServer>>, facade: NonNullable<FastifyInstance['polyrouteGo']>) {
  const count = server.requests.length
  const old = facade.callBytes('wait.bytes', Uint8Array.of(1)).catch(error => error.kind)
  await vi.waitFor(() => expect(server.requests).toHaveLength(count + 1))
  for (const socket of server.sockets) socket.destroy()
  expect(await old).toBe('unavailable')
}
it('authenticates before Fastify plugin registration/onReady and exposes JSON/bytes', async () => {
  const server = await echoServer(), fixture = await generation([], { gatewayArtifactId: 'gateway' }); cleanup.push(fixture.cleanup)
  let registered = false, ready = false
  const runtime = await createRuntime({ ...fixture.options, goBridge: server.connection, plugins: [{ name: 'bridge-check', plugin: async app => {
    expect(await app.polyrouteGo!.callJson('echo.json', { ready: true })).toEqual({ ready: true }); registered = true
    app.addHook('onReady', async () => { expect(await app.polyrouteGo!.callBytes('echo.bytes', Uint8Array.of(0,255))).toEqual(Uint8Array.of(0,255)); ready = true })
  } }] }); cleanup.push(() => runtime.close())
  expect(registered).toBe(true); expect(ready).toBe(true)
  await expect((runtime.polyrouteGo as any).request({ method: 'GET', path: '/old' })).rejects.toMatchObject({ code: 'BRIDGE_V1_REMOVED' })
})
it('does not become ready after a failed handshake', async () => {
  const server = await localServer(undefined, ack => ({ ...ack, metadata: { ...ack.metadata, clientNonce: 'wrong' } })); cleanup.push(() => server.close())
  const fixture = await generation([], { gatewayArtifactId: 'gateway' }); cleanup.push(fixture.cleanup)
  let registered = false
  await expect(createRuntime({ ...fixture.options, goBridge: server.connection, plugins: [{ name: 'must-not-run', plugin: async () => { registered = true } }] })).rejects.toMatchObject({ kind: 'protocol' })
  expect(registered).toBe(false)
})
it('keeps the old connection until replacement handshakes and serializes concurrent rebinds', async () => {
  const first = await echoServer(), second = await echoServer(), third = await echoServer()
  const app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, first.connection)
  const facade = app.polyrouteGo
  const one = updateRuntimeBridge(app, second.connection), two = updateRuntimeBridge(app, third.connection)
  await Promise.all([one, two]); expect(app.polyrouteGo).toBe(facade)
  expect(await facade!.callBytes('echo.bytes', Uint8Array.of(3))).toEqual(Uint8Array.of(3))
  expect(third.requests).toHaveLength(1); expect(second.requests).toHaveLength(0)
  await vi.waitFor(() => expect(first.sockets.size).toBe(0))
  await vi.waitFor(() => expect(second.sockets.size).toBe(0))
})
it('preserves active calls after a replacement fails or has another artifact', async () => {
  const first = await echoServer(), invalid = await localServer(undefined, ack => ({ ...ack, metadata: { ...ack.metadata, sessionId: 'invalid' } })); cleanup.push(() => invalid.close())
  const app = Fastify(); cleanup.push(() => app.close()); await installRuntimeBridge(app, first.connection)
  await expect(updateRuntimeBridge(app, invalid.connection)).rejects.toMatchObject({ kind: 'protocol' })
  await expect(updateRuntimeBridge(app, { ...first.connection, gatewayArtifactId: 'other' })).rejects.toThrow(/artifact/i)
  expect(await app.polyrouteGo!.callJson('echo.json', { alive: true })).toEqual({ alive: true })
})
it('closes all calls and rejects rebind after runtime close', async () => {
  const server = await localServer(); cleanup.push(() => server.close())
  const app = Fastify(); cleanup.push(() => app.close()); await installRuntimeBridge(app, server.connection)
  const calls = Array.from({ length: 70 }, () => app.polyrouteGo!.callBytes('wait.bytes', new Uint8Array()).catch(error => error.kind))
  await app.close(); expect((await Promise.all(calls)).every(kind => kind === 'unavailable')).toBe(true)
  await expect(updateRuntimeBridge(app, server.connection)).rejects.toMatchObject({ kind: 'unavailable' })
})
it('makes the standalone constructor asynchronous and rejects v1 rather than falling back', async () => {
  const server = await echoServer(), client = await createGoBridgeClient(server.connection); cleanup.push(() => client.close())
  expect(await client.callJson('echo.json', null)).toBe(null)
  await expect(createGoBridgeClient({ protocolVersion: 1 } as any)).rejects.toMatchObject({ code: 'BRIDGE_V1_REMOVED' })
})
it('recovers one managed session for concurrent new calls without replaying an old call', async () => {
  const server = await recoveryServer(), app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, server.connection)
  const facade = app.polyrouteGo!
  await disconnect(server, facade)
  expect(await Promise.all([facade.callJson('echo.json', { fresh: 1 }), facade.callJson('echo.json', { fresh: 2 })])).toEqual([{ fresh: 1 }, { fresh: 2 }])
  expect(server.handshakes).toBe(2); expect(app.polyrouteGo).toBe(facade)
  expect(server.requests.filter(frame => frame.metadata?.operation === 'wait.bytes')).toHaveLength(1)
})
it('counts recovery handshake time against each new call deadline without sending expired calls', async () => {
  const server = await recoveryServer(), app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, server.connection); await disconnect(server, app.polyrouteGo!)
  server.blocked = true
  await expect(app.polyrouteGo!.callBytes('echo.bytes', Uint8Array.of(2), { timeoutMs: 40 })).rejects.toMatchObject({ kind: 'timeout' })
  expect(server.handshakes).toBe(2); expect(server.requests).toHaveLength(1)
  server.release()
  expect(await app.polyrouteGo!.callBytes('echo.bytes', Uint8Array.of(3))).toEqual(Uint8Array.of(3))
  expect(server.requests).toHaveLength(2); expect(server.handshakes).toBe(2)
})
it('cancels recovery waiters and does not start recovery for already aborted calls', async () => {
  const server = await recoveryServer(), app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, server.connection); await disconnect(server, app.polyrouteGo!)
  const controller = new AbortController(); controller.abort()
  await expect(app.polyrouteGo!.callJson('echo.json', null, { signal: controller.signal })).rejects.toMatchObject({ kind: 'cancelled' })
  expect(server.handshakes).toBe(1)
  server.blocked = true
  const waiting = new AbortController(), cancelled = app.polyrouteGo!.callJson('echo.json', null, { signal: waiting.signal }).catch(error => error.kind)
  await vi.waitFor(() => expect(server.handshakes).toBe(2)); waiting.abort()
  expect(await cancelled).toBe('cancelled'); expect(server.requests).toHaveLength(1)
  server.release(); expect(await app.polyrouteGo!.callJson('echo.json', { after: true })).toEqual({ after: true })
  expect(server.handshakes).toBe(2)
})
it('snapshots new inputs before waiting for recovery', async () => {
  const server = await recoveryServer(), app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, server.connection); await disconnect(server, app.polyrouteGo!)
  server.blocked = true
  const bytes = Uint8Array.of(1), value = { number: 1 }
  const calls = [app.polyrouteGo!.callBytes('echo.bytes', bytes).catch(error => error.kind), app.polyrouteGo!.callJson('echo.json', value).catch(error => error.kind)]
  bytes.fill(9); value.number = 9
  await vi.waitFor(() => expect(server.handshakes).toBe(2)); server.release()
  expect(await Promise.all(calls)).toEqual([Uint8Array.of(1), { number: 1 }])
})
it('bounds recovery admission and releases cancelled waiting payloads', async () => {
  const server = await recoveryServer(), app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, server.connection); await disconnect(server, app.polyrouteGo!); server.blocked = true
  const controller = new AbortController()
  const calls = Array.from({ length: 7 }, () => app.polyrouteGo!.callBytes('echo.bytes', new Uint8Array(1048576), { signal: controller.signal }).catch(error => error.kind))
  await expect(app.polyrouteGo!.callBytes('echo.bytes', new Uint8Array(1048576))).rejects.toMatchObject({ kind: 'overload' })
  controller.abort(); expect(await Promise.all(calls)).toEqual(Array(7).fill('cancelled'))
  const admitted = app.polyrouteGo!.callBytes('echo.bytes', new Uint8Array(1048576)).catch(error => error.kind)
  await vi.waitFor(() => expect(server.handshakes).toBe(2)); server.release()
  expect(await admitted).toBeInstanceOf(Uint8Array); expect(server.requests).toHaveLength(2)
})
it('validates new calls before starting recovery and observes options side effects', async () => {
  const server = await recoveryServer(), app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, server.connection); await disconnect(server, app.polyrouteGo!)
  await expect(app.polyrouteGo!.callJson('invalid!', null)).rejects.toMatchObject({ kind: 'input' })
  await expect(app.polyrouteGo!.callJson('echo.json', null, { timeoutMs: 0 })).rejects.toMatchObject({ kind: 'input' })
  const controller = new AbortController()
  await expect(app.polyrouteGo!.callJson('echo.json', null, { signal: controller.signal, get timeoutMs() { controller.abort(); return 1000 } })).rejects.toMatchObject({ kind: 'cancelled' })
  expect(server.handshakes).toBe(1)
})
it('backs off failed recovery handshakes from one second to thirty seconds and resets after success', async () => {
  const server = await recoveryServer(), app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, server.connection); await disconnect(server, app.polyrouteGo!)
  const originalNow = performance.now.bind(performance); let offset = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => originalNow() + offset)
  try {
    server.invalid = true
    await expect(app.polyrouteGo!.callJson('echo.json', null)).rejects.toMatchObject({ kind: 'protocol' })
    let attempts = 2
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      offset += delay - 100
      await expect(app.polyrouteGo!.callJson('echo.json', null)).rejects.toMatchObject({ kind: 'unavailable' })
      expect(server.handshakes).toBe(attempts)
      offset += 200
      await expect(app.polyrouteGo!.callJson('echo.json', null)).rejects.toMatchObject({ kind: 'protocol' })
      expect(server.handshakes).toBe(++attempts)
    }
    server.invalid = false; offset += 30100
    expect(await app.polyrouteGo!.callJson('echo.json', { restored: true })).toEqual({ restored: true })
    await disconnect(server, app.polyrouteGo!); server.invalid = true
    await expect(app.polyrouteGo!.callJson('echo.json', null)).rejects.toMatchObject({ kind: 'protocol' })
    offset += 1100
    await expect(app.polyrouteGo!.callJson('echo.json', null)).rejects.toMatchObject({ kind: 'protocol' })
  } finally { clock.mockRestore() }
})
it('keeps business failures, individual timeouts and cancellation on the authenticated session', async () => {
  const server = await recoveryServer(), app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, server.connection)
  await expect(app.polyrouteGo!.callJson('fail.json', null)).rejects.toMatchObject({ kind: 'business', code: 'REJECTED' })
  await expect(app.polyrouteGo!.callBytes('wait.bytes', new Uint8Array(), { timeoutMs: 20 })).rejects.toMatchObject({ kind: 'timeout' })
  const controller = new AbortController(), cancelled = app.polyrouteGo!.callBytes('wait.bytes', new Uint8Array(), { signal: controller.signal }).catch(error => error.kind)
  controller.abort(); expect(await cancelled).toBe('cancelled')
  expect(await app.polyrouteGo!.callJson('echo.json', null)).toBe(null)
  expect(server.handshakes).toBe(1)
})
it('lets explicit replacement supersede an older recovery and updates the next recovery target', async () => {
  const first = await recoveryServer(), second = await recoveryServer(), app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, first.connection); const facade = app.polyrouteGo!
  await disconnect(first, facade); first.blocked = true
  const stale = facade.callJson('echo.json', { stale: true }).catch(error => error.kind)
  await vi.waitFor(() => expect(first.handshakes).toBe(2))
  await updateRuntimeBridge(app, second.connection)
  await vi.waitFor(() => expect(first.sockets.size).toBe(0), { timeout: 300 })
  first.release()
  expect(await stale).toBe('unavailable')
  expect(await facade.callJson('echo.json', { second: true })).toEqual({ second: true })
  await vi.waitFor(() => expect(first.sockets.size).toBe(0))
  await disconnect(second, facade)
  expect(await facade.callJson('echo.json', null)).toBe(null)
  expect(second.handshakes).toBe(2); expect(first.handshakes).toBe(2)
})
it('keeps the prior recovery target when explicit replacement authentication fails', async () => {
  const first = await recoveryServer(), second = await recoveryServer(), app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, first.connection); await disconnect(first, app.polyrouteGo!); second.invalid = true
  await expect(updateRuntimeBridge(app, second.connection)).rejects.toMatchObject({ kind: 'protocol' })
  expect(await app.polyrouteGo!.callJson('echo.json', { first: true })).toEqual({ first: true })
  expect(first.handshakes).toBe(2); expect(second.requests).toHaveLength(0)
})
it.each(['recovery', 'replacement'])('closes waiters immediately and reclaims a pending %s connection', async mode => {
  const first = await recoveryServer(), second = await recoveryServer(), app = Fastify(); cleanup.push(() => app.close())
  await installRuntimeBridge(app, first.connection)
  let pending: Promise<unknown>, waiting: Promise<unknown> | undefined
  const target = mode === 'recovery' ? first : second
  target.blocked = true
  if (mode === 'recovery') {
    await disconnect(first, app.polyrouteGo!)
    pending = waiting = app.polyrouteGo!.callJson('echo.json', null).catch(error => error.kind)
  } else pending = updateRuntimeBridge(app, second.connection).catch(error => error.kind)
  await vi.waitFor(() => expect(target.handshakes).toBe(mode === 'recovery' ? 2 : 1))
  const closing = app.polyrouteGo!.close()
  if (waiting) expect(await waiting).toBe('unavailable')
  const closedPromptly = await Promise.race([closing.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 300))])
  target.release(); await closing
  expect(closedPromptly).toBe(true)
  expect(await pending).toBe('unavailable')
  await vi.waitFor(() => expect(target.sockets.size).toBe(0))
  await expect(app.polyrouteGo!.callJson('echo.json', null)).rejects.toMatchObject({ kind: 'unavailable' })
})
it('leaves standalone clients closed after a disconnected session', async () => {
  const server = await recoveryServer(), client = await createGoBridgeClient(server.connection); cleanup.push(() => client.close())
  await disconnect(server, client)
  await expect(client.callJson('echo.json', null)).rejects.toMatchObject({ kind: 'unavailable' })
  expect(server.handshakes).toBe(1)
})
