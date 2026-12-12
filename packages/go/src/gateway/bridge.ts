import { isGoImportPath } from '../package/map.js'

export interface GatewayBridgeRoute { method: string; path: string; package: string; function: string }
export interface GatewayBridge {
  routes: readonly GatewayBridgeRoute[]
  maxRequestBodyBytes?: number
  maxResponseBodyBytes?: number
  requestTimeoutMs?: number
}

export function resolveGatewayBridge(value: unknown): Required<GatewayBridge> | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Gateway bridge must be an object')
  const input = value as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (!['routes', 'maxRequestBodyBytes', 'maxResponseBodyBytes', 'requestTimeoutMs'].includes(key)) throw new Error('Unknown Gateway bridge option: ' + key)
  }
  if (!Array.isArray(input.routes)) throw new Error('Gateway bridge routes must be an array')
  const keys = new Set<string>()
  const routes = input.routes.map((item: unknown): GatewayBridgeRoute => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid Gateway bridge route')
    const entry = item as Record<string, unknown>
    if (Object.keys(entry).some(key => !['method', 'path', 'package', 'function'].includes(key))
      || typeof entry.method !== 'string' || !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(entry.method)
      || typeof entry.path !== 'string' || !/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/.test(entry.path)
      || entry.path.split('/').some(part => part === '.' || part === '..') || entry.path.startsWith('/__polyroute')
      || typeof entry.package !== 'string' || !isGoImportPath(entry.package) || ['std', 'cmd', 'tool', 'work', 'all'].includes(entry.package)
      || typeof entry.function !== 'string' || !/^[A-Z][A-Za-z0-9_]*$/.test(entry.function)) throw new Error('Invalid Gateway bridge method, static path, package or exported function')
    const key = entry.method + ' ' + entry.path
    if (keys.has(key)) throw new Error('Duplicate Gateway bridge route: ' + key)
    keys.add(key)
    return { method: entry.method, path: entry.path, package: entry.package, function: entry.function }
  })
  const result = { routes, maxRequestBodyBytes: input.maxRequestBodyBytes ?? 1048576,
    maxResponseBodyBytes: input.maxResponseBodyBytes ?? 1048576, requestTimeoutMs: input.requestTimeoutMs ?? 5000 }
  for (const key of ['maxRequestBodyBytes', 'maxResponseBodyBytes', 'requestTimeoutMs'] as const) {
    const limit = result[key]
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > (key === 'requestTimeoutMs' ? 3600000 : 2147483647)
      || input[key] === null) throw new Error('Invalid Gateway bridge ' + key)
  }
  return { routes, maxRequestBodyBytes: result.maxRequestBodyBytes as number,
    maxResponseBodyBytes: result.maxResponseBodyBytes as number, requestTimeoutMs: result.requestTimeoutMs as number }
}
