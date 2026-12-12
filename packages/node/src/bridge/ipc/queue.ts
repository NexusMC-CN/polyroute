import { IPC_LIMITS } from '@nexusmc/polyroute-shared'

/** Call admission survives local Promise cancellation and successful socket writes. */
export class IpcQueue<T> {
  private readonly waiting: T[] = []
  private readonly records = new Map<T, { cost: number; sent: boolean }>()
  private owned = 0
  private wire = 0
  get availableBytes(): number { return IPC_LIMITS.maxOwnedBytes - this.owned }
  get hasWaitingCapacity(): boolean { return this.waiting.length < IPC_LIMITS.maxQueuedCalls }
  enqueue(value: T, cost: number): boolean {
    if (!Number.isSafeInteger(cost) || cost < 0 || cost > this.availableBytes || !this.hasWaitingCapacity || this.records.has(value)) return false
    this.records.set(value, { cost, sent: false }); this.waiting.push(value); this.owned += cost
    return true
  }
  take(): T | undefined {
    if (this.wire >= IPC_LIMITS.maxInFlightCalls || !this.waiting.length) return undefined
    const value = this.waiting.shift()!
    this.records.get(value)!.sent = true; this.wire++
    return value
  }
  cancelQueued(value: T): boolean {
    const record = this.records.get(value)
    if (!record || record.sent) return false
    this.waiting.splice(this.waiting.indexOf(value), 1); this.complete(value)
    return true
  }
  complete(value: T): void {
    const record = this.records.get(value)
    if (!record) return
    this.records.delete(value); this.owned -= record.cost
    if (record.sent) this.wire--
  }
  clear(): void { this.waiting.length = 0; this.records.clear(); this.owned = 0; this.wire = 0 }
}

/** Each writer allocation has its own idempotent release, never a call release. */
export class IpcWriterBudget {
  private used = 0
  reserve(cost: number): (() => void) | undefined {
    if (cost < 0 || !Number.isSafeInteger(cost) || this.used + cost > IPC_LIMITS.maxWriterBytes) return undefined
    this.used += cost
    let held = true
    return () => { if (held) { held = false; this.used -= cost } }
  }
}
