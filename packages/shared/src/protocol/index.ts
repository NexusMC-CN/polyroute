export const NODE_PROBE_HEADER = 'x-polyroute-node-probe'
export const NODE_TOKEN_HEADER = 'x-polyroute-node-token'
export const NODE_MISS_HEADER = 'x-polyroute-node-miss'
export const NODE_MISS_CHALLENGE_HEADER = 'x-polyroute-node-miss-challenge'
export const ROUTE_ID_HEADER = 'x-polyroute-route-id'
export const ROUTE_PARAMS_HEADER = 'x-polyroute-route-params'
export const NODE_READY_PATH = '/__polyroute/ready'

export interface NodeReadiness {
  nodeInstanceId?:string
  generationId: string
  nodeArtifactId: string
}

export type RouteParams = Readonly<Record<string, string>>

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function parseBase64url(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+(?![\s\S])/.test(value)) {
    throw new Error(`Invalid PolyRoute ${label} header`)
  }
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.toString('base64url') !== value) throw new Error(`Invalid PolyRoute ${label} header`)
  try {
    return utf8.decode(bytes)
  } catch {
    throw new Error(`Invalid PolyRoute ${label} header`)
  }
}

/** Unpadded base64url of the UTF-8 bytes of the opaque Route ID. */
export function encodeRouteId(id: string): string {
  const bytes = Buffer.from(id, 'utf8')
  if (bytes.length === 0 || bytes.toString('utf8') !== id) throw new Error('Invalid PolyRoute route id')
  return bytes.toString('base64url')
}

export function parseRouteId(value: unknown): string {
  return parseBase64url(value, 'route id')
}

/** Unpadded base64url of a UTF-8 JSON object of decoded parameter strings. */
export function encodeRouteParams(params: RouteParams): string {
  return Buffer.from(JSON.stringify(params), 'utf8').toString('base64url')
}

export function parseRouteParams(value: unknown): RouteParams {
  const decoded = parseBase64url(value, 'route params')
  let params: unknown
  try {
    params = JSON.parse(decoded)
  } catch {
    throw new Error('Invalid PolyRoute route params header')
  }
  const entries = readObject(params, 'PolyRoute route params')
  for (const [name, param] of Object.entries(entries)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*(?![\s\S])/.test(name) || typeof param !== 'string') {
      throw new Error('Invalid PolyRoute route params header')
    }
  }
  return entries as RouteParams
}

export function parseNodeReadiness(value: unknown): NodeReadiness {
  const fields = readObject(value, 'Node readiness')
  if(fields.nodeInstanceId!==undefined&&(typeof fields.nodeInstanceId!=='string'||!/^[a-f0-9]{32}$/.test(fields.nodeInstanceId)))throw new Error('Invalid Node instance identity')
  return {
    ...(fields.nodeInstanceId===undefined?{}:{nodeInstanceId:fields.nodeInstanceId as string}),
    generationId: readString(fields, 'generationId'),
    nodeArtifactId: readString(fields, 'nodeArtifactId'),
  }
}

// These are also used by the control protocol parsers. The package barrel only
// exposes message-level APIs.
export function readObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${label}: expected an object`)
  }
  return value as Record<string, unknown>
}

export function readString(fields: Record<string, unknown>, key: string): string {
  const value = fields[key]
  if (!Object.hasOwn(fields, key) || typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${key}: expected a non-empty string`)
  }
  return value
}
