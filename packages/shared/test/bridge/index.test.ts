import { expect, it } from 'vitest'
import { assertBridgeJson, parseGoBridgeConnection } from '../../src/index.js'

const connection = { protocolVersion: 1, endpoint: 'http://127.0.0.1:1234', token: 'bridge-token',
  gatewayArtifactId: 'gateway-a', maxRequestBodyBytes: 1048576, maxResponseBodyBytes: 1048576, requestTimeoutMs: 5000 }

it('retains a complete bridge connection without requiring a generation ID', () => {
  expect(parseGoBridgeConnection(connection)).toEqual(connection)
  expect(parseGoBridgeConnection({ ...connection, endpoint: 'http://[::1]:1234' }).endpoint).toBe('http://[::1]:1234')
})

it.each(['http://example.com:1234', 'http://localhost:1234', 'http://127.0.0.1',
  'https://127.0.0.1:1234', 'http://127.0.0.1:1234/path', 'http://127.0.0.1:1234?x=1',
  'http://u:p@127.0.0.1:1234', 'http://127.0.0.1:1234#x', 'http://127.0.0.1:65536',
])('rejects a nonliteral or non-origin bridge endpoint %s', endpoint => {
  expect(() => parseGoBridgeConnection({ ...connection, endpoint })).toThrow(/loopback/)
})

it.each([{ protocolVersion: 2 }, { token: '' }, { token: 'space token' }, { gatewayArtifactId: '' },
  { maxRequestBodyBytes: 0 }, { maxResponseBodyBytes: 1.5 }, { requestTimeoutMs: 3600001 }, { extra: true },
])('rejects malformed bridge fields %j', change => {
  expect(() => parseGoBridgeConnection({ ...connection, ...change })).toThrow()
})

it('accepts JSON strings for large integers and timestamps, but refuses lossy conversion', () => {
  expect(() => assertBridgeJson({ id: '9223372036854775807', at: '2026-12-12T12:00:00+08:00', x: [true, null, 1.5] })).not.toThrow()
  const cycle: unknown[] = []; cycle.push(cycle)
  for (const invalid of [undefined, 1n, NaN, Infinity, 9007199254740992, new Date(), { f() {} }, { x: undefined }, cycle]) {
    expect(() => assertBridgeJson(invalid)).toThrow(/JSON/)
  }
})

it('rejects serialization hooks, array getters and array properties lost by JSON', () => {
  const hooked = Object.defineProperty({ ok: 1 }, 'toJSON', { value: () => ({ id: 9007199254740992 }) })
  const getter = Object.defineProperty([], '0', { enumerable: true, get: () => 1 })
  const extra = Object.assign([1], { extra: 2 })
  for (const value of [hooked, getter, extra]) expect(() => assertBridgeJson(value)).toThrow(/JSON/)
})
