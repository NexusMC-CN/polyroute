import { createIpcFrameDecoder, encodeIpcFrame, type IpcFrame } from './frame.js'

export const IPC_V3_KIND = Object.freeze({ HELLO: 1, ACK: 2, CALL: 3, RESULT: 4, ERROR: 5, CANCEL: 6, OPEN: 7, DATA: 8, CREDIT: 9, HALF_CLOSE: 10, END: 11, READY: 12, READY_ACK: 13 } as const)
export const IPC_V3_CAPABILITIES = Object.freeze(['unary-json', 'unary-bytes', 'reverse-json', 'reverse-bytes', 'stream-bytes'] as const)
export type IpcCapability = typeof IPC_V3_CAPABILITIES[number]
export const IPC_STREAM_LIMITS = Object.freeze({ windowBytes: 65536, chunkBytes: 65536, streamsPerSession: 32, streamsPerGateway: 64, ownedBytes: 8388608, writerBytes: 8388608 } as const)
export const encodeIpcV3Frame = (frame: IpcFrame): Uint8Array => encodeIpcFrame(frame, 3)
export const createIpcV3FrameDecoder = () => createIpcFrameDecoder(3)

export function parseIpcCapabilities(value: unknown): IpcCapability[] {
  if (!Array.isArray(value) || value.length > IPC_V3_CAPABILITIES.length || new Set(value).size !== value.length
    || value.some(item => !IPC_V3_CAPABILITIES.includes(item))) throw new Error('Invalid IPC capabilities')
  return value as IpcCapability[]
}

export function negotiateIpcCapabilities(supported: unknown, offered: unknown, required: unknown): IpcCapability[] {
  const local = parseIpcCapabilities(supported), remote = parseIpcCapabilities(offered), needed = parseIpcCapabilities(required)
  const common = local.filter(capability => remote.includes(capability))
  if (needed.some(capability => !common.includes(capability))) throw new Error('Missing required IPC capability')
  return common
}
