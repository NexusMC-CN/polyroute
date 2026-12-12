import { expect, it } from 'vitest'
import { IPC_LIMITS, parseIpcBridgeConnection } from '../../../src/bridge/ipc/connection.js'
const path = process.platform === 'win32' ? String.fromCharCode(92, 92, 46, 92, 112, 105, 112, 101, 92) + 'polyroute-test' : '/tmp/polyroute-test/bridge.sock'
const connection = () => ({ protocolVersion: 2, path, token: 'secret', gatewayArtifactId: 'gateway', ...IPC_LIMITS })
it('parses a local v2 connection with fixed independent capacities', () => {
  expect(parseIpcBridgeConnection(connection())).toEqual(connection())
})
it.each(['http://127.0.0.1:3000', 'tcp://localhost', 'relative.sock', '\\\\remote\\pipe\\test', '/tmp/../socket', '/tmp/socket\n'])('rejects a noncanonical endpoint %s', path => {
  expect(() => parseIpcBridgeConnection({ ...connection(), path })).toThrow()
})
it.each([{ protocolVersion: 1 }, { extra: true }, { token: 'bad token' }, { gatewayArtifactId: '' }, { maxInFlightCalls: 65 }, { maxOwnedBytes: 1 }])('rejects invalid fields %j', fields => {
  expect(() => parseIpcBridgeConnection({ ...connection(), ...fields })).toThrow()
})
it('rejects trailing line breaks in identities and endpoints', () => {
  for (const key of ['token', 'gatewayArtifactId', 'path'] as const) {
    expect(() => parseIpcBridgeConnection({ ...connection(), [key]: connection()[key] + String.fromCharCode(10) })).toThrow()
  }
})
it('rejects an extra __proto__ own field instead of assigning a prototype', () => {
  const input = Object.defineProperty(connection(), '__proto__', { value: {}, enumerable: true })
  expect(() => parseIpcBridgeConnection(input)).toThrow()
})
