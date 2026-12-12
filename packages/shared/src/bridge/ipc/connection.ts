import { posix } from 'node:path'
import { types } from 'node:util'
export const IPC_LIMITS = Object.freeze({ maxQueuedCalls: 256, maxInFlightCalls: 64, maxOwnedBytes: 8388608, maxWriterBytes: 8388608, requestTimeoutMs: 5000 } as const)
export interface IpcBridgeConnection {
  protocolVersion: 2
  path: string
  token: string
  gatewayArtifactId: string
  maxQueuedCalls: 256
  maxInFlightCalls: 64
  maxOwnedBytes: 8388608
  maxWriterBytes: 8388608
  requestTimeoutMs: 5000
}
export function parseIpcBridgeConnection(value: unknown): IpcBridgeConnection {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) throw new Error('Invalid IPC connection')
  const data: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key)!
    if (typeof key !== 'string' || !('value' in field)) throw new Error('Invalid IPC connection field')
    data[key] = field.value
  }
  const keys = ['protocolVersion', 'path', 'token', 'gatewayArtifactId', ...Object.keys(IPC_LIMITS)]
  if (Object.keys(data).length !== keys.length || Object.keys(data).some(key => !keys.includes(key)) || data.protocolVersion !== 2) throw new Error('Invalid IPC connection fields')
  const { path, token, gatewayArtifactId } = data
  const local = typeof path === 'string' && (process.platform === 'win32'
    ? path.startsWith(String.fromCharCode(92, 92, 46, 92, 112, 105, 112, 101, 92)) && /^[A-Za-z0-9._-]+/.exec(path.slice(9))?.[0] === path.slice(9)
    : path.startsWith('/') && path.length < 100 && posix.normalize(path) === path && !/[\\\x00-\x1f\x7f]/.test(path))
  if (!local || typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(token)
    || typeof gatewayArtifactId !== 'string' || !/^[A-Za-z0-9._-]{1,256}$/.test(gatewayArtifactId)) throw new Error('Invalid local IPC endpoint or identity')
  for (const [key, limit] of Object.entries(IPC_LIMITS)) if (data[key] !== limit) throw new Error('Invalid IPC capacity: ' + key)
  return data as unknown as IpcBridgeConnection
}
