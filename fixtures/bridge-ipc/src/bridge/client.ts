import { performance } from 'node:perf_hooks'
import { types } from 'node:util'
import { openConnection, type BridgeConnection } from './connection.js'
import { encodeFrame, MAX_PAYLOAD_BYTES, type Frame } from './frame.js'
import { assertJson, jsonBytes, type JsonValue } from './json.js'
export type { JsonValue } from './json.js'
export interface CallOptions { signal?: AbortSignal; timeoutMs?: number }
export interface BridgeClient {
  callJson(operation: string, value: JsonValue, options?: CallOptions): Promise<JsonValue>
  callBytes(operation: string, value: Uint8Array, options?: CallOptions): Promise<Uint8Array>
  close(): Promise<void>
}
export class BridgeError extends Error {
  constructor(readonly kind: string, message: string, readonly code = '') { super(message); this.name = 'BridgeError' }
}
interface Pending { mode: number; deadline: number; sent: boolean; releaseWrite(): void; resolve(v: any): void; reject(e: Error): void; cleanup(): void }
interface Queued { id: bigint; mode: number; operation?: string; payload: Uint8Array; release(): void }
const MAX_QUEUED = 8 * 1024 * 1024
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const typedArray = Object.getPrototypeOf(Uint8Array.prototype)
const storage = Object.getOwnPropertyDescriptor(typedArray, 'buffer')!.get!
const storageLength = Object.getOwnPropertyDescriptor(typedArray, 'byteLength')!.get!
function byteLength(value: unknown): number {
  if (!types.isUint8Array(value) || types.isSharedArrayBuffer(storage.call(value))) throw new Error('Invalid byte storage')
  const length = storageLength.call(value) as number
  if (length > MAX_PAYLOAD_BYTES) throw new Error('Byte payload limit exceeded')
  return length
}

