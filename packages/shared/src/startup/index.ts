import { parseGatewayReadiness, parseReloadRequest, type GatewayReadiness, type ReloadRequest } from '../control/index.js'
import { parseGoBridgeConnection, parseLoopbackOrigin, type GoBridgeConnection } from '../bridge/index.js'
import { readObject, readString } from '../protocol/index.js'

export interface GatewayStartup extends GatewayReadiness {
  publicAddress: string
  controlAddress: string
  bridge?: GoBridgeConnection
}
export function parseGatewayStartup(value: unknown, bridgeToken: string): GatewayStartup {
  const fields = readObject(value, 'Gateway startup')
  const identity = parseGatewayReadiness(fields)
  for (const key of Object.keys(fields)) {
    if (!Object.hasOwn(identity, key) && !['publicAddress', 'controlAddress', 'bridge'].includes(key)) throw new Error('Unexpected Gateway startup field')
  }
  const controlAddress = readString(fields, 'controlAddress')
  parseLoopbackOrigin('http://' + controlAddress)
  if (typeof fields.publicAddress !== 'string') throw new Error('Invalid public listener address')
  return { ...identity, controlAddress, publicAddress: fields.publicAddress,
    ...(fields.bridge === undefined ? {} : { bridge: parseGoBridgeConnection({ ...readObject(fields.bridge, 'bridge readiness'), token: bridgeToken, gatewayArtifactId: identity.gatewayArtifactId }) }),
  }
}

export interface ActivationRequest extends ReloadRequest { publicAddress: string }
export function parseActivationRequest(value: unknown): ActivationRequest {
  const { publicAddress, ...reload } = readObject(value, 'Gateway activation')
  if (typeof publicAddress !== 'string' || !/^(?:\[[a-fA-F0-9:]+\]|[A-Za-z0-9_.-]+):[0-9]{1,5}$/.test(publicAddress)
    || Number(publicAddress.slice(publicAddress.lastIndexOf(':') + 1)) > 65535) throw new Error('Invalid public activation address')
  return { ...parseReloadRequest(reload), publicAddress }
}
