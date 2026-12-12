import { types } from 'node:util'
import { MAX_PAYLOAD_BYTES } from './frame.js'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export function assertJson(value: unknown): number {
  let nodes = 0, stringUnits = 0
  const ancestors = new Set<object>()
  function visit(item: unknown, depth: number): void {
    if (++nodes > 100000 || depth > 128) throw new Error('JSON traversal limit exceeded')
    if (item === null || typeof item === 'boolean') return
    if (typeof item === 'string') { stringUnits += item.length; if (stringUnits > MAX_PAYLOAD_BYTES) throw new Error('JSON string limit exceeded'); return }
    if (typeof item === 'number' && Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item))) return
    if (!item || typeof item !== 'object' || types.isProxy(item) || ancestors.has(item)) throw new Error('Invalid JSON value')
    const array = Array.isArray(item), prototype = Object.getPrototypeOf(item)
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new Error('Expected plain JSON')
    if ('toJSON' in item || Object.getOwnPropertySymbols(item).some(key => Object.getOwnPropertyDescriptor(item, key)?.enumerable)) throw new Error('Invalid JSON properties')
    ancestors.add(item)
    const names = Object.keys(item)
    if (names.length > 100000 || array && (item.length > 100000 || names.length !== item.length)) throw new Error('JSON collection limit exceeded')
    for (const name of names) {
      if (array && (!/^(0|[1-9][0-9]*)$/.test(name) || Number(name) >= item.length)) throw new Error('Invalid JSON array key')
      stringUnits += name.length; if (stringUnits > MAX_PAYLOAD_BYTES) throw new Error('JSON key limit exceeded')
      const field = Object.getOwnPropertyDescriptor(item, name)!
      if (!('value' in field)) throw new Error('JSON getters are unsupported')
      visit(field.value, depth + 1)
    }
    ancestors.delete(item)
  }
  visit(value, 0)
  // UTF-8 and JSON escaping cannot be smaller than this cheap lower bound.
  return stringUnits + nodes
}
export function jsonBytes(value: unknown): Uint8Array {
  assertJson(value)
  const bytes = Buffer.from(JSON.stringify(value))
  if (bytes.length > MAX_PAYLOAD_BYTES) throw new Error('JSON payload limit exceeded')
  return bytes
}
