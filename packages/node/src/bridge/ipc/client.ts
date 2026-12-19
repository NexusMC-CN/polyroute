import { performance } from 'node:perf_hooks'
import { IPC_HEADER_BYTES, IPC_LIMITS, IPC_MAX_METADATA_BYTES, IPC_MAX_PAYLOAD_BYTES, IPC_MAX_REQUEST_ID, parseIpcBridgeConnection, type IpcBridgeConnection, type IpcFrame } from '@nexusmc-cn/polyroute-shared'
import { openIpcConnection, type IpcChannel } from './connection.js'
import { IpcBridgeError, type IpcErrorKind } from './error.js'
import { assertPlainJson, byteInputLength, encodePlainJson, snapshotBytes, type IpcJsonValue } from './json.js'
import { IpcQueue } from './queue.js'
export { IpcBridgeError } from './error.js'
export interface IpcCallOptions { signal?: AbortSignal; timeoutMs?: number }
export interface IpcGoBridgeClient {
  callJson(operation: string, value: IpcJsonValue, options?: IpcCallOptions): Promise<IpcJsonValue>
  callBytes(operation: string, value: Uint8Array, options?: IpcCallOptions): Promise<Uint8Array>
  close(): Promise<void>
}
interface Call {
  written?: Promise<void>
  id?: bigint; operation: string; mode: number; deadline: number; payload?: Uint8Array
  sent: boolean; settled: boolean
  resolve(value: any): void; reject(error: Error): void; cleanup(): void
}
export interface PreparedIpcCall { operation: string; mode: number; deadline: number; payload: Uint8Array; signal?: AbortSignal }
const overhead = IPC_HEADER_BYTES + IPC_MAX_METADATA_BYTES
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const preparedInvokers = new WeakMap<IpcGoBridgeClient, (call: PreparedIpcCall) => Promise<any>>()
export interface IpcClientHooks {
  open(receive: (frame: IpcFrame) => void, unavailable: (error: IpcBridgeError) => void): Promise<IpcChannel>
  receive(frame: IpcFrame): boolean
  nextRequestId(): bigint
  budget: { readonly availableBytes: number; reserve(bytes: number): boolean; release(bytes: number): void }
}

export function prepareIpcCall(operation: string, mode: number, value: unknown, options: IpcCallOptions, defaultTimeout: number, availableBytes: number = IPC_LIMITS.maxOwnedBytes): PreparedIpcCall {
  const began = performance.now(), signal = options.signal, timeout = options.timeoutMs ?? defaultTimeout
  if (signal?.aborted) throw new IpcBridgeError('cancelled', 'IPC call already cancelled')
  if (typeof operation !== 'string' || operation.length > 128 || !/^[a-z][a-z0-9]*(?:[._][a-z0-9]+)*$/.test(operation)
    || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 30000) throw new IpcBridgeError('input', 'Invalid IPC operation or timeout')
  const available = availableBytes - overhead
  if (available < (mode === 1 ? byteInputLength(value) : IPC_MAX_PAYLOAD_BYTES)) throw new IpcBridgeError('overload', 'IPC payload credit exhausted')
  const payload = mode === 1 ? snapshotBytes(value) : encodePlainJson(value, available)
  if (performance.now() - began >= timeout) throw new IpcBridgeError('timeout', 'IPC deadline elapsed during encoding')
  return { operation, mode, deadline: began + timeout, payload, signal }
}

export function invokePreparedIpcCall(client: IpcGoBridgeClient, call: PreparedIpcCall): Promise<any> {
  const invoke = preparedInvokers.get(client)
  return invoke ? invoke(call) : Promise.reject(new IpcBridgeError('unavailable', 'IPC client is unavailable'))
}

