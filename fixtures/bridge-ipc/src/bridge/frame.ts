/** Experimental PoC wire format. This is not a stable PolyRoute public API. */
export const FRAME_HEADER_BYTES = 24
export const MAX_METADATA_BYTES = 4096
export const MAX_PAYLOAD_BYTES = 1048576
export const PROTOCOL_VERSION = 2

export interface Frame {
  kind: number
  mode: number
  requestId: bigint
  metadata?: Record<string, unknown>
  payload: Uint8Array
}

// Retain a BOM so JSON.parse rejects it, matching Go encoding/json behavior.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function validateFields(kind: number, mode: number, requestId: bigint): void {
  if (!Number.isInteger(kind) || kind < 1 || kind > 6) throw new Error('Invalid frame kind')
  if (mode !== 0 && mode !== 1) throw new Error('Invalid frame mode')
  if (typeof requestId !== 'bigint' || requestId < 0n || requestId > 0xffffffffffffffffn) throw new Error('Invalid frame request ID')
}

function validateLengths(metadata: number, payload: number): void {
  if (metadata > MAX_METADATA_BYTES || payload > MAX_PAYLOAD_BYTES) throw new Error('Frame length exceeds limit')
}

export function encodeFrame(frame: Frame): Uint8Array {
  validateFields(frame.kind, frame.mode, frame.requestId)
  if (!(frame.payload instanceof Uint8Array)) throw new Error('Frame payload must be bytes')
  if (frame.metadata !== undefined && (frame.metadata === null || typeof frame.metadata !== 'object' || Array.isArray(frame.metadata))) {
    throw new Error('Frame metadata must be an object')
  }
  const metadata = frame.metadata === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(frame.metadata))
  validateLengths(metadata.byteLength, frame.payload.byteLength)
  const bytes = new Uint8Array(FRAME_HEADER_BYTES + metadata.byteLength + frame.payload.byteLength)
  const header = new DataView(bytes.buffer)
  bytes.set([0x50, 0x52, PROTOCOL_VERSION, frame.kind, frame.mode])
  header.setBigUint64(8, frame.requestId)
  header.setUint32(16, metadata.byteLength)
  header.setUint32(20, frame.payload.byteLength)
  bytes.set(metadata, FRAME_HEADER_BYTES)
  bytes.set(frame.payload, FRAME_HEADER_BYTES + metadata.byteLength)
  return bytes
}

/** Copies incoming chunks into one bounded allocation per frame, never a growing concat. */
export function frameDecoder(): { push(chunk: Uint8Array): Frame[]; finish(): void } {
  const header = new Uint8Array(FRAME_HEADER_BYTES)
  let headerUsed = 0
  let body: Uint8Array | undefined
  let bodyUsed = 0
  let metadataLength = 0
  let ended = false

  function decode(): Frame {
    let metadata: Record<string, unknown> | undefined
    if (metadataLength > 0) {
      const parsed: unknown = JSON.parse(utf8.decode(body!.subarray(0, metadataLength)))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Frame metadata must be an object')
      metadata = parsed as Record<string, unknown>
    }
    return { kind: header[3]!, mode: header[4]!, requestId: new DataView(header.buffer).getBigUint64(8),
      metadata, payload: body!.slice(metadataLength) }
  }

  return {
    push(chunk) {
      if (ended) throw new Error('Frame decoder is closed')
      const frames: Frame[] = []
      let offset = 0
      try {
        if (!(chunk instanceof Uint8Array)) throw new Error('Frame chunk must be bytes')
        while (offset < chunk.byteLength) {
          if (headerUsed < FRAME_HEADER_BYTES) {
            const count = Math.min(FRAME_HEADER_BYTES - headerUsed, chunk.byteLength - offset)
            header.set(chunk.subarray(offset, offset + count), headerUsed)
            headerUsed += count; offset += count
            if (headerUsed < FRAME_HEADER_BYTES) continue
            if (header[0] !== 0x50 || header[1] !== 0x52 || header[2] !== PROTOCOL_VERSION
              || header[5] !== 0 || header[6] !== 0 || header[7] !== 0) throw new Error('Invalid frame header')
            const view = new DataView(header.buffer)
            validateFields(header[3]!, header[4]!, view.getBigUint64(8))
            metadataLength = view.getUint32(16)
            const payloadLength = view.getUint32(20)
            validateLengths(metadataLength, payloadLength)
            body = new Uint8Array(metadataLength + payloadLength)
          }
          const count = Math.min(body!.byteLength - bodyUsed, chunk.byteLength - offset)
          body!.set(chunk.subarray(offset, offset + count), bodyUsed)
          bodyUsed += count; offset += count
          if (bodyUsed === body!.byteLength) {
            frames.push(decode())
            headerUsed = 0; body = undefined; bodyUsed = 0
          }
        }
        return frames
      } catch (error) { ended = true; body = undefined; throw error }
    },
    finish() {
      if (ended) throw new Error('Frame decoder is closed')
      ended = true
      if (headerUsed !== 0) { body = undefined; throw new Error('Truncated frame at EOF') }
    },
  }
}
