import { expect, it } from 'vitest'
import { IPC_LIMITS, parseActivationRequest, parseGatewayStartup } from '../../src/index.js'

const identity = { generationId: 'generation-a', nodeArtifactId: 'node-a', gatewayArtifactId: 'gateway-a', goRegistryId: 'registry-a' }
const bridge = { protocolVersion: 2, path: process.platform === 'win32' ? String.fromCharCode(92,92,46,92,112,105,112,101,92)+'polyroute-startup' : '/tmp/polyroute-startup/bridge.sock', ...IPC_LIMITS }
it('recognizes instance-aware control without changing the legacy bridge endpoint description',()=>{
 const startup=parseGatewayStartup({...identity,publicAddress:'',controlAddress:'127.0.0.1:1235',controlProtocol:3,bridge},'secret')
 expect(startup.controlProtocol).toBe(3);expect(startup.bridge!.protocolVersion).toBe(2)
 expect(()=>parseGatewayStartup({...identity,publicAddress:'',controlAddress:'127.0.0.1:1235',controlProtocol:4},'secret')).toThrow()
})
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
it('rejects old HTTP startup with an explicit v2 migration diagnostic', () => {
  expect(() => parseGatewayStartup({ ...identity, publicAddress: '', controlAddress: '127.0.0.1:1235', bridge: { protocolVersion: 1, endpoint: 'http://127.0.0.1:1234' } }, 'secret')).toThrow(/v1.*v2|HTTP.*IPC/i)
})
it.each([{ token: 'leaked' }, { gatewayArtifactId: 'injected' }, { extra: true }])('refuses private or unknown bridge readiness fields %j', fields => {
  expect(() => parseGatewayStartup({ ...identity, publicAddress: '', controlAddress: '127.0.0.1:1235', bridge: { ...bridge, ...fields } }, 'secret')).toThrow()
})