/** Authenticated local IPC transport used by the public async bridge facade. */
export async function connectIpcGoBridge(input: IpcBridgeConnection, onUnavailable?: (error: IpcBridgeError) => void, signal?: AbortSignal, hooks?: IpcClientHooks): Promise<IpcGoBridgeClient> {
  let connection: IpcBridgeConnection
  try { connection = parseIpcBridgeConnection(input) } catch { throw new IpcBridgeError('input', 'Invalid local IPC connection') }
  const queue = new IpcQueue<Call>(hooks?.budget), all = new Set<Call>(), wire = new Map<bigint, Call>()
  let nextId = 0n, closed = false, pumping = false, channel: IpcChannel
  function settle(call: Call, error?: Error, value?: unknown): void {
    if (call.settled) return
    call.settled = true; call.cleanup()
    if (error) call.reject(error); else call.resolve(value)
  }
  function fail(error: IpcBridgeError, notify = true): void {
    if (closed) return
    closed = true
    for (const call of all) { call.payload = undefined; settle(call, error) }
    queue.clear(); all.clear(); wire.clear()
    void channel?.close()
    if (notify) { try { onUnavailable?.(error) } catch { /* Observer failures cannot interrupt transport cleanup. */ } }
  }
  function cancel(call: Call, kind: 'timeout' | 'cancelled'): void {
    if (closed || call.settled) return
    settle(call, new IpcBridgeError(kind, kind === 'timeout' ? 'IPC call deadline exceeded' : 'IPC call cancelled'))
    if (!call.sent) { queue.cancelQueued(call); all.delete(call); call.payload = undefined; return }
    const send = () => channel.send({ kind: 6, mode: 0, requestId: call.id!, payload: new Uint8Array() })
    void (channel.version === 3 ? call.written!.then(send) : send()).catch(() => fail(new IpcBridgeError('unavailable', 'IPC cancellation write failed')))
  }
  async function pump(): Promise<void> {
    if (pumping || closed) return
    pumping = true
    try {
      let call: Call | undefined
      while (!closed && (call = queue.take())) {
        const remaining = Math.floor(call.deadline - performance.now())
        if (remaining < 1) { queue.complete(call); all.delete(call); call.payload = undefined; settle(call, new IpcBridgeError('timeout', 'IPC call deadline exceeded')); continue }
        if (nextId === IPC_MAX_REQUEST_ID) { fail(new IpcBridgeError('protocol', 'IPC request ID exhausted')); return }
        call.id = hooks ? hooks.nextRequestId() : ++nextId; call.sent = true; wire.set(call.id, call)
        const written = channel.send({ kind: 3, mode: call.mode, requestId: call.id, metadata: { operation: call.operation, timeoutMs: remaining }, payload: call.payload! })
        call.written = written
        call.payload = undefined
        await written
      }
    } catch { fail(new IpcBridgeError('unavailable', 'IPC request write failed')) }
    finally { pumping = false }
  }
  function receive(frame: IpcFrame): void {
    if (hooks?.receive(frame)) return
    const call = wire.get(frame.requestId), metadata = frame.metadata
    if (!call || !call.sent || frame.mode !== call.mode || frame.kind !== 4 && frame.kind !== 5) throw new Error('Unexpected IPC response')
    let result: unknown, error: IpcBridgeError | undefined
    if (frame.kind === 5) {
      if (!metadata || Object.keys(metadata).sort().join(',') !== 'code,kind,message' || frame.payload.byteLength
        || typeof metadata.kind !== 'string' || !['input', 'business', 'timeout', 'cancelled', 'overload'].includes(metadata.kind)
        || typeof metadata.code !== 'string' || metadata.code.length < 1 || metadata.code.length > 64
        || typeof metadata.message !== 'string' || metadata.message.length > 512) throw new Error('Invalid IPC error')
      error = new IpcBridgeError(metadata.kind as IpcErrorKind, metadata.message, metadata.code)
    } else {
      if (!metadata || Object.keys(metadata).length) throw new Error('Invalid IPC response metadata')
      result = frame.mode === 1 ? frame.payload : JSON.parse(utf8.decode(frame.payload))
      if (frame.mode === 0) assertPlainJson(result)
    }
    wire.delete(frame.requestId); queue.complete(call); all.delete(call); settle(call, error, result); void pump()
  }
  channel = await (hooks ? hooks.open(receive, fail) : openIpcConnection(connection, receive, fail, signal))
  if (closed) { await channel.close(); throw new IpcBridgeError('protocol', 'IPC closed during handshake') }
  function invokePrepared(prepared: PreparedIpcCall): Promise<any> {
    const { operation, mode, deadline, payload, signal } = prepared
    try {
      if (closed) throw new IpcBridgeError('unavailable', 'IPC client is closed')
      if (signal?.aborted) throw new IpcBridgeError('cancelled', 'IPC call already cancelled')
      if (deadline - performance.now() < 1) throw new IpcBridgeError('timeout', 'IPC call deadline exceeded')
      if (!queue.hasWaitingCapacity) throw new IpcBridgeError('overload', 'IPC waiting queue full')
      return new Promise((resolve, reject) => {
        const abort = () => cancel(call, 'cancelled')
        const timer = setTimeout(() => cancel(call, 'timeout'), Math.max(1, deadline - performance.now()))
        const call: Call = { operation, mode, deadline, payload, sent: false, settled: false, resolve, reject, cleanup() { clearTimeout(timer); signal?.removeEventListener('abort', abort) } }
        if (!queue.enqueue(call, overhead + payload.byteLength)) { call.cleanup(); reject(new IpcBridgeError('overload', 'IPC admission rejected')); return }
        all.add(call); signal?.addEventListener('abort', abort, { once: true }); void pump()
      })
    } catch (error) { return Promise.reject(error instanceof IpcBridgeError ? error : new IpcBridgeError('input', (error as Error).message)) }
  }
  function invoke(operation: string, mode: number, value: unknown, options: IpcCallOptions = {}): Promise<any> {
    try {
      if (closed) throw new IpcBridgeError('unavailable', 'IPC client is closed')
      if (!queue.hasWaitingCapacity) throw new IpcBridgeError('overload', 'IPC waiting queue full')
      return invokePrepared(prepareIpcCall(operation, mode, value, options, connection.requestTimeoutMs, queue.availableBytes))
    }
    catch (error) { return Promise.reject(error instanceof IpcBridgeError ? error : new IpcBridgeError('input', (error as Error).message)) }
  }
  const client: IpcGoBridgeClient = { callJson: (name, value, options) => invoke(name, 0, value, options), callBytes: (name, value, options) => invoke(name, 1, value, options), async close() { fail(new IpcBridgeError('unavailable', 'IPC client closed'), false); await channel.close() } }
  preparedInvokers.set(client, invokePrepared)
  return client
}
