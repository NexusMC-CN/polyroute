import { expect, it } from 'vitest'
import { encodeFrame, frameDecoder, type Frame } from '../../../../../fixtures/bridge-ipc/src/bridge/frame.js'
import { runFixtureGoTests } from './support.js'

const golden = '505202030100000000000000000000010000002b000000037b226f7065726174696f6e223a226563686f2e6279746573222c2274696d656f75744d73223a353030307d00ff01'

const sample = (): Frame => ({ kind: 3, mode: 1, requestId: 1n,
  metadata: { operation: 'echo.bytes', timeoutMs: 5000 }, payload: Uint8Array.of(0, 255, 1) })

it('encodes the exact cross-language big-endian golden vector', async () => {
  expect(Buffer.from(encodeFrame(sample())).toString('hex')).toBe(golden)
})

it('decodes every possible two-part split and byte-by-byte delivery', async () => {
  const bytes = encodeFrame(sample())
  for (let split = 0; split <= bytes.length; split++) {
    const decoder = frameDecoder()
    expect([...decoder.push(bytes.subarray(0, split)), ...decoder.push(bytes.subarray(split))]).toEqual([sample()])
    decoder.finish()
  }
  const decoder = frameDecoder()
  expect([...bytes].flatMap(byte => decoder.push(Uint8Array.of(byte)))).toEqual([sample()])
  decoder.finish()
})

it('separates combined frames, empty payloads and full uint64 identifiers', async () => {
  const frames = [sample(), { ...sample(), requestId: 18446744073709551615n, metadata: {}, payload: new Uint8Array() },
    { kind: 6, mode: 0, requestId: 2n, metadata: undefined, payload: new Uint8Array() }]
  const decoder = frameDecoder()
  expect(decoder.push(Buffer.concat(frames.map(frame => encodeFrame(frame))))).toEqual(frames)
  decoder.finish()
})

it('returns owned payloads and encodes only a Uint8Array view range', async () => {
  const source = Uint8Array.of(8, 0, 255, 1, 9)
  const encoded = encodeFrame({ ...sample(), payload: source.subarray(1, 4) })
  source.fill(7)
  expect(Buffer.from(encoded).toString('hex')).toBe(golden)
  const decoded = frameDecoder().push(encoded)[0]
  encoded.fill(0)
  expect(decoded.payload).toEqual(Uint8Array.of(0, 255, 1))
})

it.each([['magic', 0, 0], ['version', 2, 1], ['kind', 3, 7], ['mode', 4, 2], ['reserved', 5, 1]])(
  'rejects invalid %s at the header and keeps the decoder failed', async (_name, offset, value) => {
    const bytes = encodeFrame(sample()); bytes[offset] = value
    const decoder = frameDecoder()
    expect(() => decoder.push(bytes.subarray(0, 24))).toThrow()
    expect(() => decoder.push(encodeFrame(sample()))).toThrow()
  },
)

it.each([[16, 4097], [20, 1048577], [16, 0xffffffff], [20, 0xffffffff]])(
  'rejects oversized declared lengths before receiving their bodies (%s/%s)', async (offset, value) => {
    const header = Buffer.from(encodeFrame(sample()).subarray(0, 24)); header.writeUInt32BE(value, offset)
    expect(() => frameDecoder().push(header)).toThrow(/limit|length/i)
  },
)

it('rejects truncated EOF at every nonempty prefix and permits clean empty EOF', async () => {
  const bytes = encodeFrame(sample())
  frameDecoder().finish()
  for (let length = 1; length < bytes.length; length++) {
    const decoder = frameDecoder(); decoder.push(bytes.subarray(0, length))
    expect(() => decoder.finish()).toThrow(/truncated/i)
  }
})

it('rejects invalid metadata UTF-8/JSON and non-object metadata', async () => {
  for (const metadata of [Buffer.from([0xff]), Buffer.from('{bad'), Buffer.from('null'), Buffer.from('[]'), Buffer.from('\ufeff{}')]) {
    const header = Buffer.from(golden.slice(0, 48), 'hex')
    header.writeUInt32BE(metadata.length, 16); header.writeUInt32BE(0, 20)
    expect(() => frameDecoder().push(Buffer.concat([header, metadata]))).toThrow()
  }
})

it('rejects invalid outgoing enums, uint64 IDs and size limits', async () => {
  for (const change of [{ kind: 0 }, { kind: 7 }, { mode: 2 }, { requestId: -1n }, { requestId: 18446744073709551616n },
    { payload: new Uint8Array(1048577) }, { metadata: { text: 'a'.repeat(4096) } }]) {
    expect(() => encodeFrame({ ...sample(), ...change })).toThrow()
  }
})

it('accepts the exact metadata and payload limits without truncation', () => {
  const frame = { ...sample(), metadata: { a: 'x'.repeat(4088) }, payload: new Uint8Array(1048576).fill(255) }
  const encoded = encodeFrame(frame)
  expect(new DataView(encoded.buffer).getUint32(16)).toBe(4096)
  const decoder = frameDecoder()
  expect(decoder.push(encoded)).toEqual([frame])
  decoder.finish()
})

it('runs matching Go golden vectors and incremental parser tests in an isolated module', async () => {
  expect(await runFixtureGoTests()).toContain('ok')
}, 120000)
