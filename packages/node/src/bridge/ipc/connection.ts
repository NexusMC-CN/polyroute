import { randomBytes } from 'node:crypto'
import { createConnection } from 'node:net'
import { createIpcFrameDecoder, encodeIpcFrame, parseIpcBridgeConnection, parseIpcCapabilities, IPC_V3_CAPABILITIES, type IpcCapability, type IpcBridgeConnection, type IpcFrame } from '@nexusmc-cn/polyroute-shared'
import { IpcWriterBudget } from './queue.js'
import { IpcBridgeError } from './error.js'
export interface IpcChannel { readonly version: 2 | 3; readonly sessionId: string; readonly capabilities: readonly IpcCapability[]; send(frame: IpcFrame): Promise<void>; close(): Promise<void> }
export interface IpcSessionOptions { nodeInstanceId: string; capabilities?: readonly IpcCapability[]; requiredCapabilities?: readonly IpcCapability[] }
interface Write { wire: Uint8Array; release(): void; resolve(): void; reject(error: Error): void; promise: Promise<void>; credit?: number; requestId?: bigint; order:number; terminal:boolean }

export async function openIpcConnection(input: IpcBridgeConnection, receive: (frame: IpcFrame) => void, unavailable: (error: IpcBridgeError) => void, signal?: AbortSignal, options?: IpcSessionOptions): Promise<IpcChannel> {
  let connection: IpcBridgeConnection
  try { connection = parseIpcBridgeConnection(input) } catch { throw new IpcBridgeError('input', 'Invalid local IPC connection') }
  const version = options ? 3 : 2
  const offered = options ? parseIpcCapabilities(options.capabilities ?? [...IPC_V3_CAPABILITIES]) : ['unary-json','unary-bytes'] as IpcCapability[]
  const required = parseIpcCapabilities(options?.requiredCapabilities ?? [])
  if (options && !/^[a-f0-9]{32}$/.test(options.nodeInstanceId)) throw new IpcBridgeError('input','Invalid Node instance identity')
  let capabilities: IpcCapability[] = [], sessionId = ''
  const socket = createConnection(connection.path), decoder = createIpcFrameDecoder(version), writer = new IpcWriterBudget(), controlWriter = new IpcWriterBudget(65536), writes: Write[] = [], controls: Write[] = []
  const pendingCredit = new Map<bigint, Write>()
  const nonce = randomBytes(16).toString('hex')
  let closed = false, authenticated = false, active: Write | undefined, stopWrite: ((error: Error) => void) | undefined
  let writeSequence=0
  let frameTimer: ReturnType<typeof setTimeout> | undefined
  let resolveReady!: (channel: IpcChannel) => void, rejectReady!: (error: Error) => void
  const ready = new Promise<IpcChannel>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const closedPromise = new Promise<void>(resolve => socket.once('close', resolve))
  const handshakeTimer = setTimeout(() => fail(new IpcBridgeError('protocol', 'IPC handshake timed out')), 2000)
  function fail(error: IpcBridgeError): void {
    if (closed) return
    closed = true; clearTimeout(handshakeTimer); clearTimeout(frameTimer)
    stopWrite?.(error)
    for (const write of [...controls.splice(0), ...writes.splice(0)]) { write.release(); write.reject(error) }
    pendingCredit.clear()
    socket.destroy()
    if (authenticated) unavailable(error); else rejectReady(error)
  }
  function pump(): void {
    if (active || closed || !controls.length && !writes.length) return
    const first=controls[0],barrier=first?.terminal?writes.findIndex(write=>write.requestId===first.requestId&&write.order<first.order):-1
    const write = barrier>=0?writes.splice(barrier,1)[0]!:(controls.length ? controls : writes).shift()!; active = write
    if (write.requestId !== undefined && pendingCredit.get(write.requestId) === write) pendingCredit.delete(write.requestId)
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
    get version() { return version },
    get sessionId() { return sessionId },
    get capabilities() { return capabilities },
    send(frame) {
      if (closed) return Promise.reject(new IpcBridgeError('unavailable', 'IPC connection closed'))
      const metadataBytes = frame.metadata === undefined ? 0 : Buffer.byteLength(JSON.stringify(frame.metadata))
      const control = version === 3 && [5,6,9,10,11,12,13].includes(frame.kind)
      const credit = version === 3 && frame.kind === 9 && frame.metadata && Object.keys(frame.metadata).join(',') === 'bytes' && Number.isSafeInteger(frame.metadata.bytes) && (frame.metadata.bytes as number) > 0 && (frame.metadata.bytes as number) <= 65536 ? frame.metadata.bytes as number : undefined
      const previous = credit === undefined ? undefined : pendingCredit.get(frame.requestId)
      if (previous) {
        const total = previous.credit! + credit!
        if (total > 65536) { fail(new IpcBridgeError('protocol', 'IPC pending credit exceeds stream window')); return Promise.reject(new IpcBridgeError('protocol', 'Invalid outgoing credit')) }
        try { previous.wire = encodeIpcFrame({ ...frame, metadata: { bytes: total } }, version); previous.credit = total; return previous.promise }
        catch { fail(new IpcBridgeError('protocol', 'Invalid outgoing IPC frame')); return Promise.reject(new IpcBridgeError('protocol', 'Invalid outgoing IPC frame')) }
      }
      const release = (control ? controlWriter : writer).reserve(credit === undefined ? 24 + metadataBytes + frame.payload.byteLength : 64)
      if (!release) { fail(new IpcBridgeError('unavailable', 'IPC writer capacity exceeded')); return Promise.reject(new IpcBridgeError('unavailable', 'IPC writer capacity exceeded')) }
      try {
        const wire = encodeIpcFrame(frame, version)
        let resolve!: () => void, reject!: (error: Error) => void
        const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
        const write: Write = { wire, release, resolve, reject, promise, order:++writeSequence, terminal:version===3&&[5,10,11].includes(frame.kind), requestId:frame.requestId, ...(credit === undefined ? {} : { credit }) }
        if (credit !== undefined) pendingCredit.set(frame.requestId, write)
        ;(control ? controls : writes).push(write); pump(); return promise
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
          || Object.keys(metadata).sort().join(',') !== (version === 3 ? 'capabilities,clientNonce,gatewayArtifactId,nodeInstanceId,sessionId' : 'clientNonce,gatewayArtifactId,sessionId')
          || metadata.gatewayArtifactId !== connection.gatewayArtifactId || metadata.clientNonce !== nonce
          || typeof metadata.sessionId !== 'string' || !/^[a-f0-9]{32}$/.test(metadata.sessionId)) throw new Error('Invalid ACK')
        if (version === 3) {
          capabilities = parseIpcCapabilities(metadata.capabilities)
          if (metadata.nodeInstanceId !== options!.nodeInstanceId || capabilities.some(capability => !offered.includes(capability)) || required.some(capability => !capabilities.includes(capability))) throw new Error('Invalid negotiated capability or identity')
        } else capabilities = ['unary-json','unary-bytes']
        sessionId = metadata.sessionId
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
    void channel.send({ kind: 1, mode: 0, requestId: 0n, metadata: { token: connection.token, gatewayArtifactId: connection.gatewayArtifactId, clientNonce: nonce, ...(options ? { nodeInstanceId: options.nodeInstanceId, capabilities: offered, requiredCapabilities: required } : {}) }, payload: new Uint8Array() }).catch(() => {})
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

/** A compatibility retry happens only during handshake, before any operation. */
export async function openNegotiatedIpcConnection(input: IpcBridgeConnection, receive: (frame: IpcFrame) => void, unavailable: (error: IpcBridgeError) => void, options: IpcSessionOptions, signal?: AbortSignal): Promise<IpcChannel> {
  try { return await openIpcConnection(input, receive, unavailable, signal, options) }
  catch (error) {
    const advanced = options.requiredCapabilities?.some(capability => capability !== 'unary-json' && capability !== 'unary-bytes')
    if (signal?.aborted || advanced || !(error instanceof IpcBridgeError) || error.kind !== 'unavailable') throw error
    return openIpcConnection(input, receive, unavailable, signal)
  }
}
