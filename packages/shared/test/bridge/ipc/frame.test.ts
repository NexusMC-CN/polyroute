import { describe, expect, it } from 'vitest'
import { createIpcFrameDecoder, encodeIpcFrame, type IpcFrame } from '../../../src/bridge/ipc/frame.js'

const vectors: [IpcFrame, string][] = [
  [{ kind: 1, mode: 0, requestId: 0n, metadata: { token: 't' }, payload: new Uint8Array() }, '505202010000000000000000000000000000000d000000007b22746f6b656e223a2274227d'],
  [{ kind: 3, mode: 1, requestId: 1n, metadata: {}, payload: Uint8Array.of(0, 255) }, '5052020301000000000000000000000100000002000000027b7d00ff'],
  [{ kind: 5, mode: 1, requestId: 1n, metadata: { kind: 'input', code: 'X', message: 'bad' }, payload: new Uint8Array() }, '505202050100000000000000000000010000002b000000007b226b696e64223a22696e707574222c22636f6465223a2258222c226d657373616765223a22626164227d'],
]
describe('IPC v2 framing', () => {
  it.each(vectors)('matches a hand checked fixed vector %# at every split', (frame, hex) => {
    const bytes = Buffer.from(hex, 'hex')
    expect(Buffer.from(encodeIpcFrame(frame)).toString('hex')).toBe(hex)
    for (let cut = 0; cut <= bytes.length; cut++) {
      const reader = createIpcFrameDecoder()
      expect([...reader.push(bytes.subarray(0, cut)), ...reader.push(bytes.subarray(cut))]).toEqual([frame])
      reader.finish()
    }
  })
  it('decodes coalesced frames and preserves returned payload ownership', () => {
    const reader = createIpcFrameDecoder()
    const wire = Buffer.concat(vectors.map(([, hex]) => Buffer.from(hex, 'hex')))
    const frames = reader.push(wire)
    wire.fill(0)
    expect(frames).toEqual(vectors.map(([frame]) => frame))
    expect(reader.hasPartialFrame).toBe(false)
    reader.finish()
  })
  it.each([[0, 0], [2, 1], [3, 7], [4, 2], [5, 1], [6, 1], [7, 1], [16, 255], [20, 255]])('rejects invalid header byte %i before reading a body', (offset, value) => {
    const header = Buffer.from(vectors[1]![1], 'hex').subarray(0, 24)
    header[offset] = value
    const reader = createIpcFrameDecoder()
    expect(() => reader.push(header)).toThrow()
    expect(() => reader.push(new Uint8Array())).toThrow()
  })
  it('rejects malformed UTF-8, BOM metadata, nonobjects and truncated EOF', () => {
    for (const metadata of [Buffer.from([255]), Buffer.from('\ufeff{}'), Buffer.from('[]'), Buffer.from('null')]) {
      const header = Buffer.from(vectors[1]![1], 'hex').subarray(0, 24)
      header.writeUInt32BE(metadata.length, 16); header.writeUInt32BE(0, 20)
      expect(() => createIpcFrameDecoder().push(Buffer.concat([header, metadata]))).toThrow()
    }
    const bytes = Buffer.from(vectors[1]![1], 'hex')
    for (let cut = 1; cut < bytes.length; cut++) {
      const reader = createIpcFrameDecoder(); reader.push(bytes.subarray(0, cut))
      expect(reader.hasPartialFrame).toBe(true)
      expect(() => reader.finish()).toThrow(/truncated/i)
    }
  })
})
