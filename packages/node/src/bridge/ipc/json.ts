import { types } from 'node:util'
import { IPC_MAX_PAYLOAD_BYTES } from '@nexusmc-cn/polyroute-shared'
export type IpcJsonValue = null | boolean | number | string | IpcJsonValue[] | { [key: string]: IpcJsonValue }
const typedArray = Object.getPrototypeOf(Uint8Array.prototype)
const bufferOf = Object.getOwnPropertyDescriptor(typedArray, 'buffer')!.get!
const lengthOf = Object.getOwnPropertyDescriptor(typedArray, 'byteLength')!.get!
const resizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')!.get!
export function byteInputLength(value: unknown): number {
  if (types.isProxy(value) || !types.isUint8Array(value)) throw new Error('Expected stable Uint8Array storage')
  const buffer = bufferOf.call(value) as ArrayBuffer
  if (types.isSharedArrayBuffer(buffer) || resizable.call(buffer)) throw new Error('Unstable byte storage')
  new Uint8Array(buffer, 0, 0) // throws for a detached buffer, including zero-length views
  const length = lengthOf.call(value) as number
  if (length > IPC_MAX_PAYLOAD_BYTES) throw new Error('Byte payload limit exceeded')
  return length
}
export function snapshotBytes(value: unknown): Uint8Array {
  byteInputLength(value)
  return new Uint8Array(value as Uint8Array)
}

/** Descriptor traversal never invokes input hooks; output grows only within budget. */
function inspectPlainJson(value: unknown, available?: number): Uint8Array | undefined {
  const budget = Math.min(available ?? IPC_MAX_PAYLOAD_BYTES, IPC_MAX_PAYLOAD_BYTES), parts: string[] = [], ancestors = new Set<object>()
  let bytes = 0, nodes = 1
  function append(text: string): void {
    if (available === undefined) return
    bytes += Buffer.byteLength(text)
    if (bytes > budget) throw new Error('JSON payload budget exceeded')
    parts.push(text)
  }
  function quoted(text: string): void {
    if (available === undefined) return
    if (text.length > budget - bytes) throw new Error('JSON string limit exceeded')
    append(JSON.stringify(text))
  }
  function visit(item: unknown, depth: number): void {
    if (depth > 128) throw new Error('JSON traversal limit exceeded')
    if (item === null) { append('null'); return }
    if (typeof item === 'string') { quoted(item); return }
    if (typeof item === 'boolean') { append(String(item)); return }
    if (typeof item === 'number' && Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item))) { append(JSON.stringify(item)); return }
    if (!item || typeof item !== 'object' || types.isProxy(item) || ancestors.has(item)) throw new Error('Invalid plain JSON value')
    const array = Array.isArray(item), prototype = Object.getPrototypeOf(item)
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new Error('Expected plain JSON data')
    if ('toJSON' in item) throw new Error('JSON serialization hooks are unsupported')
    // Enumerate keys once, then reject before allocating descriptors or visiting
    // values. Count even nonenumerable properties against traversal capacity.
    const ownKeys = Reflect.ownKeys(item)
    nodes += ownKeys.length - (array ? 1 : 0) // array length is intrinsic, not a data node
    if (nodes > 100000) throw new Error('JSON property limit exceeded')
    const keys: string[] = []
    for (const key of ownKeys) {
      const field = Object.getOwnPropertyDescriptor(item, key)!
      if (!('value' in field) || typeof key === 'symbol' && field.enumerable) throw new Error('JSON accessors and symbols are unsupported')
      if (typeof key === 'string' && field.enumerable) keys.push(key)
    }
    ancestors.add(item)
    if (array) {
      if (item.length > 100000 || keys.length !== item.length || keys.some(key => !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length)) throw new Error('Sparse or extended JSON array')
      append('[')
      for (let index = 0; index < item.length; index++) { if (index) append(','); visit(Object.getOwnPropertyDescriptor(item, String(index))!.value, depth + 1) }
      append(']')
    } else {
      append('{')
      keys.forEach((key, index) => { if (index) append(','); quoted(key); append(':'); visit(Object.getOwnPropertyDescriptor(item, key)!.value, depth + 1) })
      append('}')
    }
    ancestors.delete(item)
  }
  visit(value, 0)
  return available === undefined ? undefined : Buffer.from(parts.join(''))
}
export function encodePlainJson(value: unknown, available: number): Uint8Array { return inspectPlainJson(value, available)! }
/** The decoder already bounded wire bytes; checking a result must not re-encode it. */
export function assertPlainJson(value: unknown): void { inspectPlainJson(value) }
