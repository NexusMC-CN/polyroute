import { type IpcBridgeConnection } from '@nexusmc-cn/polyroute-shared'
import { connectIpcGoBridge, type IpcGoBridgeClient, type IpcCallOptions } from './ipc/client.js'
import { IpcBridgeError } from './ipc/error.js'
export { IpcBridgeError as GoBridgeError } from './ipc/error.js'
export type { IpcErrorKind as GoBridgeErrorKind } from './ipc/error.js'
export type { IpcJsonValue as GoBridgeJsonValue } from './ipc/json.js'
export type GoBridgeClient = IpcGoBridgeClient
export type GoBridgeCallOptions = IpcCallOptions

/** A diagnostic only: no v1 HTTP listener, request mapping, or transport fallback. */
export function removedGoBridgeRequest(): Promise<never> {
  return Promise.reject(new IpcBridgeError('input', 'Go Bridge request({method,path,json}) was removed; use callJson(operation,value) or callBytes(operation,bytes) with gateway.bridge.operations.', 'BRIDGE_V1_REMOVED'))
}
export async function createGoBridgeClient(connection: IpcBridgeConnection): Promise<GoBridgeClient> {
  if ((connection as unknown as { protocolVersion?: number } | null)?.protocolVersion === 1) {
    throw new IpcBridgeError('input', 'Go Bridge v1 HTTP connections were removed; use v2 local IPC and gateway.bridge.operations.', 'BRIDGE_V1_REMOVED')
  }
  const client = await connectIpcGoBridge(connection)
  Object.defineProperty(client, 'request', { value: removedGoBridgeRequest })
  return client
}
