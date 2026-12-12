import { randomBytes } from 'node:crypto'
import { BRIDGE_TOKEN_HEADER, BRIDGE_ARTIFACT_HEADER, BRIDGE_PROTOCOL_HEADER, BRIDGE_ERROR_HEADER, BRIDGE_DEADLINE_HEADER, BRIDGE_REQUEST_HEADER } from '../bridge/index.js'
import {
  NODE_MISS_CHALLENGE_HEADER, NODE_MISS_HEADER, NODE_TOKEN_HEADER, ROUTE_ID_HEADER, ROUTE_PARAMS_HEADER,
  parseNodeReadiness, readObject, readString, type NodeReadiness,
} from '../protocol/index.js'

export const CONTROL_TOKEN_HEADER = 'x-polyroute-control-token'
export const GATEWAY_READY_PATH = '/__polyroute/ready'
export const RELOAD_PATH = '/__polyroute/control/reload'

export const INTERNAL_HEADERS = [
  NODE_TOKEN_HEADER, NODE_MISS_CHALLENGE_HEADER, NODE_MISS_HEADER,
  ROUTE_ID_HEADER, ROUTE_PARAMS_HEADER, CONTROL_TOKEN_HEADER,
  BRIDGE_TOKEN_HEADER, BRIDGE_ARTIFACT_HEADER, BRIDGE_PROTOCOL_HEADER, BRIDGE_ERROR_HEADER, BRIDGE_DEADLINE_HEADER, BRIDGE_REQUEST_HEADER,
] as const

export interface GatewayReadiness extends NodeReadiness {
  gatewayArtifactId: string
  goRegistryId: string
}

export interface ReloadRequest extends GatewayReadiness {
  /** Relative to the configured build directory. */
  manifestPath: string
  /** A loopback HTTP origin with an explicit port. */
  nodeEndpoint: string
  nodeToken: string
}

export type ReloadResponse =
  | ({ ok: true } & GatewayReadiness)
  | { ok: false; error: string }

export interface RuntimeTokens {
  controlToken: string
  nodeToken: string
}

export function createRuntimeTokens(): RuntimeTokens {
  return {
    controlToken: randomBytes(32).toString('base64url'),
    nodeToken: randomBytes(32).toString('base64url'),
  }
}

export function parseGatewayReadiness(value: unknown): GatewayReadiness {
  const fields = readObject(value, 'Gateway readiness')
  return {
    ...parseNodeReadiness(fields),
    gatewayArtifactId: readString(fields, 'gatewayArtifactId'),
    goRegistryId: readString(fields, 'goRegistryId'),
  }
}

function parseManifestPath(fields: Record<string, unknown>): string {
  const path = readString(fields, 'manifestPath')
  if (path.split('/').some((part) => !part || /[\\:\x00-\x1f\x7f]|[. ]$/.test(part))) {
    throw new Error('Invalid manifestPath: expected a forward-slash build-relative path')
  }
  return path
}

function parseNodeEndpoint(fields: Record<string, unknown>): string {
  const endpoint = readString(fields, 'nodeEndpoint')
  const match = /^http:\/\/(127(?:\.(?:0|[1-9][0-9]{0,2})){3}|\[::1\]):([1-9][0-9]{0,4})\/?(?![\s\S])/.exec(endpoint)
  if (!match || Number(match[2]) > 65535 || match[1]!.split('.').some((part) => Number(part) > 255)) {
    throw new Error('Invalid nodeEndpoint: expected a loopback HTTP origin with an explicit port')
  }
  return endpoint
}

function rejectExtraFields(fields: Record<string, unknown>, message: object): void {
  for (const key of Object.keys(fields)) {
    if (!Object.hasOwn(message, key)) throw new Error(`Unexpected ${key} in Gateway control message`)
  }
}

export function parseReloadRequest(value: unknown): ReloadRequest {
  const fields = readObject(value, 'reload request')
  const nodeToken = readString(fields, 'nodeToken')
  if (!/^[A-Za-z0-9_-]+(?![\s\S])/.test(nodeToken)) throw new Error('Invalid nodeToken: expected a URL-safe token')
  const request = {
    ...parseGatewayReadiness(fields),
    manifestPath: parseManifestPath(fields),
    nodeEndpoint: parseNodeEndpoint(fields),
    nodeToken,
  }
  rejectExtraFields(fields, request)
  return request
}

export function parseReloadResponse(value: unknown): ReloadResponse {
  const fields = readObject(value, 'reload response')
  const ok = fields.ok
  if (!Object.hasOwn(fields, 'ok') || typeof ok !== 'boolean') {
    throw new Error('Invalid ok: expected a boolean')
  }
  const response: ReloadResponse = ok
    ? { ok, ...parseGatewayReadiness(fields) }
    : { ok, error: readString(fields, 'error') }
  rejectExtraFields(fields, response)
  return response
}
