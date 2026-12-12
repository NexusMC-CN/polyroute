import { randomBytes } from 'node:crypto'
import { createServer, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { encodeFrame, frameDecoder } from '../../../../../fixtures/bridge-ipc/src/bridge/frame.js'
import { openConnection } from '../../../../../fixtures/bridge-ipc/src/bridge/connection.js'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { prepareFixture, type PreparedFixture, type FixtureServer } from './support.js'

let fixture: PreparedFixture
let server: FixtureServer
let connect: any
beforeAll(async () => {
  const module = await import('../../../../../fixtures/bridge-ipc/src/bridge/client.ts').catch(() => undefined)
  if (module) { connect = module.connectBridge; fixture = await prepareFixture(); server = await fixture.start() }
}, 120000)
afterAll(async () => { await fixture?.close() })
async function client() { expect(connect, 'JSON/bytes IPC calls must be implemented').toBeTypeOf('function'); return connect(server.connection) }

it('roundtrips real JSON and arbitrary owned byte views without JSON or Base64 conversion', async () => {
  const bridge = await client()
  try {
    expect(await bridge.callJson('echo.json', { text: '中文', list: [null, true, 1.5] })).toEqual({ text: '中文', list: [null, true, 1.5] })
    const source = Uint8Array.of(9, 0, 255, 8)
    const pending = bridge.callBytes('echo.bytes', source.subarray(1, 3)); source.fill(7)
    const result = await pending
    expect(result).toEqual(Uint8Array.of(0, 255))
    expect(await bridge.callBytes('echo.bytes', new Uint8Array())).toEqual(new Uint8Array())
    const random = randomBytes(65536)
    expect(await bridge.callBytes('echo.bytes', random)).toEqual(new Uint8Array(random))
    await bridge.callBytes('echo.bytes', Uint8Array.of(12))
    expect(result).toEqual(Uint8Array.of(0, 255))
  } finally { await bridge.close() }
})

it('multiplexes 64 concurrent calls and resolves by ID rather than arrival order', async () => {
  const bridge = await client(), completed: number[] = []
  try {
    const results = await Promise.all(Array.from({ length: 64 }, (_, index) => bridge.callJson('delay.json', { index, ms: 64 - index }).then((v: any) => { completed.push(v.index); return v.index })))
    expect(results).toEqual(Array.from({ length: 64 }, (_, i) => i))
    expect(completed).not.toEqual(results)
  } finally { await bridge.close() }
})

it('rejects unknown operations, wrong modes and a panic without poisoning the connection', async () => {
  const bridge = await client()
  try {
    await expect(bridge.callJson('missing.json', {})).rejects.toMatchObject({ kind: 'input' })
    await expect(bridge.callJson('echo.bytes', {})).rejects.toMatchObject({ kind: 'input' })
    await expect(bridge.callBytes('panic.bytes', new Uint8Array())).rejects.toMatchObject({ kind: 'business' })
    expect(await bridge.callJson('echo.json', null)).toBeNull()
  } finally { await bridge.close() }
})

it('distinguishes timeout and caller cancellation and clears local in-flight state', async () => {
  const bridge = await client()
  try {
    await expect(bridge.callBytes('wait.bytes', new Uint8Array(), { timeoutMs: 25 })).rejects.toMatchObject({ kind: 'timeout' })
    const controller = new AbortController()
    const result = bridge.callBytes('wait.bytes', new Uint8Array(), { signal: controller.signal }); controller.abort()
    await expect(result).rejects.toMatchObject({ kind: 'cancelled' })
    const already = AbortSignal.abort()
    await expect(bridge.callBytes('echo.bytes', new Uint8Array(), { signal: already })).rejects.toMatchObject({ kind: 'cancelled' })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(await bridge.callJson('echo.json', { ok: true })).toEqual({ ok: true })
  } finally { await bridge.close() }
})

it('bounds in-flight work and retains execution slots for handlers ignoring cancellation', async () => {
  const bridge = await client()
  try {
    const pending = Array.from({ length: 64 }, () => bridge.callBytes('ignore.bytes', new Uint8Array(), { timeoutMs: 40 }).catch((e: any) => e))
    await expect(bridge.callBytes('echo.bytes', new Uint8Array())).rejects.toMatchObject({ kind: 'overload' })
    await Promise.all(pending)
    const second = await client()
    try {
      const busy = await second.callJson('bridge.stats', {})
      expect(busy.peakExecuting).toBeLessThanOrEqual(64)
      expect(busy.peakInFlight).toBeLessThanOrEqual(128)
      expect(busy.peakQueuedBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
    } finally { await second.close() }
    await new Promise(resolve => setTimeout(resolve, 350))
    expect(await bridge.callJson('echo.json', true)).toBe(true)
  } finally { await bridge.close() }
})

it('validates bounded JSON and bytes before dispatch, including SharedArrayBuffer', async () => {
  const bridge = await client(), cycle: any = {}; cycle.self = cycle
  try {
    for (const value of [NaN, Infinity, 1n, undefined, cycle, { get a() { throw new Error('getter ran') } }, 9007199254740992]) {
      await expect(bridge.callJson('echo.json', value)).rejects.toMatchObject({ kind: 'input' })
    }
    await expect(bridge.callBytes('echo.bytes', new Uint8Array(1048577))).rejects.toMatchObject({ kind: 'input' })
    await expect(bridge.callBytes('echo.bytes', new Uint8Array(new SharedArrayBuffer(4)))).rejects.toMatchObject({ kind: 'input' })
    await expect(bridge.callJson('bad operation', {})).rejects.toMatchObject({ kind: 'input' })
    expect(await bridge.callBytes('echo.bytes', new Uint8Array(1048576).fill(255))).toEqual(new Uint8Array(1048576).fill(255))
  } finally { await bridge.close() }
})

it('keeps two client lifetimes independent and makes close idempotent', async () => {
  const first = await client(), second = await client()
  const pending = first.callBytes('wait.bytes', new Uint8Array()).catch((e: any) => e)
  await first.close(); await first.close()
  expect(await pending).toMatchObject({ kind: 'unavailable' })
  await expect(first.callJson('echo.json', {})).rejects.toMatchObject({ kind: 'unavailable' })
  try { expect(await second.callJson('echo.json', 1)).toBe(1) } finally { await second.close() }
})

it('fails in-flight calls on disconnect and permits a new session without replay', async () => {
  expect(connect).toBeTypeOf('function')
  const ownServer = await fixture.start(), bridge = await connect(ownServer.connection)
  const pending = bridge.callBytes('wait.bytes', new Uint8Array()).catch((e: any) => e)
  await ownServer.stop()
  expect(await pending).toMatchObject({ kind: 'unavailable' })
  await bridge.close()
  const freshServer = await fixture.start(), fresh = await connect(freshServer.connection)
  try { expect(await fresh.callJson('echo.json', 'new')).toBe('new') } finally { await fresh.close(); await freshServer.stop() }
})

it('rejects a malformed ACK without handing out a session', async () => {
  expect(connect).toBeTypeOf('function')
  const slash = String.fromCharCode(92)
  const path = process.platform === 'win32' ? ['', '', '.', 'pipe', 'polyroute-test-' + randomBytes(8).toString('hex')].join(slash) : join(tmpdir(), 'pri-' + randomBytes(8).toString('hex'))
  const listener = createServer(socket => {
    const decoder = frameDecoder()
    socket.on('error', () => {})
    socket.on('data', chunk => {
      for (const frame of decoder.push(chunk)) if (frame.kind === 1) {
        socket.end(encodeFrame({ kind: 2, mode: 0, requestId: 0n, metadata: { gatewayArtifactId: 'fixture-gateway', clientNonce: 'wrong', sessionId: 'a'.repeat(32) }, payload: new Uint8Array() }))
      }
    })
  })
  listener.listen(path); await once(listener, 'listening')
  try { await expect(connect({ path, token: 'secret', gatewayArtifactId: 'fixture-gateway' })).rejects.toMatchObject({ kind: 'protocol' }) }
  finally { await new Promise<void>(resolve => listener.close(() => resolve())) }
})

it('uses compiled standalone JavaScript and handles cancellation of a queued request', async () => {
  const modulePath = await fixture.compileBridge()
  const module = await import(pathToFileURL(modulePath).href)
  const bridge = await module.connectBridge(server.connection)
  try {
    const first = bridge.callBytes('echo.bytes', new Uint8Array(65536))
    const controller = new AbortController()
    const second = bridge.callBytes('echo.bytes', Uint8Array.of(1), { signal: controller.signal }); controller.abort()
    await expect(second).rejects.toMatchObject({ kind: 'cancelled' })
    expect(await first).toHaveLength(65536)
    expect(await bridge.callJson('echo.json', 'alive')).toBe('alive')
  } finally { await bridge.close() }
}, 30000)

it('closes a stalled consumer with bounded output memory and leaves other sessions usable', async () => {
  const raw = await openConnection(server.connection)
  const writes = Array.from({ length: 24 }, (_, index) => new Promise<void>(resolve => {
    raw.socket.write(encodeFrame({ kind: 3, mode: 1, requestId: BigInt(index + 1),
      metadata: { operation: 'echo.bytes', timeoutMs: 5000 }, payload: new Uint8Array(524288) }), () => resolve())
  }))
  try {
    await new Promise(resolve => setTimeout(resolve, 2300))
    const closed = raw.socket.closed ? Promise.resolve() : once(raw.socket, 'close')
    raw.socket.on('data', () => {}); raw.socket.resume()
    await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('slow consumer survived write deadline')), 1500))])
    await Promise.all(writes)
    const bridge = await client()
    try {
      const stats = await bridge.callJson('bridge.stats', {})
      expect(stats.peakQueuedBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
      expect(stats.peakExecuting).toBeLessThanOrEqual(64)
      expect(await bridge.callJson('echo.json', true)).toBe(true)
    } finally { await bridge.close() }
  } finally { await raw.close() }
}, 10000)

