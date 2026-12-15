import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { createIpcFrameDecoder } from '../../../src/bridge/ipc/frame.js'
import { createIpcV3FrameDecoder, encodeIpcV3Frame, negotiateIpcCapabilities } from '../../../src/bridge/ipc/v3.js'

const vectors = JSON.parse(await readFile(new URL('./v3vectors.json', import.meta.url), 'utf8')) as Array<{name: string;kind: number;mode: number;id: string;metadata?: Record<string,unknown>;payloadHex: string;hex: string}>
it.each(vectors)('consumes the shared v3 $name vector at every frame split', vector => {
  const frame = { kind: vector.kind, mode: vector.mode, requestId: BigInt(vector.id), metadata: vector.metadata, payload: new Uint8Array(Buffer.from(vector.payloadHex, 'hex')) }
  expect(Buffer.from(encodeIpcV3Frame(frame)).toString('hex')).toBe(vector.hex)
  const wire = Buffer.from(vector.hex, 'hex')
  expect(() => createIpcFrameDecoder().push(wire)).toThrow()
  for (let split = 0; split <= wire.length; split++) {
    const decoder = createIpcV3FrameDecoder()
    expect([...decoder.push(wire.subarray(0,split)),...decoder.push(wire.subarray(split))]).toEqual([frame])
    decoder.finish()
  }
})
it('rejects wrong stream modes, oversized chunks, reserved bytes and truncated frames', () => {
  for (const frame of [
    {kind:7,mode:1,requestId:1n,payload:new Uint8Array()},
    {kind:8,mode:2,requestId:1n,payload:new Uint8Array(65537)},
    {kind:8,mode:2,requestId:0n,payload:Uint8Array.of(1)},
    {kind:14,mode:0,requestId:0n,payload:new Uint8Array()},
  ]) expect(() => encodeIpcV3Frame(frame)).toThrow()
  const wire = Buffer.from(vectors[5]!.hex,'hex')
  const invalid = Buffer.from(wire);invalid[5]=1
  expect(() => createIpcV3FrameDecoder().push(invalid)).toThrow()
  const truncated=createIpcV3FrameDecoder();truncated.push(wire.subarray(0,-1))
  expect(() => truncated.finish()).toThrow(/truncated/i)
})
it('negotiates only known capabilities and fails missing required features', () => {
  expect(negotiateIpcCapabilities(['unary-json','stream-bytes'],['unary-json'],['unary-json'])).toEqual(['unary-json'])
  expect(() => negotiateIpcCapabilities(['unary-json'],['unary-json'],['stream-bytes'])).toThrow(/capabilit/i)
  expect(() => negotiateIpcCapabilities(['made-up'],['unary-json'],[])).toThrow(/capabilit/i)
  expect(() => negotiateIpcCapabilities(['unary-json','unary-json'],['unary-json'],[])).toThrow(/capabilit/i)
})
