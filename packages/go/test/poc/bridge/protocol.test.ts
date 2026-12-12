import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { connectBridge } from '../../../../../fixtures/bridge-ipc/src/bridge/client.js'
import { encodeFrame, frameDecoder } from '../../../../../fixtures/bridge-ipc/src/bridge/frame.js'

it('treats a non-string ERROR kind as protocol corruption after a valid handshake', async () => {
  const slash = String.fromCharCode(92), suffix = 'pri-' + randomBytes(8).toString('hex')
  const path = process.platform === 'win32' ? ['', '', '.', 'pipe', suffix].join(slash) : join(tmpdir(), suffix)
  const listener = createServer(socket => {
    socket.on('error', () => {})
    const decoder = frameDecoder()
    socket.on('data', chunk => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind === 1) socket.write(encodeFrame({ kind: 2, mode: 0, requestId: 0n, payload: new Uint8Array(),
          metadata: { gatewayArtifactId: 'test', clientNonce: frame.metadata!.clientNonce, sessionId: 'a'.repeat(32) } }))
        else if (frame.kind === 3) socket.write(encodeFrame({ kind: 5, mode: frame.mode, requestId: frame.requestId,
          metadata: { kind: ['business'], code: 'X', message: 'bad kind' }, payload: new Uint8Array() }))
      }
    })
  })
  listener.listen(path); await once(listener, 'listening')
  let bridge: Awaited<ReturnType<typeof connectBridge>> | undefined
  try {
    bridge = await connectBridge({ path, token: 'secret', gatewayArtifactId: 'test' })
    await expect(bridge.callJson('echo.json', {})).rejects.toMatchObject({ kind: 'protocol' })
    await expect(bridge.callJson('echo.json', {})).rejects.toMatchObject({ kind: 'unavailable' })
  } finally { await bridge?.close(); await new Promise<void>(resolve => listener.close(() => resolve())) }
})
