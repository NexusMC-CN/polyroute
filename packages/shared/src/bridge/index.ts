import { readObject, readString } from '../protocol/index.js'
import { types } from 'node:util'

export const BRIDGE_TOKEN_HEADER = 'x-polyroute-bridge-token'
export const BRIDGE_ARTIFACT_HEADER = 'x-polyroute-bridge-artifact'
export const BRIDGE_PROTOCOL_HEADER = 'x-polyroute-bridge-protocol'
export const BRIDGE_ERROR_HEADER = 'x-polyroute-bridge-error'
export const BRIDGE_DEADLINE_HEADER = 'x-polyroute-bridge-deadline'
export const BRIDGE_REQUEST_HEADER = 'x-polyroute-bridge-request'
export const BRIDGE_READY_PATH = '/__polyroute/bridge/ready'
export const ACTIVATE_PATH = '/__polyroute/control/activate'

export interface GoBridgeConnection {
  protocolVersion: 1
  endpoint: string
  token: string
  gatewayArtifactId: string
  maxRequestBodyBytes: number
  maxResponseBodyBytes: number
  requestTimeoutMs: number
}

export type GoBridgeErrorKind = 'input' | 'business' | 'timeout' | 'cancelled' | 'unavailable' | 'protocol'

/** Accept only canonical, literal loopback HTTP origins; never resolve DNS. */
export function parseLoopbackOrigin(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Expected a literal loopback HTTP origin')
  const match = /^http:\/\/(127(?:\.(?:0|[1-9][0-9]{0,2})){3}|\[::1\]):([1-9][0-9]{0,4})(?![\s\S])/.exec(value)
  if (!match || Number(match[2]) > 65535 || match[1]!.split('.').some(part => Number(part) > 255)) {
    throw new Error('Expected a literal loopback HTTP origin with an explicit port')
  }
  return value
}

export function parseGoBridgeConnection(value: unknown): GoBridgeConnection {
  const fields = readObject(value, 'Go bridge connection')
  if (fields.protocolVersion !== 1) throw new Error('Unsupported Go bridge protocol version')
  const token = readString(fields, 'token')
  if (!/^[A-Za-z0-9_-]+(?![\s\S])/.test(token)) throw new Error('Invalid Go bridge token')
  const result: GoBridgeConnection = {
    protocolVersion: 1, endpoint: parseLoopbackOrigin(fields.endpoint), token,
    gatewayArtifactId: readString(fields, 'gatewayArtifactId'),
    maxRequestBodyBytes: bridgeLimit(fields.maxRequestBodyBytes, 'maxRequestBodyBytes', 2147483647),
    maxResponseBodyBytes: bridgeLimit(fields.maxResponseBodyBytes, 'maxResponseBodyBytes', 2147483647),
    requestTimeoutMs: bridgeLimit(fields.requestTimeoutMs, 'requestTimeoutMs', 3600000),
  }
  for (const key of Object.keys(fields)) {
    if (!Object.hasOwn(result, key)) throw new Error('Unexpected Go bridge connection field: ' + key)
  }
  return result
}

function bridgeLimit(value: unknown, name: string, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error('Invalid Go bridge ' + name)
  }
  return value
}

/** Refuse values JSON.stringify would silently lose, round or transform. */
export function assertBridgeJson(value: unknown): void {
  const seen = new Set<object>()
  function visit(item: unknown, depth: number): void {
    if (depth > 128) throw new Error('Go bridge JSON nesting limit exceeded')
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return
    if (typeof item === 'number' && Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item))) return
    if (typeof item !== 'object' || item === null || seen.has(item)) throw new Error('Value is not lossless Go bridge JSON')
    if (types.isProxy(item)) throw new Error('JSON cannot encode proxy objects')
    const prototype = Object.getPrototypeOf(item)
    if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) throw new Error('Value is not plain Go bridge JSON')
    if (Array.isArray(item) && prototype !== Array.prototype) throw new Error('Value is not a plain JSON array')
    if ('toJSON' in item) throw new Error('JSON serialization hooks are not supported')
    if (Object.getOwnPropertySymbols(item).some(key => Object.getOwnPropertyDescriptor(item, key)?.enumerable)) throw new Error('JSON cannot encode symbol keys')
    seen.add(item)
    if (Array.isArray(item)) {
      if (Object.keys(item).some(name => !/^(0|[1-9][0-9]*)$/.test(name) || Number(name) >= item.length)) {
        throw new Error('JSON cannot encode extra array properties')
      }
      for (let index = 0; index < item.length; index++) {
        const field = Object.getOwnPropertyDescriptor(item, String(index))
        if (!field || !('value' in field)) throw new Error('JSON cannot encode sparse arrays or array accessors')
        visit(field.value, depth + 1)
      }
    } else {
      for (const key of Object.keys(item)) {
        const field = Object.getOwnPropertyDescriptor(item, key)!
        if (!('value' in field)) throw new Error('JSON cannot encode accessor properties')
        visit(field.value, depth + 1)
      }
    }
    seen.delete(item)
  }
  visit(value, 0)
}
