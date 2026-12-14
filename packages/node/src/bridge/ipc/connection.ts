import { randomBytes } from 'node:crypto'
import { createConnection } from 'node:net'
import { createIpcFrameDecoder, encodeIpcFrame, parseIpcBridgeConnection, type IpcBridgeConnection, type IpcFrame } from '@nexusmc/polyroute-shared'
import { IpcWriterBudget } from './queue.js'
import { IpcBridgeError } from './error.js'
export interface IpcChannel { send(frame: IpcFrame): Promise<void>; close(): Promise<void> }
interface Write { wire: Uint8Array; release(): void; resolve(): void; reject(error: Error): void }

export async function openIpcConnection(input: IpcBridgeConnection, receive: (frame: IpcFrame) => void, unavailable: (error: IpcBridgeError) => void, signal?: AbortSignal): Promise<IpcChannel> {
  let connection: IpcBridgeConnection
  try { connection = parseIpcBridgeConnection(input) } catch { throw new IpcBridgeError('input', 'Invalid local IPC connection') }
  const socket = createConnection(connection.path), decoder = createIpcFrameDecoder(), writer = new IpcWriterBudget(), writes: Write[] = []
  const nonce = randomBytes(16).toString('hex')
  let closed = false, authenticated = false, active: Write | undefined, stopWrite: ((error: Error) => void) | undefined
  let frameTimer: ReturnType<typeof setTimeout> | undefined
  let resolveReady!: (channel: IpcChannel) => void, rejectReady!: (error: Error) => void
  const ready = new Promise<IpcChannel>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const closedPromise = new Promise<void>(resolve => socket.once('close', resolve))
  const handshakeTimer = setTimeout(() => fail(new IpcBridgeError('protocol', 'IPC handshake timed out')), 2000)
  function fail(error: IpcBridgeError): void {
    if (closed) return
    closed = true; clearTimeout(handshakeTimer); clearTimeout(frameTimer)
    stopWrite?.(error)
    for (const write of writes.splice(0)) { write.release(); write.reject(error) }
    socket.destroy()
    if (authenticated) unavailable(error); else rejectReady(error)
  }
  function pump(): void {
    if (active || closed || !writes.length) return
    const write = writes.shift()!; active = write
    let callback = false, drained = true, done = false
    const timer = setTimeout(() => fail(new IpcBridgeError('unavailable', 'IPC writer stalled')), 2000)
    function finish(error?: Error | null): void {
      if (done || !error && (!callback || !drained)) return
      done = true; clearTimeout(timer); socket.off('drain', onDrain); stopWrite = undefined; active = undefined; write.release()
      if (error) { write.reject(error); fail(new IpcBridgeError('unavailable', 'IPC write failed')) }
      else { write.resolve(); pump() }
    }
    function onDrain(): void { drained = true; finish() }
    stopWrite = finish
    try {
      drained = socket.write(write.wire, error => { callback = true; finish(error) })
      if (!drained) socket.once('drain', onDrain)
    } catch { finish(new IpcBridgeError('unavailable', 'IPC write failed')) }
  }
  const channel: IpcChannel = {
    send(frame) {
      if (closed) return Promise.reject(new IpcBridgeError('unavailable', 'IPC connection closed'))
      const metadataBytes = frame.metadata === undefined ? 0 : Buffer.byteLength(JSON.stringify(frame.metadata))
      const release = writer.reserve(24 + metadataBytes + frame.payload.byteLength)
      if (!release) { fail(new IpcBridgeError('unavailable', 'IPC writer capacity exceeded')); return Promise.reject(new IpcBridgeError('unavailable', 'IPC writer capacity exceeded')) }
      try {
        const wire = encodeIpcFrame(frame)
        return new Promise<void>((resolve, reject) => { writes.push({ wire, release, resolve, reject }); pump() })
      } catch { release(); fail(new IpcBridgeError('protocol', 'Invalid outgoing IPC frame')); return Promise.reject(new IpcBridgeError('protocol', 'Invalid outgoing IPC frame')) }
    },
    async close() { fail(new IpcBridgeError('unavailable', 'IPC client closed')); await closedPromise },
  }
  function onData(chunk: Buffer): void {
    try {
      const frames = decoder.push(chunk)
      if (frames.length || !decoder.hasPartialFrame) { clearTimeout(frameTimer); frameTimer = undefined }
      if (decoder.hasPartialFrame && !frameTimer) frameTimer = setTimeout(() => fail(new IpcBridgeError('protocol', 'IPC frame completion timed out')), 2000)
      for (const frame of frames) {
        if (closed) break
        if (authenticated) { receive(frame); continue }
        const metadata = frame.metadata
        if (frame.kind !== 2 || frame.mode !== 0 || frame.requestId !== 0n || frame.payload.byteLength || !metadata
          || Object.keys(metadata).sort().join(',') !== 'clientNonce,gatewayArtifactId,sessionId'
          || metadata.gatewayArtifactId !== connection.gatewayArtifactId || metadata.clientNonce !== nonce
          || typeof metadata.sessionId !== 'string' || !/^[a-f0-9]{32}$/.test(metadata.sessionId)) throw new Error('Invalid ACK')
        authenticated = true; clearTimeout(handshakeTimer); signal?.removeEventListener('abort', onAbort); resolveReady(channel)
      }
    } catch { fail(new IpcBridgeError('protocol', 'Invalid IPC peer frame or state')) }
  }
  function onError(): void { fail(new IpcBridgeError('unavailable', 'IPC endpoint unavailable')) }
  function onEnd(): void {
    try { decoder.finish() } catch { fail(new IpcBridgeError('protocol', 'Truncated IPC frame')); return }
    fail(new IpcBridgeError('unavailable', 'IPC endpoint ended'))
  }
  function onConnect(): void {
    void channel.send({ kind: 1, mode: 0, requestId: 0n, metadata: { token: connection.token, gatewayArtifactId: connection.gatewayArtifactId, clientNonce: nonce }, payload: new Uint8Array() }).catch(() => {})
  }
  socket.on('data', onData); socket.on('error', onError); socket.on('end', onEnd); socket.once('connect', onConnect)
  function onAbort(): void { fail(new IpcBridgeError('unavailable', 'IPC handshake cancelled')) }
  socket.once('close', () => {
    fail(new IpcBridgeError('unavailable', 'IPC connection closed'))
    socket.off('data', onData); socket.off('error', onError); socket.off('end', onEnd); socket.off('connect', onConnect)
    signal?.removeEventListener('abort', onAbort)
  })
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  return ready
}