it('rejects a full large-JSON queue before allocating another serialized body', async () => {
  const bridge = await client(), value = { data: 'x'.repeat(524277) }
  const pending = Array.from({ length: 15 }, () => bridge.callJson('echo.json', value))
  const stringify = vi.spyOn(JSON, 'stringify')
  try {
    await expect(bridge.callJson('echo.json', value)).rejects.toMatchObject({ kind: 'overload' })
    expect(stringify.mock.calls.some(([input]) => input === value)).toBe(false)
  } finally { stringify.mockRestore(); await Promise.all(pending); await bridge.close() }
})

it('releases request budget when a valid response arrives before the local write callback', async () => {
  const bridge = await client(), value = { data: 'x'.repeat(524277) }
  const original = Socket.prototype.write
  const spy = vi.spyOn(Socket.prototype, 'write').mockImplementation(function(this: Socket, chunk: any, ...args: any[]) {
    if (chunk instanceof Uint8Array && chunk[0] === 80 && chunk[1] === 82 && chunk[3] === 3 && typeof args.at(-1) === 'function') {
      const callback = args.at(-1); args[args.length - 1] = (error: any) => setTimeout(() => callback(error), 100)
    }
    return Reflect.apply(original, this, [chunk, ...args])
  } as any)
  const calls = Array.from({ length: 15 }, () => bridge.callJson('echo.json', value))
  try {
    await calls[0]
    const next = bridge.callJson('echo.json', value)
    await expect(next).resolves.toEqual(value)
    await Promise.all(calls)
  } finally { spy.mockRestore(); await Promise.allSettled(calls); await bridge.close() }
})

