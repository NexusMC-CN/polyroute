import { randomBytes } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { isAbsolute } from 'node:path'
import { encodeFrame, frameDecoder } from './frame.js'

export interface BridgeConnection { path: string; token: string; gatewayArtifactId: string }
export class ConnectionError extends Error {
  constructor(readonly kind: 'input' | 'protocol' | 'unavailable', message: string) { super(message); this.name = 'ConnectionError' }
}
export interface OpenConnection {
  socket: Socket
  sessionId: string
  decoder: ReturnType<typeof frameDecoder>
  close(): Promise<void>
}

/** Hands a paused authenticated socket to the request layer; never opens a TCP endpoint. */
export async function openConnection(connection: BridgeConnection): Promise<OpenConnection> {
  if (!connection || typeof connection.path !== 'string'
    || (process.platform === 'win32' ? !/^\\\\\.\\pipe\\[A-Za-z0-9._-]+$/.test(connection.path) : !isAbsolute(connection.path))
    || typeof connection.token !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(connection.token)
    || typeof connection.gatewayArtifactId !== 'string' || connection.gatewayArtifactId.length < 1 || connection.gatewayArtifactId.length > 256) {
    throw new ConnectionError('input', 'Invalid local IPC connection')
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection(connection.path)
    // A queued OS error may arrive after handshake listeners are removed.
    // The request layer still installs its own listener when it takes over.
    socket.on('error', () => {})
    const decoder = frameDecoder()
    const clientNonce = randomBytes(16).toString('hex')
    const timer = setTimeout(() => fail(new ConnectionError('protocol', 'IPC handshake timed out')), 2000)
    let settled = false
    function cleanup() { clearTimeout(timer); socket.off('data', onData); socket.off('close', onClose); socket.off('error', onError) }
    function fail(error: ConnectionError) { if (settled) return; settled = true; cleanup(); socket.destroy(); reject(error) }
    function onError() { fail(new ConnectionError('unavailable', 'IPC endpoint is unavailable')) }
    function onClose() { fail(new ConnectionError('protocol', 'IPC handshake was rejected')) }
    function onData(chunk: Buffer) {
      try {
        const frames = decoder.push(chunk)
        if (frames.length === 0) return
        const [ack] = frames
        const metadata = ack!.metadata
        if (frames.length !== 1 || ack!.kind !== 2 || ack!.mode !== 0 || ack!.requestId !== 0n || ack!.payload.byteLength !== 0
          || !metadata || Object.keys(metadata).sort().join(',') !== 'clientNonce,gatewayArtifactId,sessionId'
          || metadata.gatewayArtifactId !== connection.gatewayArtifactId || metadata.clientNonce !== clientNonce
          || typeof metadata.sessionId !== 'string' || !/^[a-f0-9]{32}$/.test(metadata.sessionId)) throw new Error('Invalid ACK')
        socket.pause()
        settled = true; cleanup()
        resolve({ socket, sessionId: metadata.sessionId, decoder,
          async close() {
            if (socket.closed) return
            await new Promise<void>(done => { socket.once('close', () => done()); socket.destroy() })
          },
        })
      } catch { fail(new ConnectionError('protocol', 'Invalid IPC handshake')) }
    }
    socket.on('error', onError); socket.on('close', onClose); socket.on('data', onData)
    socket.once('connect', () => {
      socket.write(encodeFrame({ kind: 1, mode: 0, requestId: 0n,
        metadata: { token: connection.token, gatewayArtifactId: connection.gatewayArtifactId, clientNonce }, payload: new Uint8Array() }))
    })
  })
}
