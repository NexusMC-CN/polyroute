import { describe, expect, it } from 'vitest'
import * as shared from '@nexusmc-cn/polyroute-shared'

const ids = {
  generationId: 'gen-a',
  gatewayArtifactId: 'gateway-a',
  nodeArtifactId: 'node-a',
  goRegistryId: 'go-a',
}
const request = {
  generationId: ids.generationId,
  gatewayArtifactId: ids.gatewayArtifactId,
  nodeArtifactId: ids.nodeArtifactId,
  goRegistryId: ids.goRegistryId,
  manifestPath: 'generations/gen-a/manifest.json',
  nodeEndpoint: 'http://127.0.0.1:31415',
  nodeToken: 'test_node_token',
}

describe('parseReloadRequest', () => {
  it.each(['http://127.0.0.1:31415', 'http://[::1]:31415'])('accepts a candidate on a loopback listener %s', (nodeEndpoint) => {
    const candidate = { ...request, nodeEndpoint }
    expect(shared.parseReloadRequest(JSON.parse(JSON.stringify(candidate)))).toEqual(candidate)
  })

  it.each([
    [{ manifestPath: '/tmp/manifest.json' }, /manifestPath/],
    [{ manifestPath: 'generations/../manifest.json' }, /manifestPath/],
    [{ manifestPath: 'C:\\manifest.json' }, /manifestPath/],
    [{ manifestPath: 'generations/a\\manifest.json' }, /manifestPath/],
    [{ nodeEndpoint: 'http://127.0.0.1:0' }, /nodeEndpoint/],
    [{ nodeEndpoint: 'http://127.0.0.1' }, /nodeEndpoint/],
    [{ nodeEndpoint: 'http://localhost:31415' }, /nodeEndpoint/],
    [{ nodeEndpoint: 'http://0.0.0.0:31415' }, /nodeEndpoint/],
    [{ nodeEndpoint: 'http://127.0.0.1:31415/ready' }, /nodeEndpoint/],
    [{ nodeEndpoint: 'http://user@127.0.0.1:31415' }, /nodeEndpoint/],
    [{ nodeToken: 'invalid\r\nheader' }, /nodeToken/],
    [{ generationId: undefined }, /generationId/],
    [{ gatewayArtifactId: undefined }, /gatewayArtifactId/],
    [{ controlToken: 'control_in_wrong_field' }, /controlToken/],
  ])('rejects an invalid reload candidate %j', (fields, error) => {
    expect(() => shared.parseReloadRequest({ ...request, ...fields })).toThrow(error)
  })
})

describe('Gateway control responses', () => {
  it('requires all four artifact and generation identities in readiness and successful reloads', () => {
    expect(shared.parseGatewayReadiness(ids)).toEqual(ids)
    expect(shared.parseReloadResponse({ ok: true, ...ids })).toEqual({ ok: true, ...ids })
    expect(() => shared.parseGatewayReadiness({ ...ids, goRegistryId: undefined })).toThrow(/goRegistryId/)
    expect(() => shared.parseReloadResponse({ ok: true, ...ids, gatewayArtifactId: undefined })).toThrow(/gatewayArtifactId/)
  })

  it('carries an error for a failed reload', () => {
    expect(shared.parseReloadResponse({ ok: false, error: 'registry mismatch' }))
      .toEqual({ ok: false, error: 'registry mismatch' })
    expect(() => shared.parseReloadResponse({ ok: false })).toThrow(/error/)
    expect(() => shared.parseReloadResponse({ ok: null })).toThrow(/ok/)
  })
})

it('issues independent URL-safe control and Node credentials for each launch', () => {
  const { controlToken, nodeToken } = shared.createRuntimeTokens()
  expect(controlToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(nodeToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
  const second = shared.createRuntimeTokens()
  expect(new Set([controlToken, nodeToken, second.controlToken, second.nodeToken]).size).toBe(4)
})
