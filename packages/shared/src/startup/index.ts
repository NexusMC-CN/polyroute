import { parseGatewayReadiness, parseReloadRequest, type GatewayReadiness, type ReloadRequest } from '../control/index.js'
import { parseLoopbackOrigin } from '../bridge/index.js'
import { IPC_LIMITS, parseIpcBridgeConnection, type IpcBridgeConnection } from '../bridge/ipc/connection.js'
import { readObject, readString } from '../protocol/index.js'

export interface GatewayStartup extends GatewayReadiness {
  controlProtocol?:3
  publicAddress: string
  controlAddress: string
  bridge?: IpcBridgeConnection
}
export function parseGatewayStartup(value: unknown, bridgeToken: string): GatewayStartup {
  const fields = readObject(value, 'Gateway startup')
  const identity = parseGatewayReadiness(fields)
  for (const key of Object.keys(fields)) {
    if (!Object.hasOwn(identity, key) && !['publicAddress', 'controlAddress', 'bridge', 'controlProtocol'].includes(key)) throw new Error('Unexpected Gateway startup field')
  }
  const controlAddress = readString(fields, 'controlAddress')
  parseLoopbackOrigin('http://' + controlAddress)
  if (typeof fields.publicAddress !== 'string') throw new Error('Invalid public listener address')
  if(fields.controlProtocol!==undefined&&fields.controlProtocol!==3)throw new Error('Invalid Gateway control protocol')
  return { ...identity, controlAddress, publicAddress: fields.publicAddress,
    ...(fields.controlProtocol===3?{controlProtocol:3 as const}:{}),
    ...(fields.bridge === undefined ? {} : { bridge: parseBridgeReadiness(fields.bridge, bridgeToken, identity.gatewayArtifactId) }),
  }
}
function parseBridgeReadiness(value: unknown, token: string, gatewayArtifactId: string): IpcBridgeConnection {
  const fields = readObject(value, 'bridge readiness')
  if (fields.protocolVersion === 1) throw new Error('Go Bridge v1 HTTP startup was removed; migrate to v2 IPC operations')
  const allowed = ['protocolVersion', 'path', ...Object.keys(IPC_LIMITS)]
  if (Reflect.ownKeys(fields).some(key => typeof key !== 'string' || !allowed.includes(key))) throw new Error('Unexpected Go bridge readiness field; credentials belong to the parent process')
  return parseIpcBridgeConnection({ ...fields, token, gatewayArtifactId })
}

export interface ActivationRequest extends ReloadRequest { publicAddress: string }
export function parseActivationRequest(value: unknown): ActivationRequest {
  const { publicAddress, ...reload } = readObject(value, 'Gateway activation')
  if (typeof publicAddress !== 'string' || !/^(?:\[[a-fA-F0-9:]+\]|[A-Za-z0-9_.-]+):[0-9]{1,5}$/.test(publicAddress)
    || Number(publicAddress.slice(publicAddress.lastIndexOf(':') + 1)) > 65535) throw new Error('Invalid public activation address')
  return { ...parseReloadRequest(reload), publicAddress }
}
