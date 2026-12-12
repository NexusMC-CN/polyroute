import Fastify from 'fastify'
import { afterEach, expect, it, vi } from 'vitest'
import { encodeIpcFrame } from '@nexusmc/polyroute-shared'
import { createRuntime, createGoBridgeClient, updateRuntimeBridge } from '../../src/index.js'
import { installRuntimeBridge } from '../../src/bridge/runtime.js'
import { localServer, response } from './ipc/support.js'
import { generation } from '../support/fixture.js'
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
async function echoServer() {
  const server = await localServer((frame, socket) => { if (frame.kind === 3) socket.write(encodeIpcFrame(response(frame))) }); cleanup.push(() => server.close()); return server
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