export async function connectBridge(connection: BridgeConnection): Promise<BridgeClient> {
  const opened = await openConnection(connection), socket = opened.socket
  const pending = new Map<bigint, Pending>(), queue: Queued[] = []
  let nextId = 0n, queuedBytes = 0, pumping = false, closed = false
  function reserve(cost: number): () => void {
    queuedBytes += cost
    let held = true
    return () => { if (held) { held = false; if (!closed) queuedBytes -= cost } }
  }
  function fail(error: BridgeError) {
    if (closed) return
    closed = true; socket.destroy(); queue.length = 0; queuedBytes = 0
    for (const value of pending.values()) { value.cleanup(); value.reject(error) }
    pending.clear()
  }
  function settle(id: bigint, error?: Error, value?: unknown) {
    const call = pending.get(id); if (!call) return
    pending.delete(id); call.cleanup(); if (error) call.reject(error); else call.resolve(value)
  }
  function cancel(id: bigint, kind: string) {
    const call = pending.get(id); if (!call) return
    settle(id, new BridgeError(kind, kind === 'timeout' ? 'Bridge deadline exceeded' : 'Bridge call cancelled'))
    if (!call.sent) return
    if (queuedBytes + 24 > MAX_QUEUED) { fail(new BridgeError('unavailable', 'Cancel queue full')); return }
    queue.unshift({ id, mode: 0, payload: new Uint8Array(), release: reserve(24) }); void pump()
  }
  async function pump() {
    if (pumping || closed) return
    pumping = true
    try {
      while (queue.length && !closed) {
        const entry = queue.shift()!, call = pending.get(entry.id)
        if (entry.operation && !call) { entry.release(); continue }
        const remaining = call ? Math.ceil(call.deadline - performance.now()) : 0
        if (entry.operation && remaining <= 0) { entry.release(); cancel(entry.id, 'timeout'); continue }
        const frame: Frame = { kind: entry.operation ? 3 : 6, mode: entry.mode, requestId: entry.id,
          metadata: entry.operation ? { operation: entry.operation, timeoutMs: remaining } : undefined, payload: entry.payload }
        const wire = encodeFrame(frame)
        if (call) call.sent = true
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => finish(new Error('IPC write stalled')), 2000)
          let sent = false, drained = true, done = false
          const finish = (error?: Error | null) => {
            if (done || !error && (!sent || !drained)) return
            done = true; clearTimeout(timer); socket.off('close', onClose); socket.off('drain', onDrain)
            error ? reject(error) : resolve()
          }
          const onClose = () => finish(new Error('IPC closed during write'))
          const onDrain = () => { drained = true; finish() }
          socket.once('close', onClose)
          drained = socket.write(wire, error => { sent = true; finish(error) })
          if (!drained) socket.once('drain', onDrain)
        })
        entry.release()
      }
    } catch { fail(new BridgeError('unavailable', 'IPC write failed')) }
    finally { pumping = false }
  }
  socket.on('data', chunk => {
    try {
      for (const frame of opened.decoder.push(chunk)) {
        if (frame.requestId < 1n || frame.requestId > nextId || ![4, 5].includes(frame.kind)) throw new Error('Unexpected response')
        const call = pending.get(frame.requestId)
        if (!call) continue // a completed cancellation may receive a late result
        if (!call.sent || frame.mode !== call.mode) throw new Error('Response mode or request state mismatch')
        const metadata = frame.metadata
        if (frame.kind === 5) {
          if (!metadata || Object.keys(metadata).sort().join(',') !== 'code,kind,message' || frame.payload.length
            || typeof metadata.code !== 'string' || typeof metadata.message !== 'string'
            || typeof metadata.kind !== 'string' || !['input', 'business', 'timeout', 'cancelled', 'overload'].includes(metadata.kind)) throw new Error('Invalid error')
          call.releaseWrite() // A valid response proves the peer received the request.
          settle(frame.requestId, new BridgeError(metadata.kind, metadata.message, metadata.code))
        } else {
          if (!metadata || Object.keys(metadata).length) throw new Error('Invalid result metadata')
          const value = frame.mode === 1 ? frame.payload : JSON.parse(text.decode(frame.payload))
          if (frame.mode === 0) assertJson(value)
          call.releaseWrite()
          settle(frame.requestId, undefined, value)
        }
      }
    } catch { fail(new BridgeError('protocol', 'Invalid IPC response')) }
  })
  socket.on('error', () => fail(new BridgeError('unavailable', 'IPC endpoint unavailable')))
  socket.on('end', () => {
    try { opened.decoder.finish() } catch { fail(new BridgeError('protocol', 'Truncated IPC response')); return }
    fail(new BridgeError('unavailable', 'IPC endpoint closed'))
  })
  socket.on('close', () => fail(new BridgeError('unavailable', 'IPC connection closed')))
  socket.resume()
  function invoke(operation: string, mode: number, value: unknown, options: CallOptions = {}): Promise<any> {
    try {
      if (closed) throw new BridgeError('unavailable', 'Bridge is closed')
      if (options.signal?.aborted) throw new BridgeError('cancelled', 'Call already cancelled')
      const duration = options.timeoutMs ?? 5000, began = performance.now()
      if (typeof operation !== 'string' || operation.length > 128 || !/^[a-z][a-z0-9]*(?:[._][a-z0-9]+)*$/.test(operation)
        || !Number.isSafeInteger(duration) || duration < 1 || duration > 30000) throw new BridgeError('input', 'Invalid operation or timeout')
      if (pending.size >= 64) throw new BridgeError('overload', 'Bridge in-flight limit exceeded')
      const length = mode === 1 ? byteLength(value) : 0
      if (queuedBytes + length + 4096 + 24 > MAX_QUEUED) throw new BridgeError('overload', 'Bridge queue limit exceeded')
      if (mode === 0 && queuedBytes + MAX_PAYLOAD_BYTES + 4120 > MAX_QUEUED
        && queuedBytes + assertJson(value) + 4120 > MAX_QUEUED) throw new BridgeError('overload', 'Bridge queue limit exceeded')
      // TypedArray construction copies internal storage, bypassing user iterators and species.
      const payload = mode === 0 ? jsonBytes(value) : new Uint8Array(value as Uint8Array)
      const cost = 24 + 4096 + payload.length
      if (queuedBytes + cost > MAX_QUEUED) throw new BridgeError('overload', 'Bridge queue limit exceeded')
      if (nextId === 0xffffffffffffffffn) { fail(new BridgeError('protocol', 'Request ID exhausted')); throw new BridgeError('unavailable', 'Request ID exhausted') }
      const id = ++nextId
      return new Promise((resolve, reject) => {
        const releaseWrite = reserve(cost)
        const abort = () => cancel(id, 'cancelled')
        const timer = setTimeout(() => cancel(id, 'timeout'), Math.max(1, duration - (performance.now() - began)))
        pending.set(id, { mode, deadline: began + duration, sent: false, releaseWrite, resolve, reject, cleanup() { clearTimeout(timer); options.signal?.removeEventListener('abort', abort) } })
        options.signal?.addEventListener('abort', abort, { once: true })
        queue.push({ id, mode, operation, payload, release: releaseWrite }); void pump()
      })
    } catch (error) { return Promise.reject(error instanceof BridgeError ? error : new BridgeError('input', (error as Error).message)) }
  }
  return { callJson: (operation, value, options) => invoke(operation, 0, value, options),
    callBytes: (operation, value, options) => invoke(operation, 1, value, options),
    async close() { fail(new BridgeError('unavailable', 'Bridge client closed')); await opened.close() } }
}
