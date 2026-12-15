import { isGoImportPath } from '../package/map.js'
import { validateGoRegistrations, type GoRouteRegistration } from '../route/registration.js'

export interface GatewayBridgeOperation {
  operation: string
  mode: 'json' | 'bytes'
  package: string
  function: string
}
export interface GatewayBridge { operations?: readonly GatewayBridgeOperation[]; register?: readonly GoRouteRegistration[] }

export function resolveGatewayBridge(value: unknown): GatewayBridge | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('gateway.bridge must be an object')
  const input = { ...value as Record<string, unknown> }
  for (const key of Object.keys(input)) {
    if (key === 'routes') throw new Error('gateway.bridge.routes was removed; migrate method/path HTTP handlers to explicit gateway.bridge.operations with operation, mode, package and function')
    if (key === 'maxRequestBodyBytes' || key === 'maxResponseBodyBytes') throw new Error('gateway.bridge.' + key + ' was removed; IPC JSON/bytes payloads have a fixed 1 MiB limit')
    if (key === 'requestTimeoutMs') throw new Error('gateway.bridge.requestTimeoutMs was removed; use per-call timeoutMs (default 5000 ms, maximum 30000 ms)')
    if (key !== 'operations' && key !== 'register') throw new Error('Unknown gateway.bridge.' + key)
  }
  if (input.operations === undefined && input.register !== undefined) input.operations = []
  if (!Array.isArray(input.operations)) throw new Error('gateway.bridge.operations must be an array')
  if (input.register !== undefined) validateGoRegistrations(input.register as GoRouteRegistration[])
  const names = new Set<string>()
  const operations = input.operations.map((item: unknown, index: number): GatewayBridgeOperation => {
    const prefix = 'gateway.bridge.operations[' + index + ']'
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(prefix + ' must be an object')
    const entry = item as Record<string, unknown>
    for (const key of Object.keys(entry)) if (!['operation', 'mode', 'package', 'function'].includes(key)) throw new Error('Unknown ' + prefix + '.' + key)
    if (typeof entry.operation !== 'string' || entry.operation.length > 128 || !/^[a-z][a-z0-9]*(?:[._][a-z0-9]+)*$/.test(entry.operation)) throw new Error(prefix + '.operation must be a lowercase dotted or underscored operation name (maximum 128 characters)')
    if (names.has(entry.operation)) throw new Error('Duplicate gateway bridge operation: ' + entry.operation)
    if (entry.mode !== 'json' && entry.mode !== 'bytes') throw new Error(prefix + '.mode must be json or bytes')
    if (typeof entry.package !== 'string' || !isGoImportPath(entry.package) || ['std', 'cmd', 'tool', 'work', 'all'].includes(entry.package)) throw new Error(prefix + '.package must be a valid Go import path')
    if (typeof entry.function !== 'string' || !/^[A-Z][A-Za-z0-9_]*$/.test(entry.function)) throw new Error(prefix + '.function must be an exported Go function with signature func(context.Context, []byte) ([]byte, error)')
    names.add(entry.operation)
    return { operation: entry.operation, mode: entry.mode, package: entry.package, function: entry.function }
  })
  return { operations, ...(input.register === undefined ? {} : { register: input.register as GoRouteRegistration[] }) }
}
