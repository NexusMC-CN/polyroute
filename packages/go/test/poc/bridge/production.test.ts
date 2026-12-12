import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { connectIpcGoBridge } from '../../../../node/src/bridge/ipc/client.js'
import { prepareProduction, rawProductionPeer } from './production/support.js'
let application: Awaited<ReturnType<typeof prepareProduction>>
beforeAll(async () => { application = await prepareProduction() }, 120000)
afterAll(async () => { await application?.close() }, 30000)
it('compiles production templates readonly and exchanges JSON/bytes without fixture imports', async () => {
  const host = await application.start(), client = await connectIpcGoBridge(host.connection)
  try {
    expect(await client.callJson('echo.json', { quantity: 2, account: '9007199254740993' })).toEqual({ quantity: 2, account: '9007199254740993' })
    expect(await client.callBytes('echo.bytes', Uint8Array.of(0, 255))).toEqual(Uint8Array.of(0, 255))
    await expect(client.callBytes('missing.operation', new Uint8Array())).rejects.toMatchObject({ kind: 'input' })
    await expect(client.callJson('echo.bytes', {})).rejects.toMatchObject({ kind: 'input' })
    for (const name of ['panic.bytes', 'failure.bytes', 'large.bytes']) await expect(client.callBytes(name, new Uint8Array())).rejects.toMatchObject({ kind: 'business' })
    await expect(client.callBytes('input.bytes', new Uint8Array())).rejects.toMatchObject({ kind: 'input' })
    await expect(client.callJson('bad.json', {})).rejects.toMatchObject({ kind: 'business' })
    expect(await client.callJson('echo.json', null)).toBe(null)
  } finally { await client.close(); await host.stop() }
})
it('delivers 64 out of order terminal responses to their own callers', async () => {
  const host = await application.start(), client = await connectIpcGoBridge(host.connection)
  try {
    const completion: number[] = []
    const calls = Array.from({ length: 64 }, (_, index) => client.callBytes('order.bytes', Uint8Array.of(index)).then(value => { completion.push(value[0]!); return value[0] }))
    await vi.waitFor(async () => expect((await host.control('stats')).ordered).toBe(64))
    await host.control('order')
    expect(await Promise.all(calls)).toEqual(Array.from({ length: 64 }, (_, index) => index))
    expect(completion).not.toEqual(Array.from({ length: 64 }, (_, index) => index))
  } finally { await client.close(); await host.stop() }
})
it('retains actual execution slots after cancellation and disconnection until handlers exit', async () => {
  const host = await application.start(), first = await connectIpcGoBridge(host.connection), second = await connectIpcGoBridge(host.connection)
  try {
    const controllers = Array.from({ length: 64 }, () => new AbortController())
    const calls = controllers.map(controller => first.callBytes('ignore.bytes', new Uint8Array(), { signal: controller.signal }).catch(error => error.kind))
    await vi.waitFor(async () => expect((await host.control('stats')).blocked).toBe(64))
    controllers.forEach(controller => controller.abort()); expect(await Promise.all(calls)).toEqual(Array(64).fill('cancelled'))
    await expect(second.callBytes('echo.bytes', new Uint8Array())).rejects.toMatchObject({ kind: 'overload' })
    await first.close()
    await expect(second.callBytes('echo.bytes', new Uint8Array())).rejects.toMatchObject({ kind: 'overload' })
    await host.control('release')
    await vi.waitFor(async () => expect((await host.control('stats')).blocked).toBe(0))
    expect(await second.callBytes('echo.bytes', Uint8Array.of(1))).toEqual(Uint8Array.of(1))
  } finally { await first.close(); await second.close(); await host.stop() }
})
it('rejects wrong credentials and artifact without leaking the secret', async () => {
  const host = await application.start()
  try {
    await expect(connectIpcGoBridge({ ...host.connection, token: 'wrong' })).rejects.toMatchObject({ kind: 'unavailable' })
    await expect(connectIpcGoBridge({ ...host.connection, gatewayArtifactId: 'wrong' })).rejects.toMatchObject({ kind: 'unavailable' })
  } finally { await host.stop() }
})
it('counts unauthenticated peers in the eight connection cap and recovers after handshake expiry', async () => {
  const host = await application.start(), peers: Awaited<ReturnType<typeof rawProductionPeer>>[] = []
  try {
    for (let n = 0; n < 8; n++) peers.push(await rawProductionPeer(host.connection))
    await vi.waitFor(async () => expect((await host.control('stats')).connections).toBe(8))
    await expect(connectIpcGoBridge(host.connection)).rejects.toMatchObject({ kind: 'unavailable' })
    await vi.waitFor(() => expect(peers.every(peer => peer.closed)).toBe(true), { timeout: 3000 })
    const client = await connectIpcGoBridge(host.connection)
    try { expect(await client.callBytes('echo.bytes', Uint8Array.of(1))).toEqual(Uint8Array.of(1)) } finally { await client.close() }
  } finally { await Promise.all(peers.map(peer => peer.close())); await host.stop() }
}, 6000)
it('rejects duplicate IDs, bad request state, malformed JSON and mode mismatches', async () => {
  const host = await application.start()
  try {
    for (const defect of ['duplicate', 'kind', 'cancel', 'metadata']) {
      const peer = await rawProductionPeer(host.connection)
      try {
        peer.hello(); await vi.waitFor(() => expect(peer.frames).toHaveLength(1))
        const frame = { kind: 3, mode: 1, requestId: 1n, metadata: { operation: 'echo.bytes', timeoutMs: 1000 }, payload: Uint8Array.of(1) }
        if (defect === 'duplicate') { peer.send(frame); await vi.waitFor(() => expect(peer.frames).toHaveLength(2)) }
        if (defect === 'kind') frame.kind = 4
        if (defect === 'cancel') frame.kind = 6
        if (defect === 'metadata') frame.metadata = {} as any
        peer.send(frame); await vi.waitFor(() => expect(peer.closed).toBe(true))
      } finally { await peer.close() }
    }
    const peer = await rawProductionPeer(host.connection)
    try {
      peer.hello(); await vi.waitFor(() => expect(peer.frames).toHaveLength(1))
      peer.send({ kind: 3, mode: 0, requestId: 1n, metadata: { operation: 'echo.json', timeoutMs: 1000 }, payload: Buffer.from('{bad') })
      await vi.waitFor(() => expect(peer.frames).toHaveLength(2)); expect(peer.frames[1]!.metadata).toMatchObject({ kind: 'input', code: 'JSON' })
    } finally { await peer.close() }
  } finally { await host.stop() }
})
it('keeps idle Go sessions live but bounds trickled frames from their first byte', async () => {
  const host = await application.start(), peer = await rawProductionPeer(host.connection)
  try {
    peer.hello(); await vi.waitFor(() => expect(peer.frames).toHaveLength(1))
    await new Promise(resolve => setTimeout(resolve, 2100))
    peer.send({ kind: 3, mode: 1, requestId: 1n, metadata: { operation: 'echo.bytes', timeoutMs: 1000 }, payload: Uint8Array.of(1) })
    await vi.waitFor(() => expect(peer.frames).toHaveLength(2))
    peer.socket.write(Buffer.from([0x50])); await new Promise(resolve => setTimeout(resolve, 1100)); peer.socket.write(Buffer.from([0x52]))
    await vi.waitFor(() => expect(peer.closed).toBe(true), { timeout: 1500 })
  } finally { await peer.close(); await host.stop() }
}, 7000)
it('separates new instance identity and settles every call on an old instance disconnect', async () => {
  const old = await application.start(), fresh = await application.start()
  const first = await connectIpcGoBridge(old.connection), second = await connectIpcGoBridge(fresh.connection)
  try {
    expect(old.connection.path).not.toBe(fresh.connection.path)
    expect(old.connection.token).not.toBe(fresh.connection.token)
    const calls = Array.from({ length: 70 }, () => first.callBytes('ignore.bytes', new Uint8Array()).catch(error => error.kind))
    await vi.waitFor(async () => expect((await old.control('stats')).blocked).toBe(64))
    old.child.kill()
    expect((await Promise.all(calls)).every(kind => kind === 'unavailable')).toBe(true)
    await expect(connectIpcGoBridge({ ...fresh.connection, token: old.connection.token })).rejects.toMatchObject({ kind: 'unavailable' })
    expect(await second.callBytes('echo.bytes', Uint8Array.of(8))).toEqual(Uint8Array.of(8))
  } finally { await first.close(); await second.close(); await old.stop(); await fresh.stop() }
})
it('cross compiles Unix tests without presenting compilation as runtime acceptance', async () => {
  for (const GOOS of ['linux', 'darwin']) await application.runGo(['test', '-mod=readonly', '-c', '-o', 'host-' + GOOS, '.'], { GOOS, GOARCH: 'amd64', CGO_ENABLED: '0' })
}, 120000)
it('recovers after mixed large/small traffic and repeated cancellation storms', async () => {
  const host = await application.start(), client = await connectIpcGoBridge(host.connection)
  try {
    for (let trial = 0; trial < 3; trial++) {
      const sizes = [524288, ...Array(30).fill(256), 524288]
      const calls = sizes.map((size, index) => client.callBytes('echo.bytes', new Uint8Array(size).fill(index)))
      const values = await Promise.all(calls)
      values.forEach((value, index) => { expect(value.length).toBe(sizes[index]); expect(value[0]).toBe(index) })
      const controllers = Array.from({ length: 64 }, () => new AbortController())
      const cancelled = controllers.map(controller => client.callBytes('delay.bytes', Uint8Array.of(200), { signal: controller.signal }).catch(error => error.kind))
      await vi.waitFor(async () => expect((await host.control('stats')).executions).toBe(64))
      controllers.forEach(controller => controller.abort())
      expect(await Promise.all(cancelled)).toEqual(Array(64).fill('cancelled'))
      await vi.waitFor(async () => expect((await host.control('stats')).executions).toBe(0))
      expect(await client.callJson('echo.json', { trial })).toEqual({ trial })
    }
  } finally { await client.close(); await host.stop() }
})
it('isolates invalid business JSON results and accepts bounded safe exponent arrays', async () => {
  const host = await application.start(), client = await connectIpcGoBridge(host.connection)
  try {
    const other = client.callBytes('delay.bytes', Uint8Array.of(200)).catch(error => error.kind)
    for (const name of ['unsafe.json', 'deep.json', 'nodes.json', 'hooks.json']) await expect(client.callJson(name, null)).rejects.toMatchObject({ kind: 'business', code: 'RESULT' })
    expect(await other).toEqual(Uint8Array.of(200))
    const numbers = await client.callJson('exponent.json', null) as number[]
    expect(numbers).toHaveLength(99999); expect(numbers[0]).toBe(1000000000000000)
    expect(await client.callJson('echo.json', { healthy: true })).toEqual({ healthy: true })
  } finally { await client.close(); await host.stop() }
})
