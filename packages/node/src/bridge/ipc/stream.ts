import { Duplex } from 'node:stream'
import { IPC_STREAM_LIMITS, type IpcFrame } from '@nexusmc-cn/polyroute-shared'
import { IpcBridgeError } from './error.js'

export class SessionBudget {
  private owned = 0
  get usedBytes(): number { return this.owned }
  get availableBytes(): number { return IPC_STREAM_LIMITS.ownedBytes - this.owned }
  reserve(bytes: number): boolean {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || this.owned + bytes > IPC_STREAM_LIMITS.ownedBytes) return false
    this.owned += bytes; return true
  }
  release(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.owned) throw new Error('Invalid Bridge buffer release')
    this.owned -= bytes
  }
}
export interface CreditStreamTransport {
  requestId: bigint
  budget: SessionBudget
  send(frame: IpcFrame): Promise<void>
  onHalfClose?(): void
  onCancel?(error: Error): void
}
type WriteCallback = (error?: Error | null) => void

/** Application byte delivery, rather than socket drain, returns receive credit. */
export class CreditDuplex extends Duplex {
  readonly admitted: boolean
  private windowHeld = false
  private receiveWindow = IPC_STREAM_LIMITS.windowBytes as number
  private sendWindow = IPC_STREAM_LIMITS.windowBytes as number
  private unread = 0
  private peerHalfClosed = false
  private localHalfClosed = false
  private terminal = false
  private failure?: Error
  private wakeWriter?: () => void
  private readonly pendingReservations = new Set<() => void>()
  constructor(private readonly transport: CreditStreamTransport) {
    super({ allowHalfOpen: true, autoDestroy: false, readableHighWaterMark: 65536, writableHighWaterMark: 65536 })
    this.admitted = this.windowHeld = transport.budget.reserve(IPC_STREAM_LIMITS.windowBytes)
    const closeCompleted = () => { if (this.terminal && this.readableEnded && this.writableFinished) this.destroy() }
    this.on('end', closeCompleted); this.on('finish', closeCompleted)
  }
  get halvesClosed(): boolean { return this.peerHalfClosed && this.localHalfClosed }
  override _read(): void {}
  override emit(event: string | symbol, ...args: any[]): boolean {
    if (event === 'data' && !this.destroyed) {
      const bytes = (args[0] as Uint8Array).byteLength
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.unread) throw new IpcBridgeError('protocol', 'Invalid Bridge stream consumption')
      this.unread -= bytes; this.receiveWindow += bytes
      if (bytes && !this.terminal) void this.transport.send({ kind: 9, mode: 2, requestId: this.transport.requestId, metadata: { bytes }, payload: new Uint8Array() }).catch(error => this.shutdown(error))
    }
    return super.emit(event, ...args)
  }
  override setEncoding(_encoding: BufferEncoding): this { throw new IpcBridgeError('input', 'Bridge streams expose bytes; decode with a separate transform') }
  override write(chunk: any, encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback): boolean {
    const done = typeof encoding === 'function' ? encoding : callback
    const format = typeof encoding === 'string' ? encoding : undefined
    const bytes = typeof chunk === 'string' ? Buffer.byteLength(chunk, format) : chunk instanceof Uint8Array ? chunk.byteLength : -1
    if (bytes < 0) throw new TypeError('Bridge stream writes require bytes or a string')
    if (!this.admitted || !this.transport.budget.reserve(bytes)) {
      const error = new IpcBridgeError('overload', 'Bridge session buffer capacity exceeded')
      this.destroy(error); if (done) queueMicrotask(() => done(error)); return false
    }
    let released = false
    const release = () => { if (!released) { released = true; this.pendingReservations.delete(release); this.transport.budget.release(bytes) } }
    this.pendingReservations.add(release)
    const completed = (error?: Error | null) => { release(); done?.(error) }
    try { return format ? super.write(chunk, format, completed) : super.write(chunk, completed) }
    catch (error) { release(); throw error }
  }
  override end(chunk?: any, encoding?: BufferEncoding | (() => void), callback?: () => void): this {
    const done = typeof chunk === 'function' ? chunk : typeof encoding === 'function' ? encoding : callback
    if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') this.write(chunk, typeof encoding === 'string' ? encoding : undefined)
    return super.end(done)
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: WriteCallback): void {
    const write = async () => {
      let offset = 0
      while (offset < chunk.byteLength) {
        while (!this.sendWindow && !this.destroyed) await new Promise<void>(resolve => { this.wakeWriter = resolve })
        if (this.destroyed) throw this.failure ?? new IpcBridgeError('cancelled', 'Bridge stream closed')
        const size = Math.min(chunk.byteLength - offset, this.sendWindow, IPC_STREAM_LIMITS.chunkBytes)
        this.sendWindow -= size
        await this.transport.send({ kind: 8, mode: 2, requestId: this.transport.requestId, payload: new Uint8Array(chunk.buffer, chunk.byteOffset + offset, size) })
        offset += size
      }
    }
    void write().then(() => callback(), error => callback(error))
  }
  override _final(callback: WriteCallback): void {
    this.localHalfClosed = true
    void this.transport.send({ kind: 10, mode: 2, requestId: this.transport.requestId, payload: new Uint8Array() }).then(() => { this.transport.onHalfClose?.(); callback() }, error => callback(error))
  }
  receiveData(payload: Uint8Array, discard = false): void {
    if (this.peerHalfClosed || !discard && (this.terminal || this.destroyed) || !payload.byteLength || payload.byteLength > IPC_STREAM_LIMITS.chunkBytes || payload.byteLength > this.receiveWindow) throw new IpcBridgeError('protocol', 'Bridge stream receive credit exceeded')
    if (discard) { this.receiveWindow -= payload.byteLength; return }
    if (!this.windowHeld) throw new IpcBridgeError('overload', 'Bridge stream receive window unavailable')
    this.receiveWindow -= payload.byteLength; this.unread += payload.byteLength
    this.push(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength))
  }
  receiveCredit(bytes: number, discard = false): void {
    if (!discard && (this.terminal || this.destroyed) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 65536 || this.sendWindow + bytes > 65536) throw new IpcBridgeError('protocol', 'Invalid Bridge stream credit')
    this.sendWindow += bytes; const wake = this.wakeWriter; this.wakeWriter = undefined; wake?.()
  }
  receiveHalfClose(discard = false): void {
    if (this.peerHalfClosed || !discard && (this.terminal || this.destroyed)) throw new IpcBridgeError('protocol', 'Duplicate Bridge stream half close')
    this.peerHalfClosed = true; if (!discard) { this.push(null); this.transport.onHalfClose?.() }
  }
  complete(): void {
    if (!this.halvesClosed || this.terminal) throw new IpcBridgeError('protocol', 'Invalid Bridge stream terminal state')
    this.terminal = true
    if (this.readableEnded && this.writableFinished) this.destroy()
  }
  shutdown(error?: Error): void { this.terminal = true; this.destroy(error) }
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.failure = error ?? new IpcBridgeError('cancelled', 'Bridge stream cancelled')
    const wake = this.wakeWriter; this.wakeWriter = undefined; wake?.()
    this.unread = 0
    if (this.windowHeld) { this.windowHeld = false; this.transport.budget.release(IPC_STREAM_LIMITS.windowBytes) }
    // Queued callbacks release their own bytes; an active transport write still
    // owns its buffer until it finishes, even after application cancellation.
    if (!this.terminal) {
      this.terminal = true; this.transport.onCancel?.(this.failure)
      void this.transport.send({ kind: 6, mode: 0, requestId: this.transport.requestId, payload: new Uint8Array() }).catch(() => {})
    }
    callback(error)
  }
}
