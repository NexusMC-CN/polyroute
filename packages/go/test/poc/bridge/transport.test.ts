import { once } from 'node:events'
import { access, readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { prepareFixture, type PreparedFixture } from './support.js'
import { encodeFrame } from '../../../../../fixtures/bridge-ipc/src/bridge/frame.js'
import { openConnection } from '../../../../../fixtures/bridge-ipc/src/bridge/connection.js'

// The enclosing test must cover 5s startup, two 2s handshakes and 3s cleanup.
// Protocol and per-operation deadlines remain unchanged and directly tested.
vi.setConfig({ testTimeout: 15000 })

it('keeps idle sessions alive but closes an authenticated incomplete frame within its read budget', async () => {
  const server = await fixture.start()
  const opened = await openConnection(server.connection)
  try {
    await new Promise(resolve => setTimeout(resolve, 2300))
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('idle session failed a complete request')), 1500)
      const receive = (chunk: Buffer) => {
        try { const frames = opened.decoder.push(chunk); if (frames.length) { clearTimeout(timer); opened.socket.off('data', receive); resolve(frames[0]) } }
        catch (error) { clearTimeout(timer); reject(error) }
      }
      opened.socket.on('data', receive)
    })
    opened.socket.resume()
    opened.socket.write(encodeFrame({ kind: 3, mode: 0, requestId: 1n, metadata: { operation: 'echo.json', timeoutMs: 1000 }, payload: Buffer.from('true') }))
    expect(await response).toMatchObject({ kind: 4, requestId: 1n })
    const closed = once(opened.socket, 'close')
    opened.socket.write(Uint8Array.of(80))
    let timer: ReturnType<typeof setTimeout> | undefined
    try { await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('partial authenticated frame exceeded read budget')), 3000) })]) }
    finally { clearTimeout(timer) }
  } finally { await opened.close(); await server.stop() }
// 5s startup + 2s handshake + 2.3s idle + 1.5s response + 3s partial wait + 3s shutdown.
// Keep the protocol budgets intact; this outer envelope needs at least 16.8s.
}, 20000)

let fixture: PreparedFixture
beforeAll(async () => { fixture = await prepareFixture() }, 120000)
afterAll(async () => { await fixture?.close() })

async function connectionModule() {
  const module = await import('../../../../../fixtures/bridge-ipc/src/bridge/connection.js').catch(() => undefined)
  expect(module, 'the local IPC connection and handshake implementation must exist').toBeDefined()
  return module!
}

it('starts a real private IPC endpoint and exchanges authenticated handshake frames', async () => {
  const { openConnection } = await connectionModule()
  const server = await fixture.start()
  try {
    if (process.platform === 'win32') expect(server.connection.path).toMatch(/^\\\\\.\\pipe\\polyroute-ipc-[a-f0-9]+$/)
    else expect(Buffer.byteLength(server.connection.path)).toBeLessThan(100)
    expect(server.startup).toEqual({ path: server.connection.path, gatewayArtifactId: 'fixture-gateway' })
    expect(server.stdout()).not.toContain(server.connection.token)
    const first = await openConnection(server.connection)
    const second = await openConnection(server.connection)
    expect(first.sessionId).toMatch(/^[a-f0-9]{32}$/)
    expect(first.sessionId).not.toBe(second.sessionId)
    expect(first.socket.remotePort).toBeUndefined()
    await first.close(); await second.close()
  } finally { await server.stop() }
})

it.each(['token', 'gatewayArtifactId'])('rejects a mismatched %s before handing out a connection', async field => {
  const { openConnection } = await connectionModule()
  const server = await fixture.start()
  try {
    await expect(openConnection({ ...server.connection, [field]: 'wrong' })).rejects.toMatchObject({ kind: 'protocol' })
    const good = await openConnection(server.connection)
    await good.close()
  } finally { await server.stop() }
})

it('closes a client that never supplies HELLO and allows the next handshake', async () => {
  const { openConnection } = await connectionModule()
  const server = await fixture.start()
  try {
    const socket = createConnection(server.connection.path)
    socket.on('error', () => {})
    await once(socket, 'connect')
    const closed = once(socket, 'close')
    await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('unauthenticated connection survived handshake deadline')), 4000).unref())])
    const good = await openConnection(server.connection)
    await good.close()
  } finally { await server.stop() }
}, 15000)

