export const IPC_HEADER_BYTES = 24
export const IPC_MAX_METADATA_BYTES = 4096
export const IPC_MAX_PAYLOAD_BYTES = 1048576
export const IPC_MAX_REQUEST_ID = 0xffffffffffffffffn
export interface IpcFrame {
  kind: number
  mode: number
  requestId: bigint
  metadata?: Record<string, unknown>
  payload: Uint8Array
}
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
function fields(kind: number, mode: number, id: bigint, version: 2 | 3): void {
  if (!Number.isInteger(kind) || kind < 1 || kind > (version === 2 ? 6 : 13) || !Number.isInteger(mode) || mode < 0 || mode > (version === 2 ? 1 : 2)
    || typeof id !== 'bigint' || id < 0n || id > IPC_MAX_REQUEST_ID) throw new Error('Invalid IPC frame fields')
  if (version === 3) {
    const control = kind === 1 || kind === 2 || kind === 12 || kind === 13
    if (control ? id !== 0n || mode !== 0 : id === 0n) throw new Error('Invalid IPC v3 request ID')
    if (kind >= 7 && kind <= 11 ? mode !== 2 : kind === 3 || kind === 4 ? mode > 1 : kind === 6 && mode !== 0) throw new Error('Invalid IPC v3 mode')
  }
}
function lengths(metadata: number, payload: number, version: 2 | 3, kind: number): void {
  if (metadata > IPC_MAX_METADATA_BYTES || payload > IPC_MAX_PAYLOAD_BYTES) throw new Error('IPC frame length exceeds limit')
  if (version === 3 && (kind === 8 ? payload < 1 || payload > 65536 : kind !== 3 && kind !== 4 && payload !== 0)) throw new Error('Invalid IPC v3 payload length')
}
export function encodeIpcFrame(frame: IpcFrame, version: 2 | 3 = 2): Uint8Array {
  fields(frame.kind, frame.mode, frame.requestId, version)
  if (!(frame.payload instanceof Uint8Array)) throw new Error('IPC payload must be bytes')
  if (frame.metadata !== undefined && (!frame.metadata || typeof frame.metadata !== 'object' || Array.isArray(frame.metadata))) throw new Error('IPC metadata must be an object')
  const metadata = frame.metadata === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(version === 3 ? Object.fromEntries(Object.entries(frame.metadata).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)) : frame.metadata))
  lengths(metadata.length, frame.payload.byteLength, version, frame.kind)
  const wire = Buffer.alloc(IPC_HEADER_BYTES + metadata.length + frame.payload.byteLength)
  wire.set([0x50, 0x52, version, frame.kind, frame.mode])
  wire.writeBigUInt64BE(frame.requestId, 8); wire.writeUInt32BE(metadata.length, 16); wire.writeUInt32BE(frame.payload.byteLength, 20)
  wire.set(metadata, IPC_HEADER_BYTES); wire.set(frame.payload, IPC_HEADER_BYTES + metadata.length)
  return wire
}

/** One bounded allocation per frame; a broken stream can never be resynchronized. */
export function createIpcFrameDecoder(version: 2 | 3 = 2) {
  const header = Buffer.alloc(IPC_HEADER_BYTES)
  let used = 0, bodyUsed = 0, metadataLength = 0, body: Buffer | undefined, closed = false
  return {
    get hasPartialFrame(): boolean { return used !== 0 },
    push(chunk: Uint8Array): IpcFrame[] {
      if (closed) throw new Error('IPC decoder is closed')
      const result: IpcFrame[] = []
      try {
        let offset = 0
        while (offset < chunk.byteLength) {
          if (used < IPC_HEADER_BYTES) {
            const count = Math.min(IPC_HEADER_BYTES - used, chunk.byteLength - offset)
            header.set(chunk.subarray(offset, offset + count), used); used += count; offset += count
            if (used !== IPC_HEADER_BYTES) continue
            if (header[0] !== 0x50 || header[1] !== 0x52 || header[2] !== version || header[5] || header[6] || header[7]) throw new Error('Invalid IPC header')
            fields(header[3]!, header[4]!, header.readBigUInt64BE(8), version)
            metadataLength = header.readUInt32BE(16)
            const payloadLength = header.readUInt32BE(20)
            lengths(metadataLength, payloadLength, version, header[3]!)
            body = Buffer.alloc(metadataLength + payloadLength)
          }
          const count = Math.min(body!.length - bodyUsed, chunk.byteLength - offset)
          body!.set(chunk.subarray(offset, offset + count), bodyUsed); bodyUsed += count; offset += count
          if (bodyUsed !== body!.length) continue
          let metadata: Record<string, unknown> | undefined
          if (metadataLength) {
            const parsed: unknown = JSON.parse(utf8.decode(body!.subarray(0, metadataLength)))
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('IPC metadata must be an object')
            metadata = parsed as Record<string, unknown>
          }
          result.push({ kind: header[3]!, mode: header[4]!, requestId: header.readBigUInt64BE(8), metadata, payload: new Uint8Array(body!.subarray(metadataLength)) })
          used = 0; bodyUsed = 0; body = undefined
        }
        return result
      } catch (error) { closed = true; body = undefined; throw error }
    },
    finish(): void {
      if (closed) throw new Error('IPC decoder is closed')
      closed = true; body = undefined
      if (used) throw new Error('Truncated IPC frame at EOF')
    },
  }
}
