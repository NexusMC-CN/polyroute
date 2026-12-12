import { expect, it } from 'vitest'
import { parseActivationRequest, parseGatewayStartup } from '../../src/index.js'

const identity = { generationId: 'generation-a', nodeArtifactId: 'node-a', gatewayArtifactId: 'gateway-a', goRegistryId: 'registry-a' }
const bridge = { protocolVersion: 1, endpoint: 'http://127.0.0.1:1234', maxRequestBodyBytes: 32, maxResponseBodyBytes: 64, requestTimeoutMs: 5000 }
it('adds a locally owned credential to validated private startup without serializing it in Go readiness', () => {
  expect(parseGatewayStartup({ ...identity, publicAddress: '', controlAddress: '127.0.0.1:1235', bridge }, 'secret').bridge)
    .toEqual({ ...bridge, token: 'secret', gatewayArtifactId: 'gateway-a' })
})
it('rejects unknown readiness and nonloopback control origins', () => {
  expect(() => parseGatewayStartup({ ...identity, publicAddress: '', controlAddress: 'example.com:1235' }, 'secret')).toThrow(/loopback/)
  expect(() => parseGatewayStartup({ ...identity, publicAddress: '', controlAddress: '127.0.0.1:1235', extra: true }, 'secret')).toThrow(/Unexpected/)
})
it('validates activation fields using the existing strict reload contract', () => {
  const request = { ...identity, publicAddress: '[::]:0', nodeEndpoint: 'http://127.0.0.1:1234', nodeToken: 'node-token', manifestPath: 'generation-a/manifest.json' }
  expect(parseActivationRequest(request)).toEqual(request)
  expect(() => parseActivationRequest({ ...request, publicAddress: '127.0.0.1:65536' })).toThrow()
  expect(() => parseActivationRequest({ ...request, extra: true })).toThrow()
})