it('rejects non-HELLO or malformed handshake frames without killing the listener', async () => {
  const { openConnection } = await connectionModule()
  const server = await fixture.start()
  try {
    for (const frame of [
      { kind: 3, mode: 0, requestId: 1n, metadata: {}, payload: new Uint8Array() },
      { kind: 1, mode: 1, requestId: 0n, metadata: { token: server.connection.token, gatewayArtifactId: 'fixture-gateway', clientNonce: 'a'.repeat(32) }, payload: new Uint8Array() },
      { kind: 1, mode: 0, requestId: 0n, metadata: { token: server.connection.token, gatewayArtifactId: 'fixture-gateway', clientNonce: 'a'.repeat(32), unexpected: true }, payload: new Uint8Array() },
    ]) {
      const socket = createConnection(server.connection.path)
      socket.on('error', () => {})
      await once(socket, 'connect')
      const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
      socket.write(encodeFrame(frame))
      await closed
    }
    const good = await openConnection(server.connection)
    await good.close()
  } finally { await server.stop() }
})

it('rejects remote pipe names, TCP origins and invalid credentials locally', async () => {
  const { openConnection } = await connectionModule()
  const server = await fixture.start()
  try {
    const invalidPaths = process.platform === 'win32' ? ['\\\\server\\pipe\\bridge', 'http://127.0.0.1:1', 'relative'] : ['http://127.0.0.1:1', 'relative']
    for (const path of invalidPaths) await expect(openConnection({ ...server.connection, path })).rejects.toMatchObject({ kind: 'input' })
    await expect(openConnection({ ...server.connection, token: '' })).rejects.toMatchObject({ kind: 'input' })
  } finally { await server.stop() }
})

it('bounds unauthenticated connection slots and releases them on client close', async () => {
  const { openConnection } = await connectionModule()
  const server = await fixture.start()
  const sockets: ReturnType<typeof createConnection>[] = []
  try {
    for (let index = 0; index < 8; index++) {
      const socket = createConnection(server.connection.path)
      socket.on('error', () => {})
      sockets.push(socket)
      await once(socket, 'connect')
    }
    const rejected = await openConnection(server.connection).catch(error => error)
    expect(['protocol', 'unavailable']).toContain(rejected.kind)
    await Promise.all(sockets.map(socket => { const closed = once(socket, 'close'); socket.destroy(); return closed }))
    await vi.waitFor(async () => {
      const good = await openConnection(server.connection)
      await good.close()
    })
  } finally { sockets.forEach(socket => socket.destroy()); await server.stop() }
})

it('refuses endpoint name reuse without displacing the running listener', async () => {
  const { openConnection } = await connectionModule()
  const server = await fixture.start()
  try {
    await expect(fixture.start({ path: server.connection.path })).rejects.toThrow(/listen|pipe|address|exist|access/i)
    const good = await openConnection(server.connection)
    await good.close()
  } finally { await server.stop() }
})

it('stops active connections, removes the endpoint and can start a fresh instance', async () => {
  const { openConnection } = await connectionModule()
  const server = await fixture.start()
  const connection = await openConnection(server.connection)
  const closed = once(connection.socket, 'close')
  await server.stop()
  await closed
  await connection.close()
  if (process.platform !== 'win32') await expect(access(server.connection.path)).rejects.toMatchObject({ code: 'ENOENT' })
  const next = await fixture.start()
  try {
    expect(next.connection.path).not.toBe(server.connection.path)
    const good = await openConnection(next.connection)
    await good.close()
  } finally { await next.stop() }
})

it('builds readonly and vendor copies without rewriting module metadata', async () => {
  const before = await readFile(join(fixture.directory, 'go.mod'), 'utf8')
  await fixture.verifyVendorBuild()
  expect(await readFile(join(fixture.directory, 'go.mod'), 'utf8')).toBe(before)
}, 120000)
