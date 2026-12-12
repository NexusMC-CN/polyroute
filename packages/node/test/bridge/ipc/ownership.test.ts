import { expect, it } from 'vitest'
import { encodePlainJson, assertPlainJson, snapshotBytes, byteInputLength } from '../../../src/bridge/ipc/json.js'
it('snapshots the exact typed array view without iterator, slice, species or getters', () => {
  const source = Uint8Array.of(9, 0, 255, 8).subarray(1, 3)
  Object.defineProperty(source, Symbol.iterator, { value() { throw new Error('iterator executed') } })
  for (const name of ['slice', 'buffer', 'byteLength', 'constructor']) Object.defineProperty(source, name, { get() { throw new Error('getter executed') } })
  expect(byteInputLength(source)).toBe(2)
  const output = snapshotBytes(source); source.fill(7)
  expect(output).toEqual(Uint8Array.of(0, 255))
})
it('rejects shared, resizable, detached and proxy storage', () => {
  const detached = new Uint8Array(2); structuredClone(detached.buffer, { transfer: [detached.buffer] })
  for (const value of [new Proxy(new Uint8Array(), {}), new Uint8Array(new SharedArrayBuffer(1)), new Uint8Array(new ArrayBuffer(1, { maxByteLength: 4 })), detached]) {
    expect(() => snapshotBytes(value)).toThrow()
  }
})
it('encodes a plain snapshot and refuses lossy or executable JSON without running hooks', () => {
  const original = { text: '😀', values: [0, 1.5, true, null] }
  const bytes = encodePlainJson(original, 1024); original.values[0] = 7
  expect(Buffer.from(bytes).toString()).toBe('{"text":"😀","values":[0,1.5,true,null]}')
  const cyclic: any = {}; cyclic.self = cyclic
  const getter = Object.defineProperty({}, 'x', { get() { throw new Error('executed') } })
  for (const value of [getter, cyclic, new Proxy({}, {}), { toJSON() { throw new Error('executed') } }, [,1], [undefined], { value: 1n }, NaN, Infinity, 9007199254740992, new Date()]) {
    expect(() => encodePlainJson(value, 1024)).toThrow()
  }
  expect(() => encodePlainJson('😀'.repeat(1024), 100)).toThrow(/limit|budget/i)
  let deep: any = null; for (let n = 0; n < 130; n++) deep = [deep]
  expect(() => encodePlainJson(deep, 1048576)).toThrow()
  expect(() => encodePlainJson(Array(100001).fill(null), 1048576)).toThrow()
})
it('bounds nonenumerable property inspection and counts pending sibling nodes', () => {
  const fields = Object.create(null)
  for (let index = 0; index < 100001; index++) Object.defineProperty(fields, String(index), { value: index })
  expect(() => encodePlainJson(fields, 1048576)).toThrow(/limit/i)
  const siblings: any = { child: {} }
  for (let index = 0; index < 50000; index++) { siblings[String(index)] = null; siblings.child[String(index)] = null }
  expect(() => encodePlainJson(siblings, 1048576)).toThrow(/limit/i)
})
it('accepts exactly 100000 JSON nodes, excluding intrinsic array length', () => {
  expect(encodePlainJson(Array(99999).fill(null), 1048576).byteLength).toBe(499996)
})
it('validates received JSON without imposing a re-encoded wire-size limit', () => {
  const received = Array(99999).fill(1000000000000000)
  expect(() => assertPlainJson(received)).not.toThrow()
  expect(() => encodePlainJson(received, 1048576)).toThrow(/budget/i)
})