it('snapshots actual typed-array storage without executing input iterators or shadow properties', async () => {
  const bridge = await client(), source = Uint8Array.of(9, 0, 255, 8).subarray(1, 3)
  Object.defineProperties(source, {
    [Symbol.iterator]: { value() { throw new Error('input iterator executed') } },
    byteLength: { get() { throw new Error('input length getter executed') } },
    buffer: { get() { throw new Error('input backing getter executed') } },
  })
  try {
    const pending = bridge.callBytes('echo.bytes', source); source.fill(7)
    expect(await pending).toEqual(Uint8Array.of(0, 255))
  } finally { await bridge.close() }
})

it('rejects real oversized and shared storage even when its ordinary properties lie', async () => {
  const bridge = await client()
  const oversized = new Uint8Array(1048577), shared = new Uint8Array(new SharedArrayBuffer(2))
  Object.defineProperty(oversized, 'byteLength', { value: 0 })
  Object.defineProperty(shared, 'buffer', { value: new ArrayBuffer(2) })
  try {
    await expect(bridge.callBytes('echo.bytes', oversized)).rejects.toMatchObject({ kind: 'input' })
    await expect(bridge.callBytes('echo.bytes', shared)).rejects.toMatchObject({ kind: 'input' })
    expect(await bridge.callJson('echo.json', true)).toBe(true)
  } finally { await bridge.close() }
})
