import type { Duplex } from 'node:stream'
import type { IpcCapability } from '@nexusmc-cn/polyroute-shared'
import type { IpcJsonValue } from './json.js'

export interface BridgeHandlerContext { signal: AbortSignal }
export type JsonBridgeHandler = (input: IpcJsonValue, context: BridgeHandlerContext) => IpcJsonValue | Promise<IpcJsonValue>
export type BytesBridgeHandler = (input: Uint8Array, context: BridgeHandlerContext) => Uint8Array | Promise<Uint8Array>
export type StreamBridgeHandler = (stream: Duplex, context: BridgeHandlerContext) => void | Promise<void>
export type BridgeHandler = { mode: 0; handler: JsonBridgeHandler } | { mode: 1; handler: BytesBridgeHandler } | { mode: 2; handler: StreamBridgeHandler }

export class BridgeRegistry {
  private readonly handlers = new Map<string, BridgeHandler>()
  private frozen = false
  private executions = 0
  acquireExecution(): boolean { if (this.executions >= 64) return false; this.executions++; return true }
  releaseExecution(): void { if (this.executions < 1) throw new Error('Invalid Bridge execution release'); this.executions-- }
  registerJson(operation: string, handler: JsonBridgeHandler): void { this.add(operation, { mode: 0, handler }) }
  registerBytes(operation: string, handler: BytesBridgeHandler): void { this.add(operation, { mode: 1, handler }) }
  registerStream(operation: string, handler: StreamBridgeHandler): void { this.add(operation, { mode: 2, handler }) }
  private add(operation: string, entry: BridgeHandler): void {
    if (this.frozen) throw new Error('Bridge handler registry is frozen')
    if (typeof operation !== 'string' || operation.length > 128 || !/^[a-z][a-z0-9]*(?:[._][a-z0-9]+)*$/.test(operation) || typeof entry.handler !== 'function') throw new Error('Invalid Bridge operation or handler')
    if (this.handlers.has(operation)) throw new Error('Duplicate Node Bridge operation: ' + operation)
    this.handlers.set(operation, entry)
  }
  get(operation: string): BridgeHandler | undefined { return this.handlers.get(operation) }
  freeze(): readonly { operation: string; mode: number }[] {
    this.frozen = true
    return [...this.handlers].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([operation, entry]) => ({ operation, mode: entry.mode }))
  }
  requiredCapabilities(): IpcCapability[] {
    const modes = new Set([...this.handlers.values()].map(entry => entry.mode))
    return [...(modes.has(0) ? ['reverse-json' as const] : []), ...(modes.has(1) ? ['reverse-bytes' as const] : []), ...(modes.has(2) ? ['stream-bytes' as const] : [])]
  }
}
