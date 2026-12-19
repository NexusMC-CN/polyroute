import { afterEach, expect, it, vi } from 'vitest'
import { getEventListeners } from 'node:events'
import { Socket } from 'node:net'
import { encodeIpcFrame } from '@nexusmc-cn/polyroute-shared'
import { connectIpcGoBridge, type IpcGoBridgeClient } from '../../../src/bridge/ipc/client.js'
import { localServer, response } from './support.js'
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
async function setup(echo = false) {
  const server = await localServer(echo ? (frame, socket) => { if (frame.kind === 3) socket.write(encodeIpcFrame(response(frame))) } : undefined)
  cleanup.push(() => server.close())
  const client = await connectIpcGoBridge(server.connection); cleanup.push(() => client.close())
  return { server, client }
}
it('supports concurrent JSON/bytes calls and snapshots inputs before returning', async () => {
  const { client } = await setup(true)
  const source = Uint8Array.of(9, 0, 255, 8).subarray(1, 3)
  Object.defineProperty(source, Symbol.iterator, { value() { throw new Error('iterator executed') } })
  const bytes = client.callBytes('echo.bytes', source); source.fill(7)
  const object = { value: [1, 2] }, json = client.callJson('echo.json', object); object.value.fill(7)
  expect(await bytes).toEqual(Uint8Array.of(0, 255)); expect(await json).toEqual({ value: [1, 2] })
  expect(await client.callBytes('echo.bytes', Uint8Array.of(3))).toEqual(Uint8Array.of(3))
})
it.each(['clientNonce', 'gatewayArtifactId', 'sessionId'])('rejects an ACK with incorrect %s', async field => {
  const server = await localServer(undefined, ack => ({ ...ack, metadata: { ...ack.metadata, [field]: 'wrong' } })); cleanup.push(() => server.close())
  await expect(connectIpcGoBridge(server.connection)).rejects.toMatchObject({ kind: 'protocol' })
})
it('keeps cancelled sent calls on the wire and cancels queued calls without CANCEL', async () => {
  const { client, server } = await setup()
  const controllers = Array.from({ length: 64 }, () => new AbortController())
  const sent = controllers.map(controller => client.callBytes('wait.bytes', new Uint8Array(), { signal: controller.signal }).catch(error => error.kind))
  await vi.waitFor(() => expect(server.requests).toHaveLength(64))
  controllers.forEach(controller => controller.abort()); expect(await Promise.all(sent)).toEqual(Array(64).fill('cancelled'))
  const queuedController = new AbortController()
  const queued = client.callBytes('echo.bytes', Uint8Array.of(9), { signal: queuedController.signal }).catch(error => error.kind)
  queuedController.abort(); expect(await queued).toBe('cancelled')
  const waiting = Array.from({ length: 256 }, () => client.callBytes('echo.bytes', new Uint8Array()).catch(error => error.kind))
  await expect(client.callBytes('echo.bytes', new Uint8Array())).rejects.toMatchObject({ kind: 'overload' })
  await vi.waitFor(() => expect(server.cancels).toHaveLength(64))
  expect(server.requests).toHaveLength(64)
  server.respond(response(server.requests[0]!))
  await vi.waitFor(() => expect(server.requests).toHaveLength(65))
  expect(server.cancels).toHaveLength(64)
  await client.close(); expect((await Promise.all(waiting)).every(kind => kind === 'unavailable')).toBe(true)
})
it('retains large payload credit after write callbacks until terminal responses', async () => {
  const { client, server } = await setup()
  const calls = Array.from({ length: 7 }, () => client.callBytes('echo.bytes', new Uint8Array(1048576)).catch(error => error.kind))
  await vi.waitFor(() => expect(server.requests).toHaveLength(7))
  await expect(client.callBytes('echo.bytes', new Uint8Array(1048576))).rejects.toMatchObject({ kind: 'overload' })
  let ran = false; const getter = Object.defineProperty({}, 'x', { enumerable: true, get() { ran = true; return 1 } })
  await expect(client.callJson('echo.json', getter)).rejects.toMatchObject({ kind: 'overload' }); expect(ran).toBe(false)
  server.respond(response(server.requests[0]!)); await calls[0]
  const resumed = client.callBytes('echo.bytes', new Uint8Array(1048576)).catch(error => error.kind)
  await vi.waitFor(() => expect(server.requests).toHaveLength(8))
  await client.close(); await Promise.all([...calls, resumed])
}, 10000)
it('rejects pre-abort and elapsed encoding without sending', async () => {
  const { client, server } = await setup(true), controller = new AbortController(); controller.abort()
  await expect(client.callBytes('echo.bytes', new Uint8Array(), { signal: controller.signal })).rejects.toMatchObject({ kind: 'cancelled' })
  await expect(client.callJson('echo.json', Array(90000).fill(123), { timeoutMs: 1 })).rejects.toMatchObject({ kind: 'timeout' })
  expect(server.requests).toHaveLength(0)
})
it('counts queued time in the deadline and reclaims unsent credit', async () => {
  const { client, server } = await setup()
  const active = Array.from({ length: 64 }, () => client.callBytes('wait.bytes', new Uint8Array()).catch(error => error.kind))
  await vi.waitFor(() => expect(server.requests).toHaveLength(64))
  await expect(client.callBytes('echo.bytes', new Uint8Array(), { timeoutMs: 20 })).rejects.toMatchObject({ kind: 'timeout' })
  expect(server.requests).toHaveLength(64); expect(server.cancels).toHaveLength(0)
  await client.close(); await Promise.all(active)
})
it.each(['mode', 'kind', 'metadata', 'id', 'error'])('fails every call on invalid response %s', async defect => {
  const { client, server } = await setup()
  const call = client.callBytes('echo.bytes', Uint8Array.of(1))
  const rejected = expect(call).rejects.toMatchObject({ kind: 'protocol' })
  await vi.waitFor(() => expect(server.requests).toHaveLength(1))
  const frame = response(server.requests[0]!)
  if (defect === 'mode') frame.mode = 0
  if (defect === 'kind') frame.kind = 3
  if (defect === 'metadata') frame.metadata = undefined
  if (defect === 'id') frame.requestId = 2n
  if (defect === 'error') { frame.kind = 5; frame.payload = new Uint8Array(); frame.metadata = { kind: 'unavailable', code: 'X', message: 'bad' } }
  server.respond(frame); await rejected
  await expect(client.callBytes('echo.bytes', new Uint8Array())).rejects.toMatchObject({ kind: 'unavailable' })
})
it('allows idle sessions but closes a trickled frame on a fixed two second budget', async () => {
  const { client, server } = await setup(true)
  await new Promise(resolve => setTimeout(resolve, 2100))
  expect(await client.callBytes('echo.bytes', Uint8Array.of(1))).toEqual(Uint8Array.of(1))
  const socket = [...server.sockets][0]!
  socket.write(Buffer.from([0x50]))
  await new Promise(resolve => setTimeout(resolve, 1100)); socket.write(Buffer.from([0x52]))
  await new Promise(resolve => setTimeout(resolve, 1100))
  await expect(client.callBytes('echo.bytes', new Uint8Array())).rejects.toMatchObject({ kind: 'unavailable' })
}, 7000)
it('terminates all promises when the peer disconnects and close is idempotent', async () => {
  const { client, server } = await setup()
  const calls = Array.from({ length: 70 }, () => client.callBytes('echo.bytes', new Uint8Array()).catch(error => error.kind))
  for (const socket of server.sockets) socket.destroy()
  expect((await Promise.all(calls)).every(kind => kind === 'unavailable')).toBe(true)
  await client.close(); await client.close()
})
it('bounds writes when an authenticated peer stops reading', async () => {
  const { client, server } = await setup()
  for (const socket of server.sockets) socket.pause()
  const calls = Array.from({ length: 7 }, () => client.callBytes('echo.bytes', new Uint8Array(1048576)).catch(error => error.kind))
  expect((await Promise.all(calls)).every(kind => kind === 'unavailable')).toBe(true)
}, 6000)
it('rejects duplicate terminal responses without completing a different call', async () => {
  const { client, server } = await setup()
  const first = client.callBytes('echo.bytes', Uint8Array.of(1))
  await vi.waitFor(() => expect(server.requests).toHaveLength(1))
  server.respond(response(server.requests[0]!)); expect(await first).toEqual(Uint8Array.of(1))
  const second = client.callBytes('echo.bytes', Uint8Array.of(2))
  const failed = expect(second).rejects.toMatchObject({ kind: 'protocol' })
  server.respond(response(server.requests[0]!)); await failed
})
it('rejects operation names with a trailing line break', async () => {
  const { client, server } = await setup(true)
  await expect(client.callBytes('echo.bytes' + String.fromCharCode(10), new Uint8Array())).rejects.toMatchObject({ kind: 'input' })
  expect(server.requests).toHaveLength(0)
})
it('uses a private snapshot of the connection configuration', async () => {
  const server = await localServer((frame, socket) => { if (frame.kind === 3) socket.write(encodeIpcFrame(response(frame))) }); cleanup.push(() => server.close())
  const client = await connectIpcGoBridge(server.connection); cleanup.push(() => client.close())
  ;(server.connection as any).requestTimeoutMs = 0
  expect(await client.callBytes('echo.bytes', Uint8Array.of(1))).toEqual(Uint8Array.of(1))
})
it('does not reuse cancelled large-call credit before late terminal frames', async () => {
  const { client, server } = await setup()
  const controllers = Array.from({ length: 7 }, () => new AbortController())
  const calls = controllers.map(controller => client.callBytes('echo.bytes', new Uint8Array(1048576), { signal: controller.signal }).catch(error => error.kind))
  await vi.waitFor(() => expect(server.requests).toHaveLength(7))
  controllers.forEach(controller => controller.abort()); await Promise.all(calls)
  await expect(client.callBytes('echo.bytes', new Uint8Array(1048576))).rejects.toMatchObject({ kind: 'overload' })
  server.respond(response(server.requests[0]!))
  await vi.waitFor(() => expect(server.cancels).toHaveLength(7))
  const resumed = client.callBytes('echo.bytes', new Uint8Array(1048576)).catch(error => error.kind)
  await vi.waitFor(() => expect(server.requests).toHaveLength(8))
  await client.close(); await resumed
}, 10000)
it('removes listeners from the original signal when the caller mutates options', async () => {
  const { client } = await setup(true), controller = new AbortController()
  const options: { signal?: AbortSignal } = { signal: controller.signal }
  const call = client.callBytes('echo.bytes', Uint8Array.of(1), options)
  options.signal = undefined
  expect(await call).toEqual(Uint8Array.of(1))
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
})
it('rejects an ACK session with a trailing line break', async () => {
  const server = await localServer(undefined, ack => ({ ...ack, metadata: { ...ack.metadata, sessionId: 'a'.repeat(32) + String.fromCharCode(10) } })); cleanup.push(() => server.close())
  await expect(connectIpcGoBridge(server.connection)).rejects.toMatchObject({ kind: 'protocol' })
})
it('observes cancellation that occurs while reading call options', async () => {
  const { client, server } = await setup(true), controller = new AbortController()
  const options = { signal: controller.signal, get timeoutMs() { controller.abort(); return 1000 } }
  await expect(client.callBytes('echo.bytes', new Uint8Array(), options)).rejects.toMatchObject({ kind: 'cancelled' })
  expect(server.requests).toHaveLength(0)
})
it('rejects a full waiting queue before inspecting a JSON input', async () => {
  const { client, server } = await setup()
  const active = Array.from({ length: 64 }, () => client.callBytes('wait.bytes', new Uint8Array()).catch(error => error.kind))
  await vi.waitFor(() => expect(server.requests).toHaveLength(64))
  const queued = Array.from({ length: 256 }, () => client.callBytes('wait.bytes', new Uint8Array()).catch(error => error.kind))
  const value = { get forbidden() { throw new Error('Input inspected after queue capacity was exhausted') } }
  await expect(client.callJson('echo.json', value)).rejects.toMatchObject({ kind: 'overload' })
  await client.close(); await Promise.all([...active, ...queued])
})
it('does not leave an orphan call if reading options closes the client', async () => {
  const { client, server } = await setup(true)
  const options = { get timeoutMs() { void client.close(); return 1000 } }
  await expect(client.callBytes('echo.bytes', new Uint8Array(), options)).rejects.toMatchObject({ kind: 'unavailable' })
  expect(server.requests).toHaveLength(0)
})
it('keeps writer release separate when a response arrives before the write callback', async () => {
  const server = await localServer((frame, socket) => { if (frame.kind === 3 && frame.requestId === 1n) socket.write(encodeIpcFrame(response(frame))) }); cleanup.push(() => server.close())
  const client = await connectIpcGoBridge(server.connection); cleanup.push(() => client.close())
  const original = Socket.prototype.write
  let delayed = false, release: (() => void) | undefined
  // Keep the real socket/OS write. Delay only its local completion notification.
  const spy = vi.spyOn(Socket.prototype, 'write').mockImplementation(function(this: Socket, ...args: any[]): boolean {
    const chunk = args[0]
    if (!delayed && chunk instanceof Uint8Array && chunk[0] === 0x50 && chunk[1] === 0x52 && chunk[3] === 3) {
      delayed = true
      const index = args.findIndex((value, offset) => offset > 0 && typeof value === 'function'), callback = args[index]
      args[index] = (error: Error | null) => { release = () => callback(error) }
    }
    return Reflect.apply(original, this, args)
  } as any)
  const pending: Promise<unknown>[] = []
  try {
    expect((await client.callBytes('echo.bytes', new Uint8Array(1048576))).byteLength).toBe(1048576)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    for (let index = 0; index < 7; index++) pending.push(client.callBytes('echo.bytes', new Uint8Array(1048576)).catch(error => error.kind))
    await expect(client.callBytes('echo.bytes', new Uint8Array(1048576))).rejects.toMatchObject({ kind: 'overload' })
    release!()
    await vi.waitFor(() => expect(server.requests).toHaveLength(8))
    await expect(client.callBytes('echo.bytes', new Uint8Array(1048576))).rejects.toMatchObject({ kind: 'overload' })
  } finally { release?.(); spy.mockRestore(); await client.close(); await Promise.all(pending) }
}, 10000)
