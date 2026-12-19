import { describe, expect, it } from 'vitest'
import * as shared from '@nexusmc-cn/polyroute-shared'

describe('proxy metadata', () => {
  it('carries decoded params and opaque IDs in printable, lossless header values', () => {
    const params = { id: '西安 / café', name: '100% + ?' }
    const id = 'GET /用户:profile \r\n'
    const wireParams = shared.encodeRouteParams(params)
    const wireId = shared.encodeRouteId(id)
    expect(wireParams).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(wireId).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(JSON.parse(Buffer.from(wireParams, 'base64url').toString('utf8'))).toEqual(params)
    expect(Buffer.from(wireId, 'base64url').toString('utf8')).toBe(id)
    expect(shared.parseRouteParams(wireParams)).toEqual(params)
    expect(shared.parseRouteId(wireId)).toBe(id)
  })

  it('preserves parameter names that are also inherited property names', () => {
    const params = { ['__proto__']: 'proto', constructor: 'constructor' }
    const decoded = shared.parseRouteParams(shared.encodeRouteParams(params))
    expect(Object.keys(decoded)).toEqual(['__proto__', 'constructor'])
    expect(decoded['__proto__']).toBe('proto')
    expect(decoded.constructor).toBe('constructor')
  })

  it.each([
    '?bad?', 'YQ==', 'a', '_w', Buffer.from('not json').toString('base64url'),
    Buffer.from(JSON.stringify({ id: 42 })).toString('base64url'),
    Buffer.from(JSON.stringify({ 'bad-name': 'x' })).toString('base64url'),
    Buffer.from('["value"]').toString('base64url'),
  ])('rejects malformed route params %j', (input) => {
    expect(() => shared.parseRouteParams(input)).toThrow(/params/)
  })

  it.each(['', 'wrong!', '_w', ['a', 'b']])('rejects malformed route ids %j', (input) => {
    expect(() => shared.parseRouteId(input)).toThrow(/route id/)
  })
})

describe('parseNodeReadiness', () => {
  it('requires the running generation and node artifact identity', () => {
    const ready = { generationId: 'gen-b', nodeArtifactId: 'node-b' }
    expect(shared.parseNodeReadiness(ready)).toEqual(ready)
    expect(() => shared.parseNodeReadiness({ generationId: 'gen-b' })).toThrow(/nodeArtifactId/)
    expect(() => shared.parseNodeReadiness({ ...ready, nodeArtifactId: '' })).toThrow(/nodeArtifactId/)
  })
})
